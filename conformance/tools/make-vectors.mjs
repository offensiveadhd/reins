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
  scopes: ['observe', 'act', 'ui', 'cursor', 'show', 'nav'],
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
  readOnly: { note: 'READ_ONLY_METHODS as listed in SPEC.md section 9, "Pause".', methods: ['observe', 'read', 'state.get', 'sub', 'unsub'] },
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
  note: '"navigation: same origin" is checked as a non-empty nav prefix list that admits a same-origin path; "off" as an empty list. "user controls" maps to human.pause and human.stop. "a page inside a frame: refused" is framed == false. The kiosk attach entry "allow, with a provisioned agent" is checked as attach == allow. `defaults` are the remaining rows of the table, in Policy field names and milliseconds.',
  profiles: {
    open: { attach: 'allow', risk: { safe: 'allow', sensitive: 'confirm', dangerous: 'confirm' }, scopes: ['observe', 'act', 'ui', 'cursor', 'show', 'nav'], exposure: 'auto', coordinates: true, framed: false, navigation: 'same origin', controls: { pause: true, stop: true } },
    guarded: { attach: 'confirm', risk: { safe: 'allow', sensitive: 'confirm', dangerous: 'deny' }, scopes: ['observe', 'act', 'ui', 'cursor', 'show', 'nav'], exposure: 'auto', coordinates: true, framed: false, navigation: 'same origin', controls: { pause: true, stop: true } },
    kiosk: { attach: 'allow', risk: { safe: 'allow', sensitive: 'deny', dangerous: 'deny' }, scopes: ['observe', 'act', 'cursor', 'show'], exposure: 'annotated', coordinates: false, framed: false, navigation: 'off', controls: { pause: true, stop: false } },
  },
  defaults: {
    open: { remember: 'session', consentTimeoutMs: 60000, yieldMs: 600, ttlMs: 8 * 3600000, idleMs: 30 * 60000, rates: { observe: 30, act: 30, ui: 60, cursor: 120, show: 30, nav: 2 }, pointerRate: 4000 },
    guarded: { remember: 'never', consentTimeoutMs: 60000, yieldMs: 800, ttlMs: 2 * 3600000, idleMs: 15 * 60000, rates: { observe: 20, act: 20, ui: 40, cursor: 60, show: 20, nav: 1 }, pointerRate: 2000 },
    kiosk: { remember: 'never', consentTimeoutMs: 30000, yieldMs: 400, ttlMs: 8 * 3600000, idleMs: 5 * 60000, rates: { observe: 20, act: 10, ui: 0, cursor: 60, show: 10, nav: 0 }, pointerRate: 2000 },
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
  spec: 'SPEC.md section 6 (the table of codes) and sections 4 to 16',
  note: '`codes` is the complete list of SPEC 6, in the order of the table, with where the spec uses each.',
  codes: [
    { code: 'E_BAD_FRAME', where: '4: invalid JSON, unknown t, missing field' },
    { code: 'E_VERSION', where: '16 no common version' },
    { code: 'E_AUTH', where: '5 failed hello, surface key required, key confirmation failed, transcript not well-formed' },
    { code: 'E_ORIGIN', where: '5 origin not allowed for an agent credential or on the surface allowlist; surface url of another origin' },
    { code: 'E_TOO_LARGE', where: '4 oversize frame; 9 act result over 32 KiB; 12 consent arguments too large' },
    { code: 'E_UNKNOWN_METHOD', where: '6 and 16 unknown method' },
    { code: 'E_BAD_ARGS', where: '6 params nested too deeply; 9 unknown action, args fail the schema' },
    { code: 'E_NO_SURFACE', where: '6 unknown surface id, or one the credential may not attach to' },
    { code: 'E_NOT_ATTACHED', where: '8 no live grant' },
    { code: 'E_SCOPE', where: '8 empty scope intersection, grant lacks scope' },
    { code: 'E_DENIED', where: '5 manifest pin; 8 attach deny; 9 act deny, private target, nav, stream.open without coordinates' },
    { code: 'E_CONSENT', where: '8 attach refused; 9 act refused; 12 third refusal revokes' },
    { code: 'E_PAUSED', where: '9 pause; 12 indicator not usable, the person keeps using the page' },
    { code: 'E_RATE', where: '8 attach burst; 11 pointer rate; 12 cool-off; 13 token buckets and admission' },
    { code: 'E_NO_TARGET', where: '9 disabled, unknown, detached, unexposed or read-only target' },
    { code: 'E_TIMEOUT', where: '6 request timeout' },
    { code: 'E_GONE', where: '6 surface disconnected with requests pending' },
    { code: 'E_BUSY', where: '5 more than 16 pending handshakes; 8 attach in flight; 9 prompt up; 12 prompts; 13 capacity, a peer that does not read' },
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
  versions: ['0.1'],
  manifest: { maxBytes: 64 * KiB, maxActions: 256, maxViews: 64 },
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
  consent: { maxEntries: 40, maxDepth: 4, maxCodePoints: 2000, perAgent: 1, total: 4, armMs: 500 },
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
