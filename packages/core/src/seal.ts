import { ReinsError, SEAL_CONTEXT, SEAL_KIND, SEAL_MAC_BYTES, SEAL_MAC_TEXT_LENGTH, SEAL_SEPARATOR } from './protocol.js';
import type { Link } from './protocol.js';
import { b64urlEncode, timingSafeEqual } from './crypto.js';
import { utf8Length } from './codec.js';
import { QueueLink } from './link.js';

type Msg = string | Uint8Array;

/**
 * The two directional keys of one end of a sealed session. Opaque: create with
 * `deriveSealKeys`, hand to `sealLink`. The CryptoKeys are non-extractable.
 */
export interface SealKeys {
  /** Seals what this end sends. */
  readonly send: CryptoKey;
  /** Opens what this end receives. */
  readonly recv: CryptoKey;
}

const enc = new TextEncoder();
const HMAC = { name: 'HMAC', hash: 'SHA-256' } as const;
const SEP = SEAL_SEPARATOR.charCodeAt(0);

function subtle(): SubtleCrypto {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (!c || !c.subtle) throw new ReinsError('E_INTERNAL', 'WebCrypto is not available');
  return c.subtle;
}

/**
 * Derive the directional seal keys from the shared secret and the handshake nonces:
 * k_peer = HMAC-SHA256(key, "reins.v1.seal.peer\n" + nonce + "\n" + cnonce),
 * k_hub  = HMAC-SHA256(key, "reins.v1.seal.hub\n"  + nonce + "\n" + cnonce).
 * `side` is the end calling: a peer sends with k_peer and receives with k_hub, the hub
 * the other way round. Throws `E_AUTH` if a nonce is not a string or contains a newline.
 */
export async function deriveSealKeys(key: string, nonce: string, cnonce: string, side: 'peer' | 'hub'): Promise<SealKeys> {
  if (typeof key !== 'string' || [nonce, cnonce].some((p) => typeof p !== 'string' || p.includes('\n'))) {
    throw new ReinsError('E_AUTH', 'invalid seal fields');
  }
  if (side !== 'peer' && side !== 'hub') throw new ReinsError('E_BAD_ARGS', 'invalid seal side');
  const s = subtle();
  const root = await s.importKey('raw', enc.encode(key), HMAC, false, ['sign']);
  const derive = async (context: string): Promise<CryptoKey> => {
    const raw = new Uint8Array(await s.sign('HMAC', root, enc.encode(`${context}\n${nonce}\n${cnonce}`)));
    try {
      return await s.importKey('raw', raw, HMAC, false, ['sign']);
    } finally {
      raw.fill(0);
    }
  };
  const [kPeer, kHub] = await Promise.all([derive(SEAL_CONTEXT.peer), derive(SEAL_CONTEXT.hub)]);
  return Object.freeze(side === 'peer' ? { send: kPeer, recv: kHub } : { send: kHub, recv: kPeer });
}

/** HMAC-SHA256(k, seq as u64 BE || kind || payload). */
async function mac(k: CryptoKey, seq: number, kind: number, payload: Msg): Promise<Uint8Array> {
  const body = typeof payload === 'string' ? enc.encode(payload) : payload;
  const input = new Uint8Array(9 + body.length);
  const dv = new DataView(input.buffer);
  dv.setUint32(0, Math.floor(seq / 0x1_0000_0000));
  dv.setUint32(4, seq >>> 0);
  input[8] = kind;
  input.set(body, 9);
  return new Uint8Array(await subtle().sign('HMAC', k, input));
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

function size(m: Msg): number {
  return typeof m === 'string' ? utf8Length(m) : m.length;
}

class SealedLink extends QueueLink {
  #inner: Link;
  #keys: SealKeys;
  #sendSeq = 0;
  #recvSeq = 0;
  #sendChain: Promise<void> = Promise.resolve();
  #recvChain: Promise<void> = Promise.resolve();
  #pending = 0;
  #failed = false;

  constructor(inner: Link, keys: SealKeys) {
    super();
    this.#inner = inner;
    this.#keys = keys;
    // Assigning the handler makes the inner link flush anything it had queued, in order.
    inner.onmessage = (d) => this.#inbound(d);
    inner.onclose = () => {
      // After every message already being opened has been delivered.
      this.#recvChain = this.#recvChain.then(() => this.markClosed());
    };
  }

  get bufferedAmount(): number {
    return this.#inner.bufferedAmount + this.#pending;
  }

  protected transmit(data: Msg): void {
    if (!this.#inner.open) return;
    const seq = this.#sendSeq++;
    const text = typeof data === 'string';
    // Copy now: the caller may reuse its buffer before the MAC is ready.
    const payload: Msg = text ? data : data.slice();
    const n = size(payload);
    this.#pending += n;
    const tag = mac(this.#keys.send, seq, text ? SEAL_KIND.text : SEAL_KIND.binary, payload);
    this.#sendChain = this.#sendChain
      .then(() => tag)
      .then(
        (m) => {
          if (this.#failed) return;
          if (typeof payload === 'string') this.#inner.send(b64urlEncode(m) + SEAL_SEPARATOR + payload);
          else {
            const out = new Uint8Array(payload.length + SEAL_MAC_BYTES);
            out.set(payload, 0);
            out.set(m, payload.length);
            this.#inner.send(out);
          }
        },
        () => this.#fail(),
      )
      .finally(() => {
        this.#pending -= n;
      });
  }

  protected shutdown(): void {
    if (this.#failed) return;
    // Let everything sent before close() (a `bye`, typically) reach the wire first.
    this.#sendChain = this.#sendChain.then(() => this.#inner.close());
  }

  #inbound(data: Msg): void {
    if (this.#failed) return;
    const seq = this.#recvSeq++;
    let check: Promise<Msg | null>;
    if (typeof data === 'string') {
      if (data.length < SEAL_MAC_TEXT_LENGTH + 1 || data.charCodeAt(SEAL_MAC_TEXT_LENGTH) !== SEP) check = Promise.resolve(null);
      else {
        const got = data.slice(0, SEAL_MAC_TEXT_LENGTH);
        const text = data.slice(SEAL_MAC_TEXT_LENGTH + 1);
        // Compare encodings, not decoded bytes: base64url's spare bits would make the MAC malleable.
        check = mac(this.#keys.recv, seq, SEAL_KIND.text, text).then((m) => (timingSafeEqual(got, b64urlEncode(m)) ? text : null));
      }
    } else if (data.length < SEAL_MAC_BYTES) check = Promise.resolve(null);
    else {
      const body = data.slice(0, data.length - SEAL_MAC_BYTES);
      const got = data.subarray(data.length - SEAL_MAC_BYTES);
      check = mac(this.#keys.recv, seq, SEAL_KIND.binary, body).then((m) => (bytesEqual(got, m) ? body : null));
    }
    this.#recvChain = this.#recvChain
      .then(() => check)
      .then(
        (msg) => {
          if (this.#failed) return;
          if (msg === null) return this.#fail();
          this.receive(msg);
        },
        () => this.#fail(),
      );
  }

  #fail(): void {
    if (this.#failed) return;
    this.#failed = true;
    this.markClosed();
    this.#inner.onmessage = null;
    this.#inner.close();
  }
}

/**
 * Seal a link after `welcome`: every message sent is MACed under `keys.send` with a
 * per-direction counter from 0, every message received is opened under `keys.recv`
 * with the expected counter. A message that fails to open closes the underlying link
 * and the sealed link; it and anything after it are never delivered.
 *
 * Wire format (seq is implicit: the transport is ordered):
 *   mac  = HMAC-SHA256(k, u64be(seq) || kind || payload), kind 0x74 text / 0x62 binary,
 *          payload of a text message = its UTF-8 bytes
 *   text = base64url(mac) (43 chars) + "." + text
 *   binary = bytes || mac (32 bytes)
 *
 * Takes over `link.onmessage` and `link.onclose`; messages the link already queued are
 * opened in order. The returned link honours the Link contract. `close()` closes the
 * underlying link only after everything sent before it has been sealed and sent.
 *
 * Hub side: derive the keys before sending `welcome` (or keep `onmessage` null until
 * `sealLink` is called), send `welcome` on the raw link, then call `sealLink` at once,
 * so the peer's first sealed frame is never handled by anything else.
 */
export function sealLink(link: Link, keys: SealKeys): Link {
  return new SealedLink(link, keys);
}
