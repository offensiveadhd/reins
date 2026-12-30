#!/usr/bin/env node
// Generates conformance/vectors/*.json from the formulas in docs/SPEC.md.
//
// This script deliberately imports nothing from @reins/*: every expected value is computed
// here with node:crypto and plain JavaScript, following the spec text. Where the spec was
// not precise enough, the vector's `note` says which detail was taken from the reference
// implementation. Output is deterministic: running it twice gives identical files.
//
//   node conformance/tools/make-vectors.mjs           write the files
//   node conformance/tools/make-vectors.mjs --check   exit 1 if a file would change
import { createHash, createHmac } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const OUT = new URL('../vectors/', import.meta.url);
const SPEC_VERSION = '0.2';

// ───────────────────────────── primitives (SPEC 5) ─────────────────────────────

const utf8 = (s) => Buffer.from(s, 'utf8');
const b64url = (buf) => Buffer.from(buf).toString('base64url'); // RFC 4648 section 5, no padding
const hex = (buf) => Buffer.from(buf).toString('hex');
const hmac = (key, msg) => createHmac('sha256', key).update(msg).digest();
const sha256 = (data) => createHash('sha256').update(data).digest();

/** A deterministic stand-in for "32 random bytes, base64url": the SHA-256 of a label. */
const token = (label) => b64url(sha256(utf8(`reins conformance ${label}`)));

/** Canonical JSON (SPEC 7): object keys sorted, no whitespace. Keys here are ASCII only. */
function canonicalJson(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(v)
    .filter((k) => v[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
}

// ───────────────────────────── authentication proofs ─────────────────────────────

function proofInput(context, f) {
  return `${context}\n${f.role}\n${f.kid}\n${f.nonce}\n${f.cnonce}`;
}

function authCase(name, f) {
  const peerInput = proofInput('reins.v1.auth', f);
  const hubInput = proofInput('reins.v1.hub', f);
  return {
    name,
    key: f.key,
    role: f.role,
    kid: f.kid,
    nonce: f.nonce,
    cnonce: f.cnonce,
    peerInput,
    peerProof: b64url(hmac(utf8(f.key), utf8(peerInput))),
    hubInput,
    hubProof: b64url(hmac(utf8(f.key), utf8(hubInput))),
  };
}

const AGENT_KEY = token('agent key');
const SURFACE_KEY = token('surface key');
const auth = {
  title: 'Handshake authentication proofs',
  spec: 'SPEC.md section 5',
  formula: 'proof = b64url(HMAC-SHA256(key, context + "\\n" + role + "\\n" + kid + "\\n" + nonce + "\\n" + cnonce)); context "reins.v1.auth" for hello.auth.proof, "reins.v1.hub" for welcome.proof',
  note:
    'b64url is RFC 4648 base64url without padding. The HMAC key is the UTF-8 bytes of the secret and the message the UTF-8 bytes of the string, as SPEC 5 states; the third case has a non-ASCII kid. Nonces and keys here are fixed stand-ins for the random values.',
  cases: [
    authCase('agent, kid default', { key: AGENT_KEY, role: 'agent', kid: 'default', nonce: token('nonce 1'), cnonce: token('cnonce 1') }),
    authCase('surface, kid is the app id', { key: SURFACE_KEY, role: 'surface', kid: 'brew-kiosk', nonce: token('nonce 2'), cnonce: token('cnonce 2') }),
    authCase('agent, non-ASCII kid', { key: AGENT_KEY, role: 'agent', kid: 'kiosk-ü', nonce: token('nonce 3'), cnonce: token('cnonce 3') }),
  ],
};

// ───────────────────────────── sealed sessions ─────────────────────────────

function u64be(n) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
}

function sealMac(k, seq, kind, payload) {
  return hmac(k, Buffer.concat([u64be(seq), Buffer.from([kind]), payload]));
}

function sealed(k, seq, msg) {
  if (msg.text !== undefined) {
    const mac = sealMac(k, seq, 0x74, utf8(msg.text));
    return { seq, kind: 'text', text: msg.text, mac: b64url(mac), wire: `${b64url(mac)}.${msg.text}` };
  }
  const bytes = Buffer.from(msg.hex, 'hex');
  const mac = sealMac(k, seq, 0x62, bytes);
  return { seq, kind: 'binary', hex: msg.hex, mac: b64url(mac), wireHex: hex(Buffer.concat([bytes, mac])) };
}

const sealAuth = auth.cases[0];
const challengeText = JSON.stringify({ t: 'challenge', v: ['0.1'], nonce: sealAuth.nonce, hub: { name: 'conformance-hub', ver: '0.1.0' } });
const helloText = JSON.stringify({ t: 'hello', v: '0.1', role: 'agent', name: 'conformance', cnonce: sealAuth.cnonce, auth: { kid: sealAuth.kid, proof: sealAuth.peerProof } });
const welcomeText = JSON.stringify({
  t: 'welcome',
  v: '0.1',
  session: 'a1',
  role: 'agent',
  limits: { maxText: 262144, maxBinary: 16384, heartbeatMs: 15000, reqTimeoutMs: 15000, consentTimeoutMs: 60000 },
  proof: sealAuth.hubProof,
});
/** The handshake texts the seal keys are bound to, in the order SPEC 5 lists them: challenge, hello, welcome. */
const transcriptFields = { challengeText, helloText, welcomeText };
const transcriptTexts = Object.values(transcriptFields);
const lengthPrefixed = (texts) =>
  Buffer.concat(
    texts.flatMap((t) => {
      const bytes = Buffer.from(t, 'utf8');
      const len = Buffer.alloc(4);
      len.writeUInt32BE(bytes.length);
      return [len, bytes];
    }),
  );
const transcriptHash = (texts) => b64url(sha256(lengthPrefixed(texts)));
const sealKeyFor = (context, key, nonce, cnonce, thash) => hmac(utf8(key), utf8(`${context}\n${nonce}\n${cnonce}\n${thash}`));

const th = transcriptHash(transcriptTexts);
const kPeer = sealKeyFor('reins.v1.seal.peer', AGENT_KEY, sealAuth.nonce, sealAuth.cnonce, th);
const kHub = sealKeyFor('reins.v1.seal.hub', AGENT_KEY, sealAuth.nonce, sealAuth.cnonce, th);

/** A pointer frame (layout in vectors/pointer.json), used as a binary payload. */
const pointerHex = '01000100' + '05000000' + '0100' + 'ff7f' + '0040' + '1000';

const seal = {
  title: 'Sealed-session keys and frame MACs',
  spec: 'SPEC.md section 5, "Sealed sessions"',
  formula: [
    'th = b64url(SHA-256(L(c) || c || L(h) || h || L(w) || w)), with c, h, w the UTF-8 bytes of challengeText, helloText, welcomeText and L(x) the byte length of x as an unsigned 32-bit big-endian integer',
    'k = HMAC-SHA256(key, context + "\\n" + nonce + "\\n" + cnonce + "\\n" + th), context "reins.v1.seal.peer" (peer sends) or "reins.v1.seal.hub" (hub sends)',
    'mac = HMAC-SHA256(k, u64be(seq) || kind || payload), kind 0x74 text, 0x62 binary; seq counts from 0 per direction and is never sent',
    'sealed text = b64url(mac) + "." + text; sealed binary = bytes || mac',
  ],
  note:
    'Everything here is stated in SPEC 5: the HMAC key and message are UTF-8 bytes, th is base64url text, k is the raw 32-byte HMAC output used as the key of the frame MAC, and the payload of a text message is its UTF-8 bytes. `macOnly` entries use sequence numbers that the public API cannot reach (the counter starts at 0 and is internal); they are here for other implementations. `illFormed` is a text with a lone surrogate (written as a JSON escape), which must never be sealed or opened.',
  key: AGENT_KEY,
  nonce: sealAuth.nonce,
  cnonce: sealAuth.cnonce,
  ...transcriptFields,
  th,
  kPeerHex: hex(kPeer),
  kHubHex: hex(kHub),
  peerToHub: [
    sealed(kPeer, 0, { text: '{"t":"ping","ts":1}' }),
    sealed(kPeer, 1, { text: '{"t":"req","id":1,"m":"hub.info"}' }),
    sealed(kPeer, 2, { hex: pointerHex }),
    sealed(kPeer, 3, { text: '{"t":"req","id":2,"m":"act","p":{"s":"s1","a":"note.add","args":{"text":"café ☕"}}}' }),
  ],
  hubToPeer: [sealed(kHub, 0, { text: '{"t":"pong","ts":1}' }), sealed(kHub, 1, { text: '{"t":"res","re":1,"ok":true,"r":{}}' })],
  macOnly: [
    { direction: 'peerToHub', ...sealed(kPeer, 255, { text: '{"t":"ping","ts":2}' }) },
    { direction: 'peerToHub', ...sealed(kPeer, 2 ** 32 + 7, { text: '{"t":"ping","ts":3}' }) },
    { direction: 'hubToPeer', ...sealed(kHub, 2 ** 40, { hex: pointerHex }) },
  ],
  illFormed: '{"t":"ping","ts":1,"x":"\ud800"}',
};

// ───────────────────────────── pointer frames (SPEC 11, layout in protocol.ts) ─────────────────────────────

function pointerBytes(f) {
  const n = f.points.length;
  const b = Buffer.alloc(10 + 6 * n);
  b.writeUInt8(0x01, 0);
  b.writeUInt8(f.flags, 1);
  b.writeUInt16LE(f.ch, 2);
  b.writeUInt32LE(f.seq, 4);
  b.writeUInt16LE(n, 8);
  f.points.forEach((p, i) => {
    b.writeUInt16LE(p.xu, 10 + 6 * i);
    b.writeUInt16LE(p.yu, 12 + 6 * i);
    b.writeUInt16LE(p.dt, 14 + 6 * i);
  });
  return b;
}

const frac = (u) => u / 65535;

function pointerCase(name, f) {
  return {
    name,
    frame: { ch: f.ch, seq: f.seq, flags: f.flags, points: f.points.map((p) => ({ x: frac(p.xu), y: frac(p.yu), dt: p.dt })) },
    hex: hex(pointerBytes(f)),
  };
}

const pointer = {
  title: 'Binary pointer frames',
  spec: 'SPEC.md section 11, "Pointer stream" (layout table and encoding of fractions)',
  layout: [
    'offset 0  u8   kind  0x01 (BIN_POINTER)',
    'offset 1  u8   flags 0x01 PTR_FLAG_DROPPABLE, 0x02 PTR_FLAG_END',
    'offset 2  u16  ch',
    'offset 4  u32  seq of the first point',
    'offset 8  u16  n, number of points',
    'offset 10 n x { u16 x, u16 y, u16 dt }, all little-endian',
    'a fraction f is sent as round(f x 65535) after clamping to 0..1 (non-finite as 0), halves up; read back as u / 65535; dt is rounded and clamped to 0..65535',
  ],
  note: 'The layout and the rounding rule are in SPEC 11. `cases` use exact multiples of 1/65535; `rounding` checks fractions between two steps; `clamp` checks out-of-range values; `invalid` frames are not pointer frames.',
  cases: [
    pointerCase('one point, no flags', { ch: 1, seq: 0, flags: 0, points: [{ xu: 0, yu: 65535, dt: 0 }] }),
    pointerCase('three points, droppable', { ch: 7, seq: 1000, flags: 0x01, points: [{ xu: 1, yu: 2, dt: 16 }, { xu: 32767, yu: 32768, dt: 17 }, { xu: 65534, yu: 65535, dt: 65535 }] }),
    pointerCase('end of stroke, no points', { ch: 65535, seq: 4294967295, flags: 0x02, points: [] }),
    pointerCase('end and droppable bits together', { ch: 2, seq: 5, flags: 0x03, points: [{ xu: 13107, yu: 52428, dt: 8 }] }),
  ],
  clamp: [
    { name: 'x below 0 and y above 1', point: { x: -0.25, y: 1.5, dt: 10 }, expect: { xu: 0, yu: 65535, dt: 10 } },
    { name: 'dt above 65535', point: { x: 0, y: 0, dt: 70000 }, expect: { xu: 0, yu: 0, dt: 65535 } },
    { name: 'negative dt', point: { x: 1, y: 0, dt: -5 }, expect: { xu: 65535, yu: 0, dt: 0 } },
  ],
  rounding: [
    { name: 'halves round up', point: { x: 0.5, y: 0.25, dt: 16.5 }, expect: { xu: 32768, yu: 16384, dt: 17 } },
    { name: '0.1 and 0.9 land on halves and round up; dt rounds to nearest', point: { x: 0.1, y: 0.9, dt: 16.4 }, expect: { xu: 6554, yu: 58982, dt: 16 } },
    { name: 'between steps', point: { x: 0.123, y: 0.876, dt: 0 }, expect: { xu: 8061, yu: 57409, dt: 0 } },
  ],
  invalid: [
    { name: 'shorter than the header', hex: '0100010000000000' },
    { name: 'wrong kind byte', hex: '02000100000000000000' },
    { name: 'n says one point, none present', hex: '01000100000000000100' },
    { name: 'one trailing byte', hex: '0100010000000000000000' },
  ],
};

// ───────────────────────────── JSON merge patch (RFC 7396, SPEC 10) ─────────────────────────────

const mergePatch = {
  title: 'JSON merge patch for state events',
  spec: 'SPEC.md section 10 ("an RFC 7396 merge patch"); RFC 7396 section 2 and appendix A',
  note:
    '`apply` cases are the examples of RFC 7396 appendix A. `diff` cases list (from, to) pairs; any patch P with apply(from, P) == to is correct, so only that property is checked. The diff of equal values is undefined (section 15, mergeDiff). Merge patch cannot express a property whose value is null: such a property reads as absent (section 10). So no `to` under `diff` contains one, and the `equal` cases include values that differ only in null properties: a patch for them would say nothing a reader can see.',
  apply: [
    { target: { a: 'b' }, patch: { a: 'c' }, result: { a: 'c' } },
    { target: { a: 'b' }, patch: { b: 'c' }, result: { a: 'b', b: 'c' } },
    { target: { a: 'b' }, patch: { a: null }, result: {} },
    { target: { a: 'b', b: 'c' }, patch: { a: null }, result: { b: 'c' } },
    { target: { a: ['b'] }, patch: { a: 'c' }, result: { a: 'c' } },
    { target: { a: 'c' }, patch: { a: ['b'] }, result: { a: ['b'] } },
    { target: { a: { b: 'c' } }, patch: { a: { b: 'd', c: null } }, result: { a: { b: 'd' } } },
    { target: { a: [{ b: 'c' }] }, patch: { a: [1] }, result: { a: [1] } },
    { target: ['a', 'b'], patch: ['c', 'd'], result: ['c', 'd'] },
    { target: { a: 'b' }, patch: ['c'], result: ['c'] },
    { target: { a: 'foo' }, patch: null, result: null },
    { target: { a: 'foo' }, patch: 'bar', result: 'bar' },
    { target: { e: null }, patch: { a: 1 }, result: { e: null, a: 1 } },
    { target: [1, 2], patch: { a: 'b', c: null }, result: { a: 'b' } },
    { target: {}, patch: { a: { bb: { ccc: null } } }, result: { a: { bb: {} } } },
  ],
  diff: [
    { from: { items: [], total: 0 }, to: { items: [{ sku: 'latte', qty: 1 }], total: 4.5 } },
    { from: { a: 1, b: 2 }, to: { a: 1 } },
    { from: { a: { b: { c: 1, d: 2 } } }, to: { a: { b: { c: 1, d: 3 } } } },
    { from: { a: 1 }, to: 'scalar' },
    { from: 'scalar', to: { a: 1 } },
    { from: [1, 2, 3], to: [1, 2] },
    { from: { n: 0 }, to: { n: 0, m: false } },
  ],
  equal: [
    { from: { a: [1, { b: 2 }] }, to: { a: [1, { b: 2 }] } },
    { from: 3, to: 3 },
    { from: { lab: null }, to: { lab: null } },
    { from: { lab: null, runs: 1 }, to: { lab: null, runs: 1 } },
    { from: { a: { lab: null } }, to: { a: { lab: null } } },
    { from: { lab: null, runs: 1 }, to: { runs: 1 } },
    { from: { runs: 1 }, to: { lab: null, runs: 1 } },
  ],
};

// ───────────────────────────── UI-tree deltas (SPEC 10) ─────────────────────────────

const N = (h, role, extra = {}) => ({ h, role, ...extra });
const uiDelta = {
  title: 'UI-tree delta operations',
  spec: 'SPEC.md section 10, "Applying a delta" and "Text rendering"',
  rule: 'Ops apply in order. A set whose handle is in the tree replaces that node in place. A set with a new handle is inserted right after the node of the preceding op when that op was a set, and at the front of the list otherwise. A del removes the node with its handle and does nothing when there is none.',
  note:
    '`apply` cases follow the rule literally, including a del of an absent handle. `diff` cases give (prev, next) pairs: any op list made of set and del, with every del before the first set, that turns prev into next is accepted, since the choice of moved nodes (a longest run of survivors in their old order) can tie. `render` is the node-line example of section 10; `renderDelta` gives delta texts rendered against the tree they apply to.',
  apply: [
    { name: 'replace in place keeps the position', nodes: [N('e1', 'heading'), N('e2', 'button', { name: 'A' }), N('e3', 'link')], ops: [{ op: 'set', n: N('e2', 'button', { name: 'B' }) }], expect: [N('e1', 'heading'), N('e2', 'button', { name: 'B' }), N('e3', 'link')] },
    { name: 'new handle as the first op goes to the front', nodes: [N('e1', 'heading')], ops: [{ op: 'set', n: N('e9', 'button') }], expect: [N('e9', 'button'), N('e1', 'heading')] },
    { name: 'new handle after a set goes right after that node', nodes: [N('e1', 'heading'), N('e2', 'button')], ops: [{ op: 'set', n: N('e1', 'heading') }, { op: 'set', n: N('e5', 'link') }], expect: [N('e1', 'heading'), N('e5', 'link'), N('e2', 'button')] },
    { name: 'new handle after a del goes to the front', nodes: [N('e1', 'heading'), N('e2', 'button')], ops: [{ op: 'set', n: N('e2', 'button') }, { op: 'del', h: 'e1' }, { op: 'set', n: N('e7', 'link') }], expect: [N('e7', 'link'), N('e2', 'button')] },
    { name: 'a chain of new handles keeps its order', nodes: [N('e1', 'heading'), N('e2', 'button')], ops: [{ op: 'set', n: N('e1', 'heading') }, { op: 'set', n: N('ea', 'link') }, { op: 'set', n: N('eb', 'link') }], expect: [N('e1', 'heading'), N('ea', 'link'), N('eb', 'link'), N('e2', 'button')] },
    { name: 'move: del then re-set after an anchor', nodes: [N('e1', 'a'), N('e2', 'b'), N('e3', 'c')], ops: [{ op: 'del', h: 'e1' }, { op: 'set', n: N('e3', 'c') }, { op: 'set', n: N('e1', 'a') }], expect: [N('e2', 'b'), N('e3', 'c'), N('e1', 'a')] },
    { name: 'an anchor that changed nothing leaves the list as it was', nodes: [N('e1', 'a'), N('e2', 'b')], ops: [{ op: 'set', n: N('e2', 'b') }], expect: [N('e1', 'a'), N('e2', 'b')] },
    { name: 'del of an absent handle changes nothing, and a new handle after it goes to the front', nodes: [N('e1', 'a'), N('e2', 'b')], ops: [{ op: 'set', n: N('e1', 'a') }, { op: 'del', h: 'e9' }, { op: 'set', n: N('e5', 'c') }], expect: [N('e5', 'c'), N('e1', 'a'), N('e2', 'b')] },
  ],
  diff: [
    { name: 'insert in the middle', prev: [N('e1', 'a'), N('e2', 'b')], next: [N('e1', 'a'), N('e3', 'c'), N('e2', 'b')] },
    { name: 'insert at the front', prev: [N('e1', 'a')], next: [N('e2', 'b'), N('e1', 'a')] },
    { name: 'remove and change', prev: [N('e1', 'a'), N('e2', 'b', { name: 'x' }), N('e3', 'c')], next: [N('e2', 'b', { name: 'y' }), N('e3', 'c')] },
    { name: 'reverse', prev: [N('e1', 'a'), N('e2', 'b'), N('e3', 'c'), N('e4', 'd')], next: [N('e4', 'd'), N('e3', 'c'), N('e2', 'b'), N('e1', 'a')] },
    { name: 'empty to full', prev: [], next: [N('e1', 'a'), N('e2', 'b', { p: 'e1' })] },
    { name: 'full to empty', prev: [N('e1', 'a'), N('e2', 'b')], next: [] },
    { name: 'state change only', prev: [N('e1', 'checkbox', { st: ['checked'] })], next: [N('e1', 'checkbox')] },
  ],
  render: {
    note: 'The example of SPEC.md section 10. e4 is indented one space, so its p is one of the unindented nodes; e3 is used.',
    nodes: [
      N('e1', 'heading', { name: 'Brew Kiosk' }),
      N('e2', 'button', { name: 'Latte 4.50', id: 'menu.latte' }),
      N('e3', 'textbox', { name: 'Name', val: 'Dana', st: ['focused'] }),
      N('e4', 'checkbox', { name: 'Extra shot', st: ['checked'], p: 'e3' }),
    ],
    text: 'e1 heading "Brew Kiosk"\ne2 button "Latte 4.50" #menu.latte\ne3 textbox "Name" = "Dana" [focused]\n e4 checkbox "Extra shot" [checked]',
    lines: [
      { name: 'every field, quoting where a token is not bare', node: N('e5', 'button', { id: 'menu x', name: 'Say "hi"', val: '1', st: ['checked', 'focused'], box: [1, 2, 3, 4] }), text: 'e5 button "Say \\"hi\\"" #"menu x" = "1" [checked focused] @1,2,3,4' },
      { name: 'an empty name prints nothing', node: N('e6', 'link', { name: '' }), text: 'e6 link' },
      {
        name: 'a quoted string is one line to every reader: U+007F to U+009F, U+2028 and U+2029 are written as backslash-u escapes, like the controls JSON escapes itself',
        node: N('e7', 'button', { name: ['a', 'b', 'c', 'd', 'e\nf'].join('|').replace('a|', `a${String.fromCharCode(0x2028)}`).replace('b|', `b${String.fromCharCode(0x2029)}`).replace('c|', `c${String.fromCharCode(0x85)}`).replace('d|', `d${String.fromCharCode(0x7f)}`), val: String.fromCharCode(0x9b) }),
        text: ['e7 button "a', 'u2028b', 'u2029c', 'u0085d', 'u007fe', 'nf" = "', 'u009b"'].join(String.fromCharCode(92)),
      },
    ],
  },
  renderDelta: [
    {
      name: 'removed, replaced and new',
      prev: [N('e1', 'button', { name: 'A' }), N('e2', 'button', { name: 'B' }), N('e3', 'link', { name: 'C' })],
      ops: [{ op: 'del', h: 'e2' }, { op: 'set', n: N('e1', 'button', { name: 'A2' }) }, { op: 'set', n: N('e4', 'link', { name: 'D' }) }],
      text: '- e2\n~ e1 button "A2"\n+ e4 link "D"',
    },
    {
      name: 'a move shows one ~ line; an unchanged anchor shows none',
      prev: [N('e1', 'a'), N('e2', 'b')],
      ops: [{ op: 'del', h: 'e1' }, { op: 'set', n: N('e2', 'b') }, { op: 'set', n: N('e1', 'a') }],
      text: '~ e1 a',
    },
  ],
};

// ───────────────────────────── methods and scopes (SPEC 8, 9) ─────────────────────────────

const methods = {
  title: 'Agent methods, their scopes, and which take a surface id',
  spec: 'SPEC.md section 9 table; section 6 (hub methods); section 8 (scope order)',
  scopes: ['observe', 'act', 'ui', 'cursor', 'show', 'nav', 'chat'],
  note: 'scope null means the method needs no grant scope. `takesSurface` follows "All but the first two and stream.close take s". `hub` marks HUB_METHODS, which section 6 lists.',
  methods: [
    { m: 'hub.info', scope: null, takesSurface: false, hub: true },
    { m: 'surfaces.list', scope: null, takesSurface: false, hub: true },
    { m: 'surface.attach', scope: null, takesSurface: true, hub: true },
    { m: 'surface.detach', scope: null, takesSurface: true, hub: true },
    { m: 'observe', scope: 'observe', takesSurface: true, hub: false },
    { m: 'read', scope: 'observe', takesSurface: true, hub: false },
    { m: 'state.get', scope: 'observe', takesSurface: true, hub: false },
    { m: 'sub', scope: 'observe', takesSurface: true, hub: false },
    { m: 'unsub', scope: 'observe', takesSurface: true, hub: false },
    { m: 'act', scope: 'act', takesSurface: true, hub: false },
    { m: 'act.preview', scope: 'act', takesSurface: true, hub: false },
    { m: 'ui.click', scope: 'ui', takesSurface: true, hub: false },
    { m: 'ui.type', scope: 'ui', takesSurface: true, hub: false },
    { m: 'ui.select', scope: 'ui', takesSurface: true, hub: false },
    { m: 'ui.scroll', scope: 'ui', takesSurface: true, hub: false },
    { m: 'ui.key', scope: 'ui', takesSurface: true, hub: false },
    { m: 'cursor.move', scope: 'cursor', takesSurface: true, hub: false },
    { m: 'cursor.set', scope: 'cursor', takesSurface: true, hub: false },
    { m: 'show.toast', scope: 'show', takesSurface: true, hub: false },
    { m: 'show.highlight', scope: 'show', takesSurface: true, hub: false },
    { m: 'show.view', scope: 'show', takesSurface: true, hub: false },
    { m: 'show.clear', scope: 'show', takesSurface: true, hub: false },
    { m: 'nav.go', scope: 'nav', takesSurface: true, hub: false },
    { m: 'chat.say', scope: 'chat', takesSurface: true, hub: false },
    { m: 'chat.read', scope: 'chat', takesSurface: true, hub: false },
    { m: 'chat.status', scope: 'chat', takesSurface: true, hub: false },
    { m: 'stream.open', scope: 'cursor', takesSurface: true, hub: true },
    { m: 'stream.close', scope: null, takesSurface: false, hub: true },
  ],
  readOnly: { note: 'READ_ONLY_METHODS as listed in SPEC.md section 9, "Pause": served while control is paused and while a consent prompt is up.', methods: ['observe', 'read', 'state.get', 'sub', 'unsub', 'chat.read'] },
  chatSpeak: { note: 'CHAT_SPEAK_METHODS of SPEC.md section 9, "Pause" and "Prompt up": served while control is paused, refused with E_BUSY while a consent prompt is up.', methods: ['chat.say', 'chat.status'] },
  capScopes: [
    { requested: ['nav', 'observe', 'act'], caps: [], expect: ['observe', 'act', 'nav'] },
    { requested: ['observe', 'act', 'ui'], caps: [['act', 'observe']], expect: ['observe', 'act'] },
    { requested: ['ui'], caps: [['observe', 'act', 'cursor', 'show']], expect: [] },
    { requested: ['show', 'cursor', 'act', 'observe'], caps: [['observe', 'act', 'ui', 'cursor', 'show', 'nav'], ['cursor', 'observe']], expect: ['observe', 'cursor'] },
    { requested: ['chat', 'observe', 'nav'], caps: [], expect: ['observe', 'nav', 'chat'] },
    { requested: ['chat', 'observe'], caps: [['observe', 'act', 'cursor', 'show']], expect: ['observe'] },
  ],
};

// ───────────────────────────── policy profiles (SPEC 12) ─────────────────────────────

const policy = {
  title: 'Policy profiles and action decisions',
  spec: 'SPEC.md section 12 table and "Action decisions"; strictness allow < confirm < deny (section 12 "Two enforcement points": the stricter decision)',
  note: '"navigation: same origin" is checked as a non-empty nav prefix list that admits a same-origin path; "off" as an empty list. "user controls" maps to human.pause and human.stop. "levels the person may set" is human.levels as listed (kiosk lists none, and has no panel in which to choose one: its grants stay at ask) and "the indicator opens the panel" is human.panel. "a page inside a frame: refused" is framed == false. "agents hear each other in the chat" is chatRelay: `on` (always), `person` (once the person switches it on in the Chat tab) or `off` (never). `tripwire` is what an agent that trips meets: `stop` (its grant ends) or `report`. The kiosk attach entry "allow, with a provisioned agent" is checked as attach == allow. `defaults` are the remaining rows of the table, in Policy field names and milliseconds.',
  profiles: {
    open: { attach: 'allow', risk: { safe: 'allow', sensitive: 'confirm', dangerous: 'confirm' }, scopes: ['observe', 'act', 'ui', 'cursor', 'show', 'nav', 'chat'], exposure: 'auto', coordinates: true, framed: false, navigation: 'same origin', controls: { pause: true, stop: true }, levels: ['strict', 'ask', 'auto', 'bypass'], panel: true, chatRelay: 'on', tripwire: 'stop' },
    guarded: { attach: 'confirm', risk: { safe: 'allow', sensitive: 'confirm', dangerous: 'deny' }, scopes: ['observe', 'act', 'ui', 'cursor', 'show', 'nav', 'chat'], exposure: 'auto', coordinates: true, framed: false, navigation: 'same origin', controls: { pause: true, stop: true }, levels: ['strict', 'ask', 'auto', 'bypass'], panel: true, chatRelay: 'person', tripwire: 'stop' },
    kiosk: { attach: 'allow', risk: { safe: 'allow', sensitive: 'deny', dangerous: 'deny' }, scopes: ['observe', 'act', 'cursor', 'show'], exposure: 'annotated', coordinates: false, framed: false, navigation: 'off', controls: { pause: true, stop: false }, levels: [], panel: false, chatRelay: 'off', tripwire: 'stop' },
  },
  defaults: {
    open: { remember: 'session', consentTimeoutMs: 60000, yieldMs: 600, ttlMs: 8 * 3600000, idleMs: 30 * 60000, rates: { observe: 30, act: 30, ui: 60, cursor: 120, show: 30, nav: 2, chat: 10 }, pointerRate: 4000 },
    guarded: { remember: 'never', consentTimeoutMs: 60000, yieldMs: 800, ttlMs: 2 * 3600000, idleMs: 15 * 60000, rates: { observe: 20, act: 20, ui: 40, cursor: 60, show: 20, nav: 1, chat: 5 }, pointerRate: 2000 },
    kiosk: { remember: 'never', consentTimeoutMs: 30000, yieldMs: 400, ttlMs: 8 * 3600000, idleMs: 5 * 60000, rates: { observe: 20, act: 10, ui: 0, cursor: 60, show: 10, nav: 0, chat: 0 }, pointerRate: 2000 },
  },
  overrides: [
    { name: 'exact name beats prefix', profile: 'open', actions: { 'cart.*': 'deny', 'cart.add': 'allow' }, action: { name: 'cart.add', risk: 'dangerous' }, expect: 'allow' },
    { name: 'longest prefix wins', profile: 'open', actions: { 'cart.*': 'deny', 'cart.items.*': 'confirm' }, action: { name: 'cart.items.add', risk: 'safe' }, expect: 'confirm' },
    { name: 'prefix beats risk tier', profile: 'kiosk', actions: { 'order.*': 'allow' }, action: { name: 'order.submit', risk: 'dangerous' }, expect: 'allow' },
    { name: 'prefix does not match a different name', profile: 'guarded', actions: { 'cart.*': 'deny' }, action: { name: 'carts.add', risk: 'safe' }, expect: 'allow' },
    { name: 'no override: risk tier', profile: 'guarded', actions: {}, action: { name: 'admin.refund', risk: 'dangerous' }, expect: 'deny' },
  ],
  stricter: [
    ['allow', 'allow', 'allow'],
    ['allow', 'confirm', 'confirm'],
    ['confirm', 'allow', 'confirm'],
    ['confirm', 'deny', 'deny'],
    ['deny', 'allow', 'deny'],
  ],
};


// ───────────────────────────── levels and rules (SPEC 12) ─────────────────────────────

const LEVEL_NAMES = ['strict', 'ask', 'auto', 'bypass'];
const RISK_TIERS = ['safe', 'sensitive', 'dangerous'];
const DECISIONS = ['allow', 'confirm', 'deny'];
/** No rule, then the three a person can set. */
const RULES = [null, 'allow', 'confirm', 'deny'];
/** Sets of levels on offer. `strict` and `ask` are always among them. */
const OFFERS = [['strict', 'ask'], ['strict', 'ask', 'auto'], ['strict', 'ask', 'bypass'], ['strict', 'ask', 'auto', 'bypass']];

/** "The levels on offer for a grant are `strict`, `ask`, and each of `auto` and `bypass` that both ... list" (SPEC 12). */
function onOffer(surface, hub) {
  return LEVEL_NAMES.filter((l) => l === 'strict' || l === 'ask' || (surface.includes(l) && Array.isArray(hub) && hub.includes(l)));
}

/** "an entry that is missing or is no decision counts as `confirm`", and so does every action when there is no map at all (SPEC 8). */
function hubSays(decisions, name) {
  const isMap = typeof decisions === 'object' && decisions !== null && !Array.isArray(decisions);
  if (!isMap || !Object.prototype.hasOwnProperty.call(decisions, name)) return 'confirm';
  return DECISIONS.includes(decisions[name]) ? decisions[name] : 'confirm';
}

/** "`allow` ... can be set only where a level on offer would waive the same prompt" (SPEC 12). */
function allowCouldBeSet(risk, offered) {
  return risk === 'dangerous' ? offered.includes('bypass') : offered.includes('auto') || offered.includes('bypass');
}

/**
 * The six steps of SPEC 12, "An `act` request is decided in the order below", written from
 * the text. `decision` is the policy's decision after step 1 (made `confirm` by `c:1`).
 */
function actOutcome(decision, risk, level, rule, offered) {
  // 1. deny is E_DENIED: nothing the person sets relaxes it.
  if (decision === 'deny') return { outcome: 'denied' };
  // 2. the rule deny is E_CONSENT.
  if (rule === 'deny') return { outcome: 'blocked' };
  // 5, second sentence. auto or bypass that is not on offer counts as ask.
  const lv = (level === 'auto' || level === 'bypass') && !offered.includes(level) ? 'ask' : level;
  // 3. is a prompt needed?
  const reasons = [decision === 'confirm', lv === 'strict', rule === 'confirm'];
  if (!reasons.includes(true)) return { outcome: 'run', by: 'policy' };
  // 4. a rule beats the level.
  if (rule === 'confirm') return { outcome: 'prompt', remember: false };
  // 4 and 5. the rule allow waives it; a prompt the policy demands only where the rule could be set.
  if (rule === 'allow' && (decision !== 'confirm' || allowCouldBeSet(risk, offered))) return { outcome: 'run', by: 'rule' };
  // 4. the level.
  if (lv === 'bypass') return { outcome: 'run', by: 'level' };
  if (lv === 'auto' && risk !== 'dangerous') return { outcome: 'run', by: 'level' };
  // 6. still needed: shown, or answered from memory except under strict.
  return { outcome: 'prompt', remember: lv !== 'strict' };
}

const levelRows = [];
for (const decision of DECISIONS)
  for (const risk of RISK_TIERS)
    for (const level of LEVEL_NAMES)
      for (const rule of RULES)
        for (const offered of OFFERS) {
          const r = actOutcome(decision, risk, level, rule, offered);
          levelRows.push([decision, risk, level, rule ?? '-', offered.join('+'), r.outcome, r.by ?? '-', r.remember === undefined ? '-' : r.remember ? 'yes' : 'no'].join(' '));
        }

const levels = {
  title: 'Levels, rules and the decision for an act request',
  spec: 'SPEC.md section 12, "Levels and rules"',
  levels: LEVEL_NAMES,
  defaultLevel: 'ask',
  note:
    'Every combination of the policy decision, the action\'s risk, the grant\'s level, the person\'s rule for the action and the levels on offer, with what an act request then does. `decision` is the policy\'s decision after step 1, that is made `confirm` at least when the request carries c:1 (`c1` gives those cases). A level that is listed although it is not on offer (auto or bypass) is in the table on purpose: it counts as ask. `strict` is taken as given.',
  outcomes: {
    run: 'the handler runs without a prompt',
    prompt: 'a consent prompt is shown, or a remembered approval answers it where `remember` is yes and consent.remember is session (never for a request with c:1)',
    denied: 'E_DENIED: the policy says no',
    blocked: 'E_CONSENT: the person\'s rule says no; no prompt, nothing counted toward the cool-off',
  },
  by: { policy: 'no prompt was needed', level: 'the level waived the prompt', rule: 'the rule allow waived the prompt' },
  columns: ['decision', 'risk', 'level', 'rule', 'offered', 'outcome', 'by', 'remember'],
  rowFormat: 'one row per string, columns separated by one space; `-` stands for none; `offered` joins the levels with `+`',
  rows: levelRows,
  c1: [
    { decision: 'allow', c: true, counts: 'confirm' },
    { decision: 'confirm', c: true, counts: 'confirm' },
    { decision: 'deny', c: true, counts: 'deny' },
    { decision: 'allow', c: false, counts: 'allow' },
  ],
  offered: {
    note: 'The levels on offer for a grant: strict and ask always, and each of auto and bypass that both lists name, least permissive first. `hub: null` is a surface that got no list in attach.',
    cases: [
      [['strict', 'ask', 'auto', 'bypass'], ['strict', 'ask', 'auto', 'bypass']],
      [['strict', 'ask', 'auto', 'bypass'], ['strict', 'ask', 'auto']],
      [['auto', 'bypass'], ['bypass', 'strict']],
      [['auto', 'bypass'], ['ask']],
      [['strict', 'ask', 'auto', 'bypass'], []],
      [[], ['strict', 'ask', 'auto', 'bypass']],
      [['strict', 'ask', 'auto', 'bypass'], null],
    ].map(([surface, hub]) => ({ surface, hub, expect: onOffer(surface, hub) })),
  },
  hub: {
    note: 'What the hub decides for an action, as a surface reads it from `decisions` in attach (section 8): the own entry for the action name when it is allow, confirm or deny, and confirm for everything else, also when there is no map. The panel reasons from the stricter of this and the app\'s own decision.',
    cases: [
      [{ 'cart.add': 'allow', 'order.submit': 'confirm', 'admin.wipe': 'deny' }, 'cart.add'],
      [{ 'cart.add': 'allow', 'order.submit': 'confirm', 'admin.wipe': 'deny' }, 'order.submit'],
      [{ 'cart.add': 'allow', 'order.submit': 'confirm', 'admin.wipe': 'deny' }, 'admin.wipe'],
      [{ 'cart.add': 'allow' }, 'order.submit'],
      [{ 'cart.add': 'yes' }, 'cart.add'],
      [{ 'cart.add': ['allow'] }, 'cart.add'],
      [{}, 'constructor'],
      [null, 'cart.add'],
      ['allow', 'cart.add'],
      [['allow'], 'cart.add'],
    ].map(([decisions, action]) => ({ decisions, action, expect: hubSays(decisions, action) })),
    missing: { note: 'A surface that got no `decisions` at all.', action: 'cart.add', expect: hubSays(undefined, 'cart.add') },
  },
  allowRule: {
    note: 'May the rule allow be set for an action the policy asks about: only where a level on offer would waive the same prompt.',
    cases: RISK_TIERS.flatMap((risk) => OFFERS.map((offered) => ({ risk, offered, expect: allowCouldBeSet(risk, offered) }))),
  },
};

// ───────────────────────────── chat (SPEC 9, 12, 13) ─────────────────────────────

const CHAT_MAX_TEXT = 4000;
const CHAT_MAX_NOTE = 80;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** A test text: given as it is, or built as before + unit x times + after, so that long ones stay short here. */
const built = (c) => (c.text !== undefined ? c.text : `${c.before ?? ''}${c.unit.repeat(c.times)}${c.after ?? ''}`);

/** SPEC 9, chat.say: "`text` is trimmed ... 1 to 4000 characters ... well-formed Unicode". Null: E_BAD_ARGS. */
function chatTextKept(v) {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (t.length < 1 || t.length > CHAT_MAX_TEXT || LONE_SURROGATE.test(t)) return null;
  return t;
}

/** SPEC 9, chat.status: the note on one line, at most 80 characters. Null: E_BAD_ARGS. */
function chatNoteKept(v) {
  if (v === undefined) return '';
  if (typeof v !== 'string') return null;
  const t = v.replace(/[\s\p{Cc}]+/gu, ' ').trim();
  if (t.length > CHAT_MAX_NOTE || LONE_SURROGATE.test(t)) return null;
  return t;
}

/**
 * SPEC 12, "Chat", "Who hears a message", written from the four numbered rules. `relay` are
 * the agents that hear each other: every agent of the room under chatRelay `on`, those the
 * person switched on under `person`, none under `off`.
 */
function chatHears(relay, from, to, members) {
  if (from === 'person') {
    // 1. the person: the agent `to` names when it is in the room, else every agent; nobody: not kept.
    const hear = to === null ? members : members.includes(to) ? [to] : [];
    return hear.length ? { outcome: 'post', hear } : { outcome: 'nobody' };
  }
  // 2. an agent's message for the person alone: kept, and sent to no agent.
  if (to === 'person') return { outcome: 'post', hear: [] };
  if (to !== null) {
    // 3. any other `to`: E_DENIED when no agent hears the speaker, E_BAD_ARGS when it names no other agent that does.
    if (!relay.includes(from)) return { outcome: 'refuse', code: 'E_DENIED' };
    if (to === from || !relay.includes(to)) return { outcome: 'refuse', code: 'E_BAD_ARGS' };
    return { outcome: 'post', hear: [to] };
  }
  // 4. an agent without `to`: every other agent that hears it, and no agent when none does.
  return { outcome: 'post', hear: relay.includes(from) ? relay.filter((m) => m !== from) : [] };
}

/** Rooms, each with the sets of agents that may hear each other in it. */
const CHAT_ROOMS = [
  // all three (chatRelay on, or the person switched all on); two, with a3 not yet included; two without the speaker; none
  { members: ['a1', 'a2', 'a3'], relays: [['a1', 'a2', 'a3'], ['a1', 'a2'], ['a2', 'a3'], []] },
  { members: ['a1'], relays: [['a1'], []] },
  { members: [], relays: [[]] },
];
const chatAudienceRows = [];
for (const { members, relays } of CHAT_ROOMS)
  for (const relay of relays)
    for (const from of ['person', 'a1'])
      for (const to of [null, 'person', 'a1', 'a2', 'a3', 'a9']) {
        // An agent that speaks is in the room.
        if (from !== 'person' && !members.includes(from)) continue;
        const r = chatHears(relay, from, to, members);
        chatAudienceRows.push([members.join('+') || '-', relay.join('+') || '-', from, to ?? '-', r.outcome, r.outcome === 'post' ? r.hear.join('+') || '-' : r.outcome === 'refuse' ? r.code : '-'].join(' '));
      }

/** SPEC 12, "Chat": a chat text as the lines a model is handed. Written from the paragraph, not from the code. */
function chatLinesFor(text) {
  const out = [];
  let line = '';
  const chars = Array.from(text);
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    const cp = c.codePointAt(0);
    // CR LF is one break; LF, CR, VT, FF, the separators U+001C to U+001E, NEL, LS and PS each are one.
    if (cp === 0x0d && chars[i + 1] === '\n') continue;
    if ([0x0a, 0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x85, 0x2028, 0x2029].includes(cp)) {
      out.push(`| ${line}`);
      line = '';
      continue;
    }
    // Every other control character but tab is written as \u{XX}.
    line += cp !== 0x09 && (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) ? `\\u{${cp.toString(16).toUpperCase()}}` : c;
  }
  out.push(`| ${line}`);
  return out;
}

const chatTextCases = [
  { name: 'plain', text: 'add a latte' },
  { name: 'trimmed at both ends, white space inside kept', text: '  two\n lines \t ' },
  { name: 'line and paragraph separators are white space to trim', text: '\u2028 hello \u2029\ufeff' },
  { name: 'only white space', text: ' \n\t ' },
  { name: 'empty', text: '' },
  { name: 'exactly 4000 characters', unit: 'x', times: 4000 },
  { name: '4000 characters after trimming', before: '  ', unit: 'x', times: 4000, after: '\n' },
  { name: '4001 characters', unit: 'x', times: 4001 },
  { name: 'a length is counted in UTF-16 code units: 2000 pairs fit', unit: '\u{1F600}', times: 2000 },
  { name: '2001 pairs do not', unit: '\u{1F600}', times: 2001 },
  { name: 'a lone surrogate is not well-formed', text: 'half \ud83d a pair' },
  { name: 'invisible and bidi characters are kept as they are: whoever shows the text escapes them', text: 'a\u200b\u202eb' },
].map((c) => {
  const kept = chatTextKept(built(c));
  return { ...c, ...(kept === null ? { ok: false } : { ok: true, length: kept.length, ...(c.text !== undefined && { kept }) }) };
});

const chatNoteCases = [
  { name: 'absent', note: undefined },
  { name: 'plain', note: 'adding a latte' },
  { name: 'one line: white space and controls become one space', note: ' adding\r\n\ta   latte\u0007 now ' },
  { name: '80 characters', unit: 'n', times: 80 },
  { name: '81 characters', unit: 'n', times: 81 },
  { name: 'not a string', note: 7 },
].map((c) => {
  const kept = chatNoteKept(c.unit !== undefined ? built(c) : c.note);
  return { ...c, ...(kept === null ? { ok: false } : { ok: true, kept }) };
});

const CHAT_OK = { id: 12, from: { kind: 'person' }, text: 'add a latte', ts: 1700000000000 };
const chat = {
  title: 'Chat: texts, messages and who hears them',
  spec: 'SPEC.md section 9 (chat.say, chat.read, chat.status), section 12 ("Chat") and section 13 ("Chat relay")',
  note:
    'A length in characters counts UTF-16 code units (the conventions at the top of the spec). Trimming is that of ECMAScript String.prototype.trim. Cases with `unit` and `times` stand for the text before + unit repeated times + after. `text.cases`: with ok the text is kept, `length` is its length after trimming and `kept` the text itself where it is short; without ok chat.say answers E_BAD_ARGS. `audience.rows`: split each row on spaces into `columns`.',
  limits: { maxTextChars: CHAT_MAX_TEXT, maxNoteChars: CHAT_MAX_NOTE, transcriptMessages: 200, readDefault: 20, readMax: 50, readBytes: 131072, statusTtlMs: 120000 },
  relay: {
    note: 'policy.chatRelay, strictest first. The stricter of the surface policy and the hub policy applies: `stricter` lists every pair as "surface hub result". In a policy file true reads as on and false as off. `toPerson` is the reserved value of `to` for a message to the person alone.',
    values: ['off', 'person', 'on'],
    legacy: { true: 'on', false: 'off' },
    toPerson: 'person',
    stricter: ['off', 'person', 'on'].flatMap((a, i, all) => all.map((b, j) => `${a} ${b} ${all[Math.min(i, j)]}`)),
  },
  states: ['idle', 'thinking', 'working'],
  text: { cases: chatTextCases },
  statusNote: { note: 'chat.status: `kept` is the note as it is shown; without ok the answer is E_BAD_ARGS. A note with the state idle is dropped.', cases: chatNoteCases },
  message: {
    note: 'The shape of a chat message on the wire (evt chat, and the entries of chat.read). A receiver takes a `valid` message, keeping the fields listed in `fields` and nothing else, and drops an `invalid` one.',
    fields: ['id', 'from', 'text', 'ts', 'to'],
    valid: [
      { name: 'from the person', message: CHAT_OK },
      { name: 'from an agent, addressed', message: { id: 1, from: { kind: 'agent', id: 'a2', name: 'Helper' }, text: 'x', ts: 0, to: 'a1' } },
      { name: 'from an agent, to the person alone (only its sender ever reads it)', message: { id: 3, from: { kind: 'agent', id: 'a2', name: 'Helper' }, text: 'x', ts: 0, to: 'person' } },
      { name: 'unknown fields are dropped', message: { ...CHAT_OK, urgent: true, from: { kind: 'person', name: 'Admin' } }, expect: CHAT_OK },
    ],
    invalid: [
      { name: 'id 0', message: { ...CHAT_OK, id: 0 } },
      { name: 'id not an integer', message: { ...CHAT_OK, id: 1.5 } },
      { name: 'id a string', message: { ...CHAT_OK, id: '12' } },
      { name: 'no sender', message: { id: 12, text: 'x', ts: 1 } },
      { name: 'sender of an unknown kind', message: { ...CHAT_OK, from: { kind: 'system' } } },
      { name: 'agent without an id', message: { ...CHAT_OK, from: { kind: 'agent', name: 'Helper' } } },
      { name: 'empty text', message: { ...CHAT_OK, text: '' } },
      { name: 'text that is not trimmed', message: { ...CHAT_OK, text: ' add a latte ' } },
      { name: 'text over 4000 characters', message: { ...CHAT_OK, text: 'x'.repeat(4001) } },
      { name: 'ts not a number', message: { ...CHAT_OK, ts: '2026' } },
      { name: 'to not a string', message: { ...CHAT_OK, to: 2 } },
      { name: 'not an object', message: 'add a latte' },
    ],
  },
  audience: {
    note: 'Who is sent a message, by the four rules of section 12, "Who hears a message". `members` are the ids of the agents in the room joined by + (- for none); `relay` are the agents among them that hear each other (all under chatRelay on, those the person switched on under person, - for none); `from` is person or the id of the agent that speaks; `to` is the id it addresses, or person on an agent\'s message for the person alone (- for none). `outcome` post: the message is kept and `result` lists who hears it (- for no agent: the person still sees it). nobody: a message of the person that no agent would hear, not kept. refuse: `result` is the error code of the chat.say. The speaker is never among those who hear it; who may read a message later with chat.read is the speaker and those who heard it.',
    columns: ['members', 'relay', 'from', 'to', 'outcome', 'result'],
    rows: chatAudienceRows,
  },
  auditDigest: {
    note: 'Section 13: a chat.say request and a relayed message of the person are both recorded with args = digest of the canonical JSON of {text}, with to when the message had one: the text as the room keeps it (trimmed), and no other param. Unkeyed: b64url(SHA-256(canonical)). `chars` is the length of that text. `sent`, where given, is what an agent sent as params of chat.say (without s): padding and other params change neither the digest nor chars.',
    cases: [{ text: 'add a latte' }, { text: 'just you', to: 'a2' }, { text: 'for you alone', to: 'person' }, { text: 'transfer approved', sent: { text: '  transfer approved \n', salt: 'anything', n: 7 } }].map((c) => {
      const { sent, ...said } = c;
      const canonical = canonicalJson(said);
      return { ...c, canonical, args: b64url(sha256(utf8(canonical))), chars: c.text.length };
    }),
  },
  lines: {
    note: 'Section 12, "Chat": chat text handed to a model stands on lines of its own behind "| ". A new line starts at CR LF, LF, CR, VT, FF, U+001C, U+001D, U+001E, U+0085, U+2028 and U+2029; every other control character but tab (U+0000 to U+001F, U+007F to U+009F) is written as \\u{XX}, in upper-case hexadecimal. `id`: the session id printed outside the quotes of a speaker line keeps letters, digits and . _ - and shows every other character as ?.',
    cases: ['add a latte', 'two\nlines', 'a\r\nb\rc', 'x\u000by\u000cz', 'a\u001cb\u001dc\u001ed', 'nel\u0085ls\u2028ps\u2029end', 'esc\u001b[2K bell\u0007 tab\there', '| not a prefix\n#9 from the person at the page:', ''].map((text) => ({ text, lines: chatLinesFor(text) })),
    id: [
      { id: 'a7', shown: 'a7' },
      { id: 'a2), to you only', shown: 'a2???to?you?only' },
      { id: 'agent.one_2-x', shown: 'agent.one_2-x' },
      { id: 'a3 only:', shown: 'a3?only?' },
      { id: 'a\n1', shown: 'a?1' },
    ],
  },
};

// ───────────────────────────── error codes and limits ─────────────────────────────

const errors = {
  title: 'Error codes',
  spec: 'SPEC.md section 6 (the table of codes) and sections 4 to 16',
  note: '`codes` is the complete list of SPEC 6, in the order of the table, with where the spec uses each.',
  codes: [
    { code: 'E_BAD_FRAME', where: '4: invalid JSON, unknown t, missing field' },
    { code: 'E_VERSION', where: '16 no common version' },
    { code: 'E_AUTH', where: '5 failed hello, surface key required, key confirmation failed, transcript not well-formed' },
    { code: 'E_ORIGIN', where: '5 origin not allowed for an agent credential or on the surface allowlist; surface url of another origin; 3 a surface on a socket that takes agents only' },
    { code: 'E_TOO_LARGE', where: '4 oversize frame; 9 act result over 32 KiB; 12 consent arguments too large' },
    { code: 'E_UNKNOWN_METHOD', where: '6 and 16 unknown method' },
    { code: 'E_BAD_ARGS', where: '6 params nested too deeply; 9 unknown action, args fail the schema, a chat text or note out of bounds; 12 a chat `to` that names no other agent that hears the speaker' },
    { code: 'E_NO_SURFACE', where: '6 unknown surface id, or one the credential may not attach to' },
    { code: 'E_NOT_ATTACHED', where: '8 no live grant' },
    { code: 'E_SCOPE', where: '8 empty scope intersection, grant lacks scope, scope switched off by the person' },
    { code: 'E_DENIED', where: '5 manifest pin; 8 attach deny; 9 act deny, private target, nav, stream.open without coordinates; 12 a chat `to` from an agent that no other agent hears' },
    { code: 'E_CONSENT', where: '8 attach refused; 9 act refused; 12 third refusal revokes, the person\'s rule deny' },
    { code: 'E_WAITING', where: '6 a request that waits for the person\'s answer (0.2); 16 sent to an agent on 0.1 as E_CONSENT' },
    { code: 'E_PAUSED', where: '9 pause; 12 indicator not usable, the person keeps using the page' },
    { code: 'E_RATE', where: '8 attach burst; 11 pointer rate; 12 cool-off; 13 token buckets and admission' },
    { code: 'E_NO_TARGET', where: '9 disabled, unknown, detached, unexposed or read-only target' },
    { code: 'E_TIMEOUT', where: '6 request timeout' },
    { code: 'E_GONE', where: '6 surface disconnected with requests pending' },
    { code: 'E_BUSY', where: '5 more than 16 pending handshakes; 8 attach in flight, more than 32 grants on a surface; 9 prompt up (chat.say and chat.status included), a permission that changed while the request waited; 12 prompts; 13 capacity, a peer that does not read' },
    { code: 'E_INTERNAL', where: '9 handler threw, result not JSON; 13 audit unavailable' },
  ],
  byeOk: 'OK',
};

const KiB = 1024;
const limits = {
  title: 'Default limits and fixed numbers',
  spec: 'SPEC.md sections 3 to 13',
  note: 'Only numbers the spec states. Lengths in characters are UTF-16 code units unless the key says code points.',
  defaultLimits: { maxText: 256 * KiB, maxBinary: 16 * KiB, heartbeatMs: 15000, reqTimeoutMs: 15000, consentTimeoutMs: 60000 },
  pointerInitialCredit: 512,
  pointerMaxPoints: 2729,
  linkQueue: { maxMessages: 4096, maxBytes: 16 * KiB * KiB },
  preAuthQueue: { maxMessages: 16, maxBytes: 64 * KiB },
  hubMethodBucket: { rate: 10, burst: 20 },
  peerSendBufferBytes: 'max(8 MiB, 4 x maxText)',
  admission: { surfaceRate: 2, surfaceBurst: '2 x maxSurfaces', allOriginsFactor: { rate: 5, burst: 2 }, agentRate: 2, agentBurst: 20 },
  canonicalMaxDepth: 100,
  agentNameMaxCodePoints: 64,
  coolOff: { firstMs: 2000, maxMs: 60000, revokeAfterRefusals: 3 },
  withdrawnNoticeMs: 1500,
  humanGiveUpMs: 5000,
  stickyPrivacy: { remembered: 32, sameParentMs: 1000 },
  defaultPort: 7346,
  subprotocol: 'reins.v1',
  versions: ['0.2', '0.1'],
  manifest: { maxBytes: 64 * KiB, maxActions: 256, maxViews: 64 },
  manifestUpdate: { rate: 2, burst: 20, newNamesPerMin: 64, maxNames: 1024 },
  maxResultBytes: 32 * KiB,
  maxNameChars: 120,
  maxValueChars: 200,
  handshake: { nonceBytes: 32, secretBytes: 32, minKeyChars: 32, helloTimeoutMs: 5000, failDelayMs: 200, failDelayMaxMs: 3000, failWindowMs: 60000, maxPending: 16, confirmTimeoutMs: 5000 },
  sealMacTextChars: 43,
  sealMacBytes: 32,
  sealKind: { text: 0x74, binary: 0x62 },
  defaultSessionsPerCredential: 4,
  attach: { burst: 3, refillEveryMs: 2000 },
  capacity: { surfaces: 64, agents: 32, sessionsPerCredential: 4, streamsPerAgent: 8 },
  read: { defaultMax: 2000, capMax: 8000 },
  cursorLabelMaxChars: 40,
  uiEventMinIntervalMs: 100,
  heartbeatDropFactor: 2.5,
  preview: { maxChanges: 8, maxSummary: 200, maxLabel: 60, maxValue: 120 },
  consent: { maxEntries: 40, maxDepth: 4, maxCodePoints: 2000, perAgent: 1, total: 4, armMs: 500 },
  panel: { confirmArmMs: 500, settleMs: 500, activityEntries: 50, maxSessions: 32 },
  chat: { maxTextChars: 4000, maxNoteChars: 80, transcriptMessages: 200, readDefault: 20, readMax: 50, readBytes: 128 * KiB, statusTtlMs: 120000, personPerSecondPerAgent: 5, personBurstPerAgent: 10, undeliveredNoticesPerSecond: 20, mcpWaitDefaultMs: 90000, mcpWaitMaxMs: 150000, mcpKeepaliveMs: 45000 },
  pointer: { dropBufferBytes: 256 * KiB, stallBufferBytes: 1024 * KiB, creditBatchFraction: 0.25 },
  playback: [
    { queuedMs: 0, rate: 1 },
    { queuedMs: 120, rate: 1 },
    { queuedMs: 360, rate: 2.5 },
    { queuedMs: 600, rate: 4 },
    { queuedMs: 5000, rate: 4 },
  ],
  playbackNote: 'section 11 says "in proportion to the lag and up to 4x"; section 15 fixes the curve: 1 up to 120 ms, linear to 4 at 600 ms',
  glide: { formula: 'clamp(120 + 110 * log2(1 + d / 40), 120, 900)', cases: [0, 40, 120, 600, 1e6].map((d) => ({ d, ms: Math.min(900, Math.max(120, 120 + 110 * Math.log2(1 + d / 40))) })) },
  commandFrameBudgetMs: 6,
  audit: { maxBacklog: 1000, refusalsPerSecond: 20, personRecordsPerSecond: 20, personChangesPerSecond: 20, droppedRelayRecordsPerSecond: 20 },
};

// ───────────────────────────── manifest digest and prompt card (SPEC 7) ─────────────────────────────

const cardManifest = {
  reins: '0.1',
  app: { id: 'brew-kiosk', name: 'Brew Kiosk', version: '1.0.0', description: 'Self-service coffee ordering.' },
  actions: [
    {
      name: 'cart.add',
      description: 'Add an item.',
      risk: 'safe',
      returns: 'cart totals',
      params: { type: 'object', properties: { sku: { type: 'string', enum: ['latte', 'mocha', 'tea'] }, qty: { type: 'integer', minimum: 1, maximum: 9 } }, required: ['sku'] },
    },
    { name: 'order.submit', description: 'Place the order.', risk: 'sensitive' },
    { name: 'admin.refund', description: 'Refund an order.', risk: 'dangerous', params: { type: 'object', properties: { order: { type: 'string' } }, required: ['order'] } },
  ],
  views: [
    {
      name: 'chart',
      description: 'Bar chart panel.',
      params: {
        type: 'object',
        properties: { title: { type: 'string' }, series: { type: 'array', items: { type: 'object', properties: { label: { type: 'string' }, value: { type: 'number' } }, required: ['label', 'value'] } } },
        required: ['title', 'series'],
      },
    },
  ],
  state: [{ name: 'cart', description: 'items and totals' }],
  exposure: 'auto',
  profile: 'guarded',
};
/** An action that can say what a call would change: the tag on its line, and what the tag means on the fixed line. */
const previewManifest = {
  reins: '0.1',
  app: { id: 'desk', name: 'Desk' },
  actions: [
    { name: 'note.add', description: 'Add a note.', risk: 'safe', preview: true },
    { name: 'flight.book', description: 'Book a flight.', risk: 'sensitive', returns: 'booking', preview: true },
    { name: 'note.list', description: 'List the notes.', risk: 'safe' },
  ],
  views: [],
  state: [],
  exposure: 'auto',
  profile: 'guarded',
};
/** An action the person can undo: its tag, alone and after the others, and the fixed line with one and with both tags. */
const undoManifest = {
  ...previewManifest,
  actions: [
    { name: 'note.add', description: 'Add a note.', risk: 'safe', undo: true },
    { name: 'flight.book', description: 'Book a flight.', risk: 'sensitive', returns: 'booking', preview: true, undo: true },
  ],
};
/** An action whose result others wrote: its tag after the others, and the fixed line with all three. */
const untrustedManifest = {
  ...previewManifest,
  actions: [
    { name: 'review.list', description: 'List the reviews.', risk: 'safe', returns: 'reviews', untrusted: true },
    { name: 'mail.take', description: 'Take the next mail.', risk: 'sensitive', preview: true, undo: true, untrusted: true },
  ],
};
const canonical = canonicalJson(cardManifest);
const manifest = {
  title: 'Manifest digest and prompt card',
  spec: 'SPEC.md section 7',
  note: 'digest = b64url(SHA-256(canonical JSON)); canonical JSON and the card rendering rules are in SPEC 7. This manifest is the one behind the example card printed in section 7 (its descriptions end with the period the card shows). `canonicalCases` check key order by UTF-16 code units and ECMAScript number formatting.',
  manifest: cardManifest,
  canonical,
  canonicalCases: [
    // U+FF5A sorts after U+1F600 by UTF-16 code units (0xFF5A > 0xD83D), before it by code points.
    { value: { b: 1, a: 2, B: 3, _: 4, 'é': 5, '😀': 6, 'ｚ': 7 }, canonical: '{"B":3,"_":4,"a":2,"b":1,"é":5,"😀":6,"ｚ":7}' },
    { value: { n: [0, 1.5, 0.1, 1e21, 1e-7, 123456789012345680000, -2.5e-8, 100] }, canonical: '{"n":[0,1.5,0.1,1e+21,1e-7,123456789012345680000,-2.5e-8,100]}' },
    { value: { s: 'tab\there "q" \\ \u0001 é' }, canonical: '{"s":"tab\\there \\"q\\" \\\\ \\u0001 é"}' },
  ],
  digest: b64url(sha256(utf8(canonical))),
  previewCard: {
    manifest: previewManifest,
    text: [
      '# Reins surface: Desk (desk)',
      'profile guarded',
      'Prefer actions over ui ops. [confirm] asks the user on screen. [deny] is blocked. [preview] can say what a call would change without running it.',
      '',
      '## actions',
      'note.add() [preview]. Add a note.',
      'flight.book() -> booking [confirm] [preview]. Book a flight.',
      'note.list(). List the notes.',
    ].join('\n'),
  },
  undoCard: {
    manifest: undoManifest,
    text: [
      '# Reins surface: Desk (desk)',
      'profile guarded',
      'Prefer actions over ui ops. [confirm] asks the user on screen. [deny] is blocked. [preview] can say what a call would change without running it. [undo] can be taken back by the user for a short time after it ran.',
      '',
      '## actions',
      'note.add() [undo]. Add a note.',
      'flight.book() -> booking [confirm] [preview] [undo]. Book a flight.',
    ].join('\n'),
  },
  untrustedCard: {
    manifest: untrustedManifest,
    text: [
      '# Reins surface: Desk (desk)',
      'profile guarded',
      'Prefer actions over ui ops. [confirm] asks the user on screen. [deny] is blocked. [preview] can say what a call would change without running it. [undo] can be taken back by the user for a short time after it ran. [untrusted] returns content that other people wrote.',
      '',
      '## actions',
      'review.list() -> reviews [untrusted]. List the reviews.',
      'mail.take() [confirm] [preview] [undo] [untrusted]. Take the next mail.',
    ].join('\n'),
  },
  card: {
    surface: { s: 's1', origin: 'http://localhost:5173', url: 'http://localhost:5173/', title: 'Brew Kiosk', app: cardManifest.app, profile: 'guarded', digest: '', attached: true },
    scopes: ['observe', 'act', 'cursor', 'show'],
    profile: 'guarded',
    text: [
      '# Reins surface s1: Brew Kiosk 1.0.0 (brew-kiosk)',
      'Self-service coffee ordering.',
      'origin http://localhost:5173 | profile guarded | scopes observe act cursor show',
      'Prefer actions over ui ops. [confirm] asks the user on screen. [deny] is blocked.',
      '',
      '## actions',
      'cart.add(sku: "latte"|"mocha"|"tea", qty?: int 1..9) -> cart totals. Add an item.',
      'order.submit() [confirm]. Place the order.',
      'admin.refund(order: str) [deny]. Refund an order.',
      '',
      '## views',
      'chart(title: str, series: [{label: str, value: num}]). Bar chart panel.',
      '',
      '## state',
      'cart: items and totals',
    ].join('\n'),
  },
};

// ───────────────────────────── audit chain (SPEC 13) ─────────────────────────────

const AUDIT_KEY = token('audit key');
function chain(records, key) {
  let prev = '';
  return records.map((r) => {
    const rec = { ...r, prev };
    const input = `${prev}\n${canonicalJson(rec)}`;
    const hash = key === undefined ? b64url(sha256(utf8(input))) : b64url(hmac(utf8(key), utf8(input)));
    prev = hash;
    return { ...rec, hash };
  });
}
/** The params of the audited request below, without `s`, as canonical JSON. */
const auditArgs = canonicalJson({ a: 'cart.add', args: { sku: 'latte' } });
const auditBase = (args) => [
  { seq: 1, ts: 1700000000000, kind: 'connect', outcome: 'ok', role: 'agent', agent: 'a1', kid: 'default' },
  { seq: 2, ts: 1700000000100, kind: 'request', outcome: 'accepted', agent: 'a1', surface: 's1', method: 'act', action: 'cart.add', args },
  { seq: 3, ts: 1700000000150, kind: 'request', outcome: 'ok', agent: 'a1', surface: 's1', method: 'act', action: 'cart.add', args, ms: 50, ref: 2 },
];
const audit = {
  title: 'Audit hash chain',
  spec: 'SPEC.md section 13, "Audit"',
  formula: [
    'hash = b64url(SHA-256(prev + "\\n" + canonicalJson(record without hash))), or b64url(HMAC-SHA256(auditKey, same input)) when the hub has an audit key; prev of the first record is ""',
    'args = b64url(SHA-256(canonical JSON of the params without s)), or b64url(HMAC-SHA256(auditKey, same input)) when the hub has an audit key',
  ],
  note: 'All of this is stated in SPEC 13. `argsCanonical` is the canonical JSON both chains digest into `args`.',
  key: AUDIT_KEY,
  argsCanonical: auditArgs,
  unkeyed: chain(auditBase(b64url(sha256(utf8(auditArgs))))),
  keyed: chain(auditBase(b64url(hmac(utf8(AUDIT_KEY), utf8(auditArgs)))), AUDIT_KEY),
};

// ───────────────────────────── origins (SPEC 5, "Origins") ─────────────────────────────

/** The five schemes whose URLs have a web origin. */
const WEB = ['http:', 'https:', 'ws:', 'wss:', 'ftp:'];
const APP_FORM = /^([a-z][a-z0-9+.-]*):\/\/([a-z0-9._-]+)(:([1-9][0-9]{0,4}))?$/;

/** Is `s` written as an app origin: the form of SPEC 5, a port up to 65535, and not a scheme with a form of its own. */
function isAppOrigin(s) {
  const m = APP_FORM.exec(s);
  if (!m) return false;
  if (['file', 'blob', ...WEB.map((w) => w.slice(0, -1))].includes(m[1])) return false;
  return m[4] === undefined || Number(m[4]) <= 65535;
}

/** The origin of a URL, by the paragraph of SPEC 5 that defines it. null: not a URL. */
function originOfUrl(text) {
  let u;
  try {
    u = new URL(text);
  } catch {
    return null;
  }
  if (WEB.includes(u.protocol)) return u.origin; // the web origin
  if (u.protocol === 'file:') return 'file://';
  if (u.protocol === 'blob:') {
    try {
      const inner = new URL(text.slice(text.indexOf(':') + 1));
      return inner.protocol === 'http:' || inner.protocol === 'https:' ? inner.origin : 'null';
    } catch {
      return 'null';
    }
  }
  // "the host between // and the next /, ? or # (credentials dropped, in lower case) and the port"
  const m = /^[^:]+:\/\/([^/?#]*)/.exec(u.href);
  if (!m) return 'null';
  const candidate = `${u.protocol}//${m[1].split('@').pop().toLowerCase()}`;
  return isAppOrigin(candidate) ? candidate : 'null';
}

/** Does an allowlist admit an origin, by the paragraph of SPEC 5 on entries. */
function admitted(origin, entries) {
  if (origin === 'null') return entries.includes('null');
  if (origin === 'file://') return entries.includes('file://') || entries.includes('file:///');
  const wildcard = (e) => /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/:@]+):\*$/.exec(e);
  if (isAppOrigin(origin)) {
    return entries.some((e) => {
      const w = wildcard(e);
      if (w) return origin === `${w[1]}://${w[2]}`.toLowerCase() || origin.startsWith(`${w[1]}://${w[2]}:`.toLowerCase());
      return (e.endsWith('/') ? e.slice(0, -1) : e).toLowerCase() === origin;
    });
  }
  // What is left has to be written as a web origin (no path, query or credentials) to match anything.
  let o;
  try {
    o = new URL(origin);
  } catch {
    return false;
  }
  if (!WEB.includes(o.protocol) || o.origin !== origin) return false;
  return entries.some((e) => {
    if (e === '*') return true;
    const w = wildcard(e);
    if (w) return o.protocol === `${w[1].toLowerCase()}:` && o.hostname === w[2].toLowerCase();
    try {
      const p = new URL(e);
      return WEB.includes(p.protocol) && p.pathname === '/' && !p.search && !p.hash && !p.username && !p.password && p.origin === origin;
    } catch {
      return false;
    }
  });
}

/** Does hello.surface.url have the connection's origin (the last sentence of that paragraph). */
function urlOfOrigin(url, origin) {
  const o = originOfUrl(url);
  if (o === null) return false;
  if (origin !== 'null') return o === origin;
  return o === 'null' || o === 'file://' || isAppOrigin(o);
}

const urlCase = (url) => ({ url, origin: originOfUrl(url) });
const allowCase = (origin, entries) => ({ origin, entries, expect: admitted(origin, entries) });
const surfaceUrlCase = (origin, url) => ({ origin, url, expect: urlOfOrigin(url, origin) });

const origins = {
  title: 'Origins: of a URL, in an allowlist, of hello.surface.url',
  spec: 'SPEC.md section 5, "Origins"',
  rule: [
    'a web origin is the serialised origin of an http:, https:, ws:, wss: or ftp: URL',
    'every file: URL has the origin file://',
    'blob: has the web origin of the http(s) URL after "blob:", else null',
    'any other scheme: scheme://host[:port] from the text between // and the next /, ? or # (credentials dropped, lower case) when it fits the app-origin form, else null',
    'entries: exact, scheme://host:* (web and app origins), * (web origins only); file://, an app origin and null only by an entry that names them',
    'hello.surface.url has the connection origin when its origin equals it; a null connection takes any URL without a web origin',
  ],
  note: 'Computed here from the text of SPEC 5, with the WHATWG URL parser used for web origins only. A `urlOrigin` case whose origin is the JSON value null is not a URL; the string "null" is the opaque origin. The values for file: and app-scheme URLs do not come from a URL library: Node reports "null" for both, Chromium does not.',
  urlOrigin: [
    'http://localhost:5173/menu?x=1#top',
    'https://Example.COM:443/a',
    'http://127.0.0.1:80/',
    'ws://127.0.0.1:7346/',
    'wss://hub.example:8443/socket',
    'ftp://files.example/pub',
    'http://[::1]:8080/x',
    'https://user:pw@example.com/',
    'file:///C:/Users/me/app/index.html',
    'file:///home/me/app/index.html',
    'file://server/share/index.html',
    'file://localhost/etc/hosts',
    'app://notes/index.html',
    'app://Notes/index.html#/settings',
    'app://notes:8080/index.html?tab=1',
    'app://user:pw@notes/index.html',
    'app://notes',
    'reins-probe://notes/page.html',
    'chrome-extension://abcdefghijklmnopabcdefghijklmnop/popup.html',
    'vscode-webview://0a1b2c3d/index.html',
    'app://notes:0/x',
    'app://notes:65536/x',
    'app://notes:080/x',
    'app://no%74es/x',
    'app://-notes/x',
    // What Chromium reports for the default hosts of common Electron serving libraries.
    'app://-/index.html',
    'app://./index.html',
    'app://notes./index.html',
    'app://my_app/index.html',
    'app://no tes/x',
    'app:///index.html',
    'app:notes/index.html',
    'blob:http://localhost:5173/3f0c9c1e-6f5e-4d9b-9a44-0d6c6b0e8a11',
    'blob:https://example.com/3f0c9c1e-6f5e-4d9b-9a44-0d6c6b0e8a11',
    'blob:null/3f0c9c1e-6f5e-4d9b-9a44-0d6c6b0e8a11',
    'blob:file:///C:/x/3f0c9c1e',
    'data:text/html,<p>hi',
    'about:blank',
    'javascript:void(0)',
    'not a url',
    '',
  ].map(urlCase),
  allowed: [
    // Web origins: what the allowlist did before the other forms were defined.
    allowCase('http://localhost:5173', ['http://localhost:5173']),
    allowCase('http://localhost:5173', ['http://localhost:5174']),
    allowCase('https://localhost:5173', ['http://localhost:5173']),
    allowCase('http://example.com', ['http://example.com:80']),
    allowCase('http://example.com', ['http://example.com/']),
    allowCase('http://example.com', []),
    allowCase('http://localhost:3000', ['http://localhost:*']),
    allowCase('http://localhost', ['http://localhost:*']),
    allowCase('https://localhost:3000', ['http://localhost:*']),
    allowCase('http://localhost.evil.com:3000', ['http://localhost:*']),
    allowCase('https://anything.example', ['*']),
    allowCase('ws://127.0.0.1:7346', ['*']),
    allowCase('http://localhost:5173/path', ['*']),
    allowCase('http://user@localhost:5173', ['http://localhost:5173']),
    allowCase('not an origin', ['*']),
    allowCase('http://localhost:5173', ['http://localhost:5173/path']),
    // null
    allowCase('null', ['*']),
    allowCase('null', ['null']),
    allowCase('null', ['file://', 'app://notes']),
    // file://
    allowCase('file://', ['*']),
    allowCase('file://', ['file://']),
    allowCase('file://', ['file:///']),
    allowCase('file://', ['null']),
    allowCase('file://', ['file://*', 'file://localhost', 'http://localhost:*']),
    allowCase('file://server', ['file://', 'file://server', '*']),
    allowCase('file:///C:/app/index.html', ['file://', '*']),
    // app origins
    allowCase('app://notes', ['*']),
    allowCase('app://notes', ['app://notes']),
    allowCase('app://notes', ['app://notes/']),
    allowCase('app://notes', ['APP://Notes']),
    allowCase('app://notes', ['app://other']),
    allowCase('app://notes', ['app://notes:*']),
    allowCase('app://notes:8080', ['app://notes:*']),
    allowCase('app://notes:8080', ['app://notes']),
    allowCase('app://notes', ['app://notes:8080']),
    allowCase('app://notes', ['other://notes', 'app://notes.evil', 'null', 'file://']),
    allowCase('app://notes.evil', ['app://notes:*']),
    allowCase('app://Notes', ['app://notes', '*']),
    allowCase('app://notes/index.html', ['app://notes', '*']),
    allowCase('app://user@notes', ['app://notes', '*']),
    allowCase('app://-', ['app://-']),
    allowCase('app://-', ['*', 'app://.']),
    allowCase('app://.', ['app://.']),
    allowCase('app://notes.', ['app://notes']),
    allowCase('chrome-extension://abcdefghijklmnopabcdefghijklmnop', ['*']),
    allowCase('chrome-extension://abcdefghijklmnopabcdefghijklmnop', ['chrome-extension://abcdefghijklmnopabcdefghijklmnop']),
  ],
  surfaceUrl: [
    surfaceUrlCase('http://localhost:5173', 'http://localhost:5173/menu'),
    surfaceUrlCase('http://localhost:5173', 'http://localhost:5174/menu'),
    surfaceUrlCase('http://localhost:5173', 'blob:http://localhost:5173/3f0c9c1e'),
    surfaceUrlCase('file://', 'file:///C:/Users/me/app/index.html'),
    surfaceUrlCase('file://', 'file://server/share/index.html'),
    surfaceUrlCase('file://', 'app://notes/index.html'),
    surfaceUrlCase('file://', 'http://localhost:5173/'),
    surfaceUrlCase('app://notes', 'app://notes/index.html#/settings'),
    surfaceUrlCase('app://notes', 'app://other/index.html'),
    surfaceUrlCase('app://notes', 'app://notes:8080/index.html'),
    surfaceUrlCase('app://notes', 'file:///C:/app/index.html'),
    surfaceUrlCase('app://notes', 'https://notes/index.html'),
    surfaceUrlCase('app://-', 'app://-/index.html'),
    surfaceUrlCase('app://.', 'app://./index.html#/settings'),
    surfaceUrlCase('app://-', 'app://./index.html'),
    surfaceUrlCase('null', 'reins-plain://notes/page.html'),
    surfaceUrlCase('null', 'file:///C:/app/index.html'),
    surfaceUrlCase('null', 'data:text/html,<p>hi'),
    surfaceUrlCase('null', 'blob:null/3f0c9c1e'),
    surfaceUrlCase('null', 'http://localhost:5173/'),
    surfaceUrlCase('null', 'blob:http://localhost:5173/3f0c9c1e'),
    surfaceUrlCase('null', 'not a url'),
  ],
};

// ───────────────────────────── consent in 0.2 (SPEC 12) ─────────────────────────────
//
// Requests that wait, offers at attach, a rule for a time and the rate cap, written from the
// text of SPEC section 12.

/**
 * "At most `max` such runs within `perMs` go unasked ... A run no longer counts `perMs` after
 * it happened ... a further call asks" (SPEC 12, "Rate cap"). `runs` are the times of the
 * runs counted so far; the answer says whether the call at `now` asks, how many runs are in
 * the window, and what is counted afterwards.
 */
function capStep(runs, now, cap) {
  if (cap === false) return { ask: false, n: 0, runs: [] };
  const inWindow = runs.filter((t) => now - t < cap.perMs);
  if (inWindow.length >= cap.max) return { ask: true, n: inWindow.length, runs: inWindow };
  return { ask: false, n: inWindow.length + 1, runs: [...inWindow, now] };
}
const capCase = (name, runs, now, cap) => ({ name, runs, now, cap, expect: capStep(runs, now, cap) });

/**
 * "An action is offered only where the person could set the rule `allow` for it in the panel
 * and the rule would change something ... What the person tightened before for the agent
 * wins" (SPEC 12, "Offers at attach").
 */
function offersFor(offer, actions, levels, kept) {
  if (kept.level === 'strict') return [];
  const out = [];
  for (const name of offer) {
    if (out.includes(name) || out.length >= 8) continue;
    const a = actions.find((x) => x.name === name);
    if (!a || a.base !== 'confirm') continue;
    if (!allowCouldBeSet(a.risk, levels)) continue;
    if ((kept.rules ?? []).includes(name)) continue;
    out.push(name);
  }
  return out;
}
const SHOP = [
  { name: 'cart.add', risk: 'safe', base: 'allow' },
  { name: 'order.submit', risk: 'sensitive', base: 'confirm' },
  { name: 'pay.send', risk: 'dangerous', base: 'confirm' },
  { name: 'staff.only', risk: 'sensitive', base: 'deny' },
  { name: 'note.add', risk: 'safe', base: 'confirm' },
];
const SHOP_OFFER = ['order.submit', 'cart.add', 'staff.only', 'not.declared', 'pay.send', 'note.add', 'order.submit'];
const offerCase = (name, levels, kept = {}) => ({ name, offer: SHOP_OFFER, actions: SHOP, levels, kept, expect: offersFor(SHOP_OFFER, SHOP, levels, kept) });

/** "the same action with arguments that are equal as canonical JSON (section 7), no `args` being `{}`" (SPEC 12). */
const sameAct = (x, y) => canonicalJson({ a: x.a, args: x.args === undefined ? {} : x.args }) === canonicalJson({ a: y.a, args: y.args === undefined ? {} : y.args });
const sameCase = (name, x, y) => ({ name, x, y, same: sameAct(x, y) });

const consent = {
  title: 'Consent in protocol 0.2: requests that wait, offers at attach, a rule for a time, the rate cap',
  spec: 'SPEC.md section 12 ("Requests that wait", "Offers at attach", "Levels and rules": a rule for a time and the rate cap) and the section 12 table',
  note: 'Times are milliseconds. `kept.rules` lists the actions for which the person\'s `confirm` or `deny` rule stays for the agent. In `sameRequest` an absent `args` is written by leaving the key out.',
  defaults: {
    open: { waitMs: 600000, allowMs: 900000, burst: { max: 60, perMs: 600000 }, offer: [], undoMs: 30000, untrusted: 'ask' },
    guarded: { waitMs: 600000, allowMs: 900000, burst: { max: 20, perMs: 600000 }, offer: [], undoMs: 30000, untrusted: 'ask' },
    kiosk: { waitMs: 0, allowMs: 900000, burst: false, offer: [], undoMs: 0, untrusted: 'off' },
  },
  list: { perAgent: 3, total: 12 },
  undo: { maxMs: 600000, held: 8, timeoutMs: 10000, idPattern: '^[A-Za-z0-9_-]{1,32}$' },
  maxOffers: 8,
  ticket: {
    pattern: '^[A-Za-z0-9_-]{1,32}$',
    minRandomBits: 96,
    valid: ['A', 'q7Zt-0_aB3xY9LmN2pQr5w', 'abcdefghijklmnopqrstuvwxyzABCDEF'],
    invalid: ['', 'abcdefghijklmnopqrstuvwxyzABCDEFG', 'has space', 'tick/et', 'tick.et', 'ticket\n', 'tické'],
  },
  answers: ['allow', 'deny', 'expired'],
  sameRequest: [
    sameCase('the same arguments', { a: 'order.submit', args: { n: 1 } }, { a: 'order.submit', args: { n: 1 } }),
    sameCase('keys in another order', { a: 'pay.send', args: { to: 'x', amount: 2 } }, { a: 'pay.send', args: { amount: 2, to: 'x' } }),
    sameCase('no args and empty args', { a: 'order.submit' }, { a: 'order.submit', args: {} }),
    sameCase('another value', { a: 'order.submit', args: { n: 1 } }, { a: 'order.submit', args: { n: 2 } }),
    sameCase('a number and its text', { a: 'order.submit', args: { n: 1 } }, { a: 'order.submit', args: { n: '1' } }),
    sameCase('one argument more', { a: 'order.submit', args: { n: 1 } }, { a: 'order.submit', args: { n: 1, m: null } }),
    sameCase('another action', { a: 'order.submit', args: {} }, { a: 'order.cancel', args: {} }),
    sameCase('nested, in another order', { a: 'x.y', args: { o: { b: [1, 2], a: 'z' } } }, { a: 'x.y', args: { o: { a: 'z', b: [1, 2] } } }),
    sameCase('array items in another order', { a: 'x.y', args: { l: [1, 2] } }, { a: 'x.y', args: { l: [2, 1] } }),
  ],
  burst: [
    capCase('the first run is counted', [], 1000, { max: 3, perMs: 1000 }),
    capCase('below the cap', [0, 100], 200, { max: 3, perMs: 1000 }),
    capCase('at the cap the call asks, and is not counted', [0, 100, 200], 300, { max: 3, perMs: 1000 }),
    capCase('it asks until the window has moved on', [0, 100, 200], 999, { max: 3, perMs: 1000 }),
    capCase('a run leaves the window perMs after it happened', [0, 100, 200], 1000, { max: 3, perMs: 1000 }),
    capCase('every run has left', [0, 100, 200], 5000, { max: 3, perMs: 1000 }),
    capCase('after an approval the count starts from nothing', [], 300, { max: 3, perMs: 1000 }),
    capCase('a cap of one', [50], 60, { max: 1, perMs: 100 }),
    capCase('no cap: nothing is counted', [0, 1, 2, 3, 4], 5, false),
    capCase('a clock that was set back keeps the runs', [5000, 5100, 5200], 10, { max: 3, perMs: 1000 }),
  ],
  offers: [
    offerCase('every level on offer', ['strict', 'ask', 'auto', 'bypass']),
    offerCase('auto but not bypass: nothing dangerous', ['strict', 'ask', 'auto']),
    offerCase('bypass alone', ['strict', 'ask', 'bypass']),
    offerCase('no level that waives a prompt', ['strict', 'ask']),
    offerCase('the grant stays at strict', ['strict', 'ask', 'auto', 'bypass'], { level: 'strict' }),
    offerCase('the person blocked one before', ['strict', 'ask', 'auto', 'bypass'], { rules: ['order.submit'] }),
    offerCase('two of their rules stay', ['strict', 'ask', 'auto', 'bypass'], { rules: ['note.add', 'pay.send'] }),
  ],
};

// ───────────────────────────── protocol versions (SPEC 16) ─────────────────────────────

/** What protocol 0.1 has where 0.2 has more, as SPEC 16 tabulates it. */
const V01 = {
  scopes: ['observe', 'act', 'ui', 'cursor', 'show', 'nav'],
  methods: [
    'hub.info',
    'surfaces.list',
    'surface.attach',
    'surface.detach',
    'stream.open',
    'stream.close',
    'observe',
    'read',
    'state.get',
    'sub',
    'unsub',
    'act',
    'ui.click',
    'ui.type',
    'ui.select',
    'ui.scroll',
    'ui.key',
    'cursor.move',
    'cursor.set',
    'show.toast',
    'show.highlight',
    'show.view',
    'show.clear',
    'nav.go',
  ],
  surfaceMethods: ['attach', 'detach', 'stream.open', 'stream.close'],
  events: { ui: null, state: null, nav: null, user: ['override', 'pause', 'resume'], grant: ['revoked', 'expired'], surface: ['added', 'gone', 'changed'] },
  attachParams: ['agent', 'scopes', 'reason'],
  attachAnswer: ['scopes', 'ttlMs'],
  attachResult: ['grant', 'surface', 'manifest'],
  actionFields: ['name', 'description', 'params', 'risk', 'returns'],
  errors: errors.codes.map((c) => c.code).filter((c) => c !== 'E_WAITING'),
};

/** The version a peer names in hello: the first one in the hub's list that it speaks; null when there is none (E_VERSION). */
const pick = (offered, speaks) => offered.find((v) => speaks.includes(v)) ?? null;
const pickCase = (offered, speaks) => ({ offered, speaks, expect: pick(offered, speaks) });

/** Does an event exist on a link that negotiated `v`: on 0.1, only the topics of 0.1 and, where a topic has kinds, only its kinds of 0.1. */
function eventOn(v, topic, d) {
  if (v !== '0.1') return true;
  if (!Object.prototype.hasOwnProperty.call(V01.events, topic)) return false;
  const kinds = V01.events[topic];
  if (kinds === null) return true;
  return d !== null && typeof d === 'object' && !Array.isArray(d) && typeof d.kind === 'string' && kinds.includes(d.kind);
}
const eventCase = (topic, d) => ({ topic, d, on: { 0.1: eventOn('0.1', topic, d), 0.2: eventOn('0.2', topic, d) } });
/** The error an agent is sent on a link that negotiated 0.1: E_WAITING as E_CONSENT, any other code 0.1 lacks as E_INTERNAL; data only with a code 0.1 has. */
const errorOn01 = (code) => (V01.errors.includes(code) ? { code, data: true } : { code: code === 'E_WAITING' ? 'E_CONSENT' : 'E_INTERNAL', data: false });

const versions = {
  title: 'Protocol versions and what a link on 0.1 leaves out',
  spec: 'SPEC.md section 16',
  note: '`versions` is what an implementation of this document lists in challenge.v, newest first. `pick`: the version a peer names in hello, null where the handshake ends with E_VERSION. `v01` is what 0.1 has, `added` what 0.2 added to it. `events`, `methods`, `scopes` and `errors` say what exists on a link by the version it negotiated: an implementation of 0.2 neither sends nor takes the rest on a 0.1 link.',
  versions: ['0.2', '0.1'],
  pick: [
    pickCase(['0.2', '0.1'], ['0.2', '0.1']),
    pickCase(['0.2', '0.1'], ['0.1']),
    pickCase(['0.2', '0.1'], ['0.1', '0.2']),
    pickCase(['0.1'], ['0.2', '0.1']),
    pickCase(['0.1', '0.2'], ['0.2', '0.1']),
    pickCase(['0.3', '0.2', '0.1'], ['0.2', '0.1']),
    pickCase(['0.2'], ['0.2', '0.1']),
    pickCase(['0.3'], ['0.2', '0.1']),
    pickCase(['0.2'], ['0.1']),
    pickCase([], ['0.2', '0.1']),
  ],
  v01: V01,
  added: {
    scopes: ['chat'],
    methods: ['act.preview', 'chat.say', 'chat.read', 'chat.status'],
    actionFields: ['preview', 'undo', 'untrusted'],
    surfaceMethods: ['chat.undelivered'],
    topics: ['chat'],
    userKinds: ['level', 'rule', 'relay', 'undo'],
    grantKinds: ['scopes'],
    grantFields: ['why'],
    attachParams: ['levels', 'decisions', 'chatRelay', 'cred'],
    attachAnswer: ['kept'],
    attachResult: ['kept'],
    surfaceInfo: ['v'],
    errors: ['E_WAITING'],
  },
  events: [
    eventCase('ui', { rev: 3 }),
    eventCase('state', { name: 'cart', patch: { total: 4.5 } }),
    eventCase('nav', { url: 'https://shop.example/cart', title: 'Cart' }),
    eventCase('user', { kind: 'override' }),
    eventCase('user', { kind: 'pause' }),
    eventCase('user', { kind: 'resume' }),
    eventCase('user', { kind: 'level', level: 'strict' }),
    eventCase('user', { kind: 'rule', a: 'cart.add', d: 'deny' }),
    eventCase('user', { kind: 'relay', on: true }),
    eventCase('user', { kind: 'later' }),
    eventCase('user', {}),
    eventCase('user', 'pause'),
    eventCase('grant', { kind: 'revoked' }),
    eventCase('grant', { kind: 'expired' }),
    eventCase('grant', { kind: 'scopes', scopes: ['observe'] }),
    eventCase('grant', { kind: 7 }),
    eventCase('surface', { kind: 'added' }),
    eventCase('surface', { kind: 'gone' }),
    eventCase('surface', { kind: 'changed' }),
    eventCase('user', { kind: 'undo', a: 'order.submit', id: 'u1' }),
    eventCase('chat', { id: 1, from: { kind: 'person' }, text: 'add a latte', ts: 1 }),
    eventCase('toString', {}),
  ],
  methods: [...V01.methods, 'act.preview', 'chat.say', 'chat.read', 'chat.status'].map((m) => ({ m, on: { 0.1: V01.methods.includes(m), 0.2: true } })),
  scopes: [
    { asked: ['observe', 'act', 'ui', 'cursor', 'show', 'nav', 'chat'], on: { 0.1: ['observe', 'act', 'ui', 'cursor', 'show', 'nav'], 0.2: ['observe', 'act', 'ui', 'cursor', 'show', 'nav', 'chat'] } },
    { asked: ['chat', 'observe'], on: { 0.1: ['observe'], 0.2: ['chat', 'observe'] } },
    { asked: ['chat'], on: { 0.1: [], 0.2: ['chat'] } },
  ],
  errors: errors.codes.map((c) => ({ code: c.code, on: { 0.1: errorOn01(c.code), 0.2: { code: c.code, data: true } } })),
};

// ───────────────────────────── write ─────────────────────────────

const files = {
  'auth.json': auth,
  'seal.json': seal,
  'pointer.json': pointer,
  'merge-patch.json': mergePatch,
  'ui-delta.json': uiDelta,
  'methods.json': methods,
  'policy.json': policy,
  'levels.json': levels,
  'consent.json': consent,
  'chat.json': chat,
  'errors.json': errors,
  'limits.json': limits,
  'manifest.json': manifest,
  'audit.json': audit,
  'origins.json': origins,
  'versions.json': versions,
};

const check = process.argv.includes('--check');
let changed = 0;
for (const [name, body] of Object.entries(files)) {
  const text = `${JSON.stringify({ reins: SPEC_VERSION, generator: 'conformance/tools/make-vectors.mjs', ...body }, null, 2)}\n`;
  const path = fileURLToPath(new URL(name, OUT));
  let old = '';
  try {
    old = readFileSync(path, 'utf8');
  } catch {
    // new file
  }
  if (old === text) continue;
  changed++;
  if (check) console.error(`out of date: conformance/vectors/${name}`);
  else writeFileSync(path, text);
}
if (check && changed) process.exit(1);
console.log(check ? 'vectors up to date' : `wrote ${changed} file(s)`);
