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
const SPEC_VERSION = '0.1';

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
    'b64url is RFC 4648 base64url without padding. The key is the UTF-8 bytes of the secret (stated). The HMAC message is taken as UTF-8 bytes; the spec does not say how the message string is encoded, which matters only for a non-ASCII kid (third case; the reference implementation uses UTF-8). Nonces and keys here are fixed stand-ins for the random values.',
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
/**
 * The handshake texts the seal keys are bound to, in order, as the spec lists them.
 * To bind more frames (for example the challenge text), add them here and to
 * `transcriptFields` below; th and both keys follow.
 */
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
    'Three details are not written in the spec and were taken from the reference implementation (packages/core/src/seal.ts): (1) the SHA-256 input and the HMAC message are UTF-8 bytes; (2) the HMAC output k is used as the raw 32-byte key of the frame MAC (not its base64url text); (3) the payload of a text message is its UTF-8 bytes. The spec writes `b64url(SHA-256(...))` inside the key formula, which fixes th as base64url text. `macOnly` entries use sequence numbers that the public API cannot reach (the counter starts at 0 and is internal); they are here for other implementations.',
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
  spec: 'SPEC.md section 11 ("layout in protocol.ts") and section 15 (encodePointer clamps)',
  layout: [
    'offset 0  u8   kind  0x01 (BIN_POINTER)',
    'offset 1  u8   flags 0x01 PTR_FLAG_DROPPABLE, 0x02 PTR_FLAG_END',
    'offset 2  u16  ch',
    'offset 4  u32  seq of the first point',
    'offset 8  u16  n, number of points',
    'offset 10 n x { u16 x, u16 y, u16 dt }, all little-endian; x and y are viewport fractions scaled to 0..65535',
  ],
  note:
    'SPEC.md does not contain the layout; section 11 points to the comment in packages/core/src/protocol.ts, copied above. Coordinates here are exact multiples of 1/65535, so any rounding rule gives the same bytes. The spec does not say how a fraction that is not such a multiple is rounded: `rounding` records what the reference implementation does (round to nearest, half up) and is informative only.',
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
  rounding: [{ point: { x: 0.5, y: 0.25, dt: 0 }, expect: { xu: 32768, yu: 16384, dt: 0 }, note: 'reference implementation: Math.round(x * 65535); not stated in the spec' }],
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
    '`apply` cases are the examples of RFC 7396 appendix A. `diff` cases list (from, to) pairs; any patch P with apply(from, P) == to is correct, so only that property is checked. The spec does not say what a diff of equal values is; the reference API returns undefined (section 15). Merge patch cannot express a property whose value is null, so no `to` below contains one.',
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
  equal: [{ from: { a: [1, { b: 2 }] }, to: { a: [1, { b: 2 }] } }, { from: 3, to: 3 }],
};

// ───────────────────────────── UI-tree deltas (SPEC 10) ─────────────────────────────

const N = (h, role, extra = {}) => ({ h, role, ...extra });
const uiDelta = {
  title: 'UI-tree delta operations',
  spec: 'SPEC.md section 10, "Applying a delta" and "Text rendering"',
  rule: 'Ops apply in order. A set whose handle is in the tree replaces that node in place. A set with a new handle is inserted right after the node of the preceding op when that op was a set, and at the front of the list otherwise.',
  note:
    '`apply` cases follow the rule literally. `diff` cases give (prev, next) pairs: the spec says diffNodes "implements this rule" but does not define which ops it emits, so only applyOps(prev, diffNodes(prev, next)) == next is checked. The spec does not say what `del` of an absent handle does; no case uses one.',
  apply: [
    { name: 'replace in place keeps the position', nodes: [N('e1', 'heading'), N('e2', 'button', { name: 'A' }), N('e3', 'link')], ops: [{ op: 'set', n: N('e2', 'button', { name: 'B' }) }], expect: [N('e1', 'heading'), N('e2', 'button', { name: 'B' }), N('e3', 'link')] },
    { name: 'new handle as the first op goes to the front', nodes: [N('e1', 'heading')], ops: [{ op: 'set', n: N('e9', 'button') }], expect: [N('e9', 'button'), N('e1', 'heading')] },
    { name: 'new handle after a set goes right after that node', nodes: [N('e1', 'heading'), N('e2', 'button')], ops: [{ op: 'set', n: N('e1', 'heading') }, { op: 'set', n: N('e5', 'link') }], expect: [N('e1', 'heading'), N('e5', 'link'), N('e2', 'button')] },
    { name: 'new handle after a del goes to the front', nodes: [N('e1', 'heading'), N('e2', 'button')], ops: [{ op: 'set', n: N('e2', 'button') }, { op: 'del', h: 'e1' }, { op: 'set', n: N('e7', 'link') }], expect: [N('e7', 'link'), N('e2', 'button')] },
    { name: 'a chain of new handles keeps its order', nodes: [N('e1', 'heading'), N('e2', 'button')], ops: [{ op: 'set', n: N('e1', 'heading') }, { op: 'set', n: N('ea', 'link') }, { op: 'set', n: N('eb', 'link') }], expect: [N('e1', 'heading'), N('ea', 'link'), N('eb', 'link'), N('e2', 'button')] },
    { name: 'move: del then re-set after an anchor', nodes: [N('e1', 'a'), N('e2', 'b'), N('e3', 'c')], ops: [{ op: 'del', h: 'e1' }, { op: 'set', n: N('e3', 'c') }, { op: 'set', n: N('e1', 'a') }], expect: [N('e2', 'b'), N('e3', 'c'), N('e1', 'a')] },
    { name: 'an anchor that changed nothing leaves the list as it was', nodes: [N('e1', 'a'), N('e2', 'b')], ops: [{ op: 'set', n: N('e2', 'b') }], expect: [N('e1', 'a'), N('e2', 'b')] },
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
  },
};

// ───────────────────────────── methods and scopes (SPEC 8, 9) ─────────────────────────────

const methods = {
  title: 'Agent methods, their scopes, and which take a surface id',
  spec: 'SPEC.md section 9 table; section 6 (hub methods); section 8 (scope order)',
  scopes: ['observe', 'act', 'ui', 'cursor', 'show', 'nav'],
  note: 'scope null means the method needs no grant scope. `takesSurface` follows "All but the first two and stream.close take s". `hub` lists the methods the hub answers itself; the spec names HUB_METHODS without listing it, so the list here is the set of table rows with no scope plus stream.open, which section 11 describes as a hub-managed channel.',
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
    { m: 'stream.open', scope: 'cursor', takesSurface: true, hub: true },
    { m: 'stream.close', scope: null, takesSurface: false, hub: true },
  ],
  readOnly: { note: 'SPEC.md section 9 "Ordering": observe, read and state.get are answered immediately; section 9 "Pause" names READ_ONLY_METHODS without listing it. sub and unsub only change subscriptions (scope observe).', methods: ['observe', 'read', 'state.get', 'sub', 'unsub'] },
  capScopes: [
    { requested: ['nav', 'observe', 'act'], caps: [], expect: ['observe', 'act', 'nav'] },
    { requested: ['observe', 'act', 'ui'], caps: [['act', 'observe']], expect: ['observe', 'act'] },
    { requested: ['ui'], caps: [['observe', 'act', 'cursor', 'show']], expect: [] },
    { requested: ['show', 'cursor', 'act', 'observe'], caps: [['observe', 'act', 'ui', 'cursor', 'show', 'nav'], ['cursor', 'observe']], expect: ['observe', 'cursor'] },
  ],
};

// ───────────────────────────── policy profiles (SPEC 12) ─────────────────────────────

const policy = {
  title: 'Policy profiles and action decisions',
  spec: 'SPEC.md section 12 table and "Action decisions"; strictness allow < confirm < deny (section 12 "Two enforcement points": the stricter decision)',
  note: '"navigation: same origin" is checked as a non-empty nav prefix list that admits a same-origin path; "off" as an empty list. "user controls" maps to human.pause and human.stop. The kiosk attach entry "allow, with a provisioned agent" is checked as attach == allow.',
  profiles: {
    open: { attach: 'allow', risk: { safe: 'allow', sensitive: 'confirm', dangerous: 'confirm' }, scopes: ['observe', 'act', 'ui', 'cursor', 'show', 'nav'], exposure: 'auto', coordinates: true, navigation: 'same origin', controls: { pause: true, stop: true } },
    guarded: { attach: 'confirm', risk: { safe: 'allow', sensitive: 'confirm', dangerous: 'deny' }, scopes: ['observe', 'act', 'ui', 'cursor', 'show', 'nav'], exposure: 'auto', coordinates: true, navigation: 'same origin', controls: { pause: true, stop: true } },
    kiosk: { attach: 'allow', risk: { safe: 'allow', sensitive: 'deny', dangerous: 'deny' }, scopes: ['observe', 'act', 'cursor', 'show'], exposure: 'annotated', coordinates: false, navigation: 'off', controls: { pause: true, stop: false } },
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

// ───────────────────────────── error codes and limits ─────────────────────────────

const errors = {
  title: 'Error codes',
  spec: 'SPEC.md sections 4 to 13 and 16',
  note: 'Every code the spec text names, with where. E_ORIGIN and E_NO_SURFACE appear only in packages/core/src/protocol.ts; the spec names no code for an origin refusal or an unknown surface id.',
  codes: [
    { code: 'E_BAD_FRAME', where: '4: invalid JSON, unknown t, missing field' },
    { code: 'E_TOO_LARGE', where: '4 oversize frame; 9 act result over 32 KiB; 12 consent arguments too large' },
    { code: 'E_AUTH', where: '5 failed hello' },
    { code: 'E_BUSY', where: '5 more than 16 pending handshakes; 8 second concurrent attach; 12 prompts; 13 capacity' },
    { code: 'E_TIMEOUT', where: '6 request timeout' },
    { code: 'E_GONE', where: '6 surface disconnected with requests pending' },
    { code: 'E_SCOPE', where: '8 empty scope intersection, grant lacks scope' },
    { code: 'E_DENIED', where: '8 attach deny; 9 act deny, private target, nav, stream.open without coordinates' },
    { code: 'E_CONSENT', where: '8 attach refused; 9 act refused' },
    { code: 'E_NOT_ATTACHED', where: '8 no live grant' },
    { code: 'E_RATE', where: '8 attach burst; 11 pointer rate; 13 token bucket' },
    { code: 'E_BAD_ARGS', where: '9 unknown action, args fail the schema' },
    { code: 'E_INTERNAL', where: '9 handler threw; 13 audit unavailable' },
    { code: 'E_NO_TARGET', where: '9 disabled, unknown, detached or unexposed target' },
    { code: 'E_PAUSED', where: '9 pause; 12 indicator not usable' },
    { code: 'E_UNKNOWN_METHOD', where: '16 unknown method' },
    { code: 'E_VERSION', where: '16 no common version' },
  ],
  byeOk: 'OK',
};

const KiB = 1024;
const limits = {
  title: 'Default limits and fixed numbers',
  spec: 'SPEC.md sections 3 to 13',
  note: 'Only numbers the spec states. The spec names heartbeatMs, reqTimeoutMs, consentTimeoutMs and PTR_INITIAL_CREDIT without giving their values.',
  defaultLimits: { maxText: 256 * KiB, maxBinary: 16 * KiB },
  defaultPort: 7346,
  subprotocol: 'reins.v1',
  versions: ['0.1'],
  manifest: { maxBytes: 64 * KiB, maxActions: 256, maxViews: 64 },
  maxResultBytes: 32 * KiB,
  maxNameChars: 120,
  maxValueChars: 200,
  handshake: { nonceBytes: 32, secretBytes: 32, minKeyChars: 32, helloTimeoutMs: 5000, failDelayMs: 200, failDelayMaxMs: 3000, failWindowMs: 60000, maxPending: 16, confirmTimeoutMs: 5000 },
  sealMacTextChars: 43,
  sealMacBytes: 32,
  sealKind: { text: 0x74, binary: 0x62 },
  agentNameMaxChars: 64,
  defaultSessionsPerCredential: 4,
  attach: { burst: 3, refillEveryMs: 2000 },
  capacity: { surfaces: 64, agents: 32, sessionsPerCredential: 4, streamsPerAgent: 8 },
  read: { defaultMax: 2000, capMax: 8000 },
  cursorLabelMaxChars: 40,
  uiEventMinIntervalMs: 100,
  heartbeatDropFactor: 2.5,
  consent: { maxEntries: 40, maxDepth: 4, maxChars: 6000, perAgent: 1, total: 4, armMs: 500 },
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
  audit: { maxBacklog: 1000, refusalsPerSecond: 20 },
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
const canonical = canonicalJson(cardManifest);
const manifest = {
  title: 'Manifest digest and prompt card',
  spec: 'SPEC.md section 7',
  note: 'digest = b64url(SHA-256(canonical JSON)), canonical = keys sorted, no whitespace. The spec does not say how keys are compared (all keys here are ASCII, so any order agrees) or how numbers are written (all numbers here are small integers). The card text is the example printed in section 7. The spec does not show the manifest behind the example; descriptions are taken to end with the period the card shows (the reference renderCard adds none). The spec calls the card "the same wherever it is produced", which is read here as normative for this input.',
  manifest: cardManifest,
  canonical,
  digest: b64url(sha256(utf8(canonical))),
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
const auditBase = [
  { seq: 1, ts: 1700000000000, kind: 'connect', outcome: 'ok', role: 'agent', agent: 'a1', kid: 'default' },
  { seq: 2, ts: 1700000000100, kind: 'request', outcome: 'accepted', agent: 'a1', surface: 's1', method: 'act', action: 'cart.add', args: b64url(sha256(utf8(canonicalJson({ a: 'cart.add', args: { sku: 'latte' } })))) },
  { seq: 3, ts: 1700000000150, kind: 'request', outcome: 'ok', agent: 'a1', surface: 's1', method: 'act', action: 'cart.add', args: b64url(sha256(utf8(canonicalJson({ a: 'cart.add', args: { sku: 'latte' } })))), ms: 50, ref: 2 },
];
const audit = {
  title: 'Audit hash chain',
  spec: 'SPEC.md section 13, "Audit"',
  formula: 'hash = sha256(prev + "\\n" + canonicalJson(record without hash)), or HMAC-SHA256(auditKey, same input) when the hub has an audit key; prev of the first record is ""',
  note: 'The spec does not say how the hash is encoded or that prev is empty for the first record; the reference implementation (packages/hub/src/audit.ts) uses base64url and "". `args` is the SHA-256 (base64url) of the canonical JSON of the request params without s.',
  key: AUDIT_KEY,
  unkeyed: chain(auditBase),
  keyed: chain(auditBase, AUDIT_KEY),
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
  'errors.json': errors,
  'limits.json': limits,
  'manifest.json': manifest,
  'audit.json': audit,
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
