// The reference implementation (@reins/core) against the language-neutral vectors in
// conformance/vectors/. The vectors were computed from SPEC.md by tools/make-vectors.mjs
// without using @reins/*; these tests check that the implementation reproduces them.
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  CHAT_MAX_NOTE,
  CHAT_MAX_TEXT,
  CHAT_READ_BYTES,
  CHAT_READ_DEFAULT,
  CHAT_READ_MAX,
  CHAT_RELAY,
  CHAT_SPEAK_METHODS,
  CHAT_STATES,
  CHAT_STATUS_TTL_MS,
  CHAT_TO_PERSON,
  CHAT_TRANSCRIPT_MAX,
  DEFAULT_LEVEL,
  DEFAULT_LIMITS,
  DEFAULT_PORT,
  ERROR_CODES,
  HUB_METHODS,
  LEVELS,
  MANIFEST_NEW_NAMES_PER_MIN,
  MANIFEST_SEEN_MAX,
  MANIFEST_UPDATE_BURST,
  MANIFEST_UPDATE_RATE,
  MAX_ACTIONS,
  MAX_MANIFEST_BYTES,
  MAX_NAME_CHARS,
  MAX_OFFERS,
  MAX_RESULT_BYTES,
  MAX_SURFACE_SESSIONS,
  MAX_VALUE_CHARS,
  MAX_VIEWS,
  METHOD_SCOPE,
  PTR_INITIAL_CREDIT,
  PTR_MAX_POINTS,
  READ_ONLY_METHODS,
  ReinsError,
  SCOPES,
  SEAL_KIND,
  SEAL_MAC_BYTES,
  SEAL_MAC_TEXT_LENGTH,
  SUPPORTED_VERSIONS,
  WS_SUBPROTOCOL,
  CreditGranter,
  allowRulePermitted,
  applyOps,
  binaryKind,
  burstStep,
  canonicalJson,
  capLevels,
  capScopes,
  chatAudience,
  chatDataLines,
  chatIdShown,
  chatMessage,
  chatNote,
  chatText,
  decideAct,
  decideAction,
  decodeFrame,
  decodePointer,
  deriveSealKeys,
  diffNodes,
  encodePointer,
  hmacSha256,
  hubDecision,
  hubProof,
  linkPair,
  manifestDigest,
  mergeApply,
  mergeDiff,
  methodScope,
  navAllowed,
  offeredActions,
  peerProof,
  playbackRate,
  randomToken,
  sha256,
  renderCard,
  renderOps,
  renderTree,
  resolvePolicy,
  sealLink,
  stricter,
  stricterRelay,
  validateManifest,
  checkPreview,
  PREVIEW_MAX_CHANGES,
  PREVIEW_MAX_LABEL,
  PREVIEW_MAX_SUMMARY,
  PREVIEW_MAX_VALUE,
  UNDO_MAX_MS,
  undoEvent,
  undoOffer,
} from '@reins/core';
import type { Link, Manifest, Policy, SurfaceInfo, TreeOp, UiNode } from '@reins/core';
import { verifyAuditChain } from '@reins/hub/broker';

function vector(name: string): any {
  return JSON.parse(readFileSync(new URL(`./vectors/${name}`, import.meta.url), 'utf8'));
}

const fromHex = (h: string) => new Uint8Array(Buffer.from(h, 'hex'));
const toHex = (b: Uint8Array) => Buffer.from(b).toString('hex');

/** Collect what arrives on a link. */
function sink(link: Link): Array<string | Uint8Array> {
  const got: Array<string | Uint8Array> = [];
  link.onmessage = (d) => got.push(d);
  return got;
}

describe('vectors: authentication proofs (SPEC 5)', () => {
  const v = vector('auth.json');

  it('VEC-AUTH peerProof reproduces every hello.auth.proof vector', async () => {
    for (const c of v.cases) {
      expect(await peerProof(c.key, { role: c.role, kid: c.kid, nonce: c.nonce, cnonce: c.cnonce }), c.name).toBe(c.peerProof);
      expect(await hmacSha256(c.key, c.peerInput), c.name).toBe(c.peerProof);
    }
  });

  it('VEC-AUTH hubProof reproduces every welcome.proof vector', async () => {
    for (const c of v.cases) {
      expect(await hubProof(c.key, { role: c.role, kid: c.kid, nonce: c.nonce, cnonce: c.cnonce }), c.name).toBe(c.hubProof);
    }
  });
});

describe('vectors: sealed sessions (SPEC 5)', () => {
  const v = vector('seal.json');
  const transcript = { nonce: v.nonce, cnonce: v.cnonce, challengeText: v.challengeText, helloText: v.helloText, welcomeText: v.welcomeText };

  it('VEC-SEAL a peer-side sealed link emits exactly the vector wire messages, counting from 0', async () => {
    const [mine, far] = linkPair();
    const got = sink(far);
    const sealed = sealLink(mine, await deriveSealKeys(v.key, transcript, 'peer'));
    for (const m of v.peerToHub) sealed.send(m.kind === 'text' ? m.text : fromHex(m.hex));
    await vi.waitFor(() => expect(got.length).toBe(v.peerToHub.length));
    v.peerToHub.forEach((m: any, i: number) => {
      if (m.kind === 'text') expect(got[i], `seq ${m.seq}`).toBe(m.wire);
      else expect(toHex(got[i] as Uint8Array), `seq ${m.seq}`).toBe(m.wireHex);
    });
  });

  it('VEC-SEAL a hub-side sealed link emits exactly the vector wire messages', async () => {
    const [mine, far] = linkPair();
    const got = sink(far);
    const sealed = sealLink(mine, await deriveSealKeys(v.key, transcript, 'hub'));
    for (const m of v.hubToPeer) sealed.send(m.text);
    await vi.waitFor(() => expect(got.length).toBe(v.hubToPeer.length));
    v.hubToPeer.forEach((m: any, i: number) => expect(got[i]).toBe(m.wire));
  });

  it('VEC-SEAL the hub side opens the vector messages and delivers the payloads in order', async () => {
    const [mine, far] = linkPair();
    const sealed = sealLink(mine, await deriveSealKeys(v.key, transcript, 'hub'));
    const got = sink(sealed);
    for (const m of v.peerToHub) far.send(m.kind === 'text' ? m.wire : fromHex(m.wireHex));
    await vi.waitFor(() => expect(got.length).toBe(v.peerToHub.length));
    v.peerToHub.forEach((m: any, i: number) => {
      if (m.kind === 'text') expect(got[i]).toBe(m.text);
      else expect(toHex(got[i] as Uint8Array)).toBe(m.hex);
    });
  });

  it('VEC-SEAL a message replayed, reordered or altered closes the link and is not delivered', async () => {
    const cases: Array<(w: any[]) => Array<string | Uint8Array>> = [
      (w) => [w[0].wire, w[0].wire], // replay of seq 0 as seq 1
      (w) => [w[1].wire], // seq 1 sent first
      (w) => [w[0].wire.replace('"ts":1', '"ts":2')], // altered text
      (w) => [`${w[0].mac.slice(0, 42)}A.${w[0].text}`.replace(/^(.{42})A/, (_m: string, p: string) => (w[0].mac[42] === 'A' ? `${p}B` : `${p}A`))], // altered MAC
    ];
    for (const make of cases) {
      const [mine, far] = linkPair();
      const sealed = sealLink(mine, await deriveSealKeys(v.key, transcript, 'hub'));
      let closed = false;
      sealed.onclose = () => (closed = true);
      const got = sink(sealed);
      const msgs = make(v.peerToHub);
      for (const m of msgs) far.send(m);
      await vi.waitFor(() => expect(closed).toBe(true));
      // Only messages before the bad one may arrive.
      expect(got.length).toBeLessThan(msgs.length);
    }
  });

  it('VEC-SEAL keys depend on every byte of hello and welcome', async () => {
    const [mine, far] = linkPair();
    const got = sink(far);
    const sealed = sealLink(mine, await deriveSealKeys(v.key, { ...transcript, welcomeText: `${v.welcomeText} ` }, 'peer'));
    sealed.send(v.peerToHub[0].text);
    await vi.waitFor(() => expect(got.length).toBe(1));
    expect(got[0]).not.toBe(v.peerToHub[0].wire);
  });

  it('VEC-SEAL keys depend on every byte of the challenge and on where each transcript text ends', async () => {
    const firstWire = async (t: typeof transcript) => {
      const [mine, far] = linkPair();
      const got = sink(far);
      sealLink(mine, await deriveSealKeys(v.key, t, 'peer')).send(v.peerToHub[0].text);
      await vi.waitFor(() => expect(got.length).toBe(1));
      return got[0];
    };
    expect(await firstWire(transcript)).toBe(v.peerToHub[0].wire);
    expect(await firstWire({ ...transcript, challengeText: v.challengeText.replace('"0.1"', '"0.2"') })).not.toBe(v.peerToHub[0].wire);
    // The same bytes split differently between hello and welcome: the length prefixes tell them apart.
    const moved = { ...transcript, helloText: `${v.helloText}${v.welcomeText.slice(0, 1)}`, welcomeText: v.welcomeText.slice(1) };
    expect(await firstWire(moved)).not.toBe(v.peerToHub[0].wire);
  });

  it('VEC-SEAL text that is not well-formed Unicode is never sealed or opened, and such a transcript fails with E_AUTH', async () => {
    const bad = v.illFormed as string;
    // Not well-formed: it does not survive a round trip through UTF-8.
    expect(Buffer.from(bad, 'utf8').toString('utf8')).not.toBe(bad);
    let code = 'none';
    try {
      await deriveSealKeys(v.key, { ...transcript, helloText: bad }, 'peer');
    } catch (e) {
      code = e instanceof ReinsError ? e.code : 'other';
    }
    expect(code).toBe('E_AUTH');
    // A sender refuses to seal it.
    const [mine, far] = linkPair();
    const got = sink(far);
    const sealed = sealLink(mine, await deriveSealKeys(v.key, transcript, 'peer'));
    expect(() => sealed.send(bad)).toThrow();
    sealed.send(v.peerToHub[0].text);
    await vi.waitFor(() => expect(got.length).toBe(1));
    expect(got[0]).toBe(v.peerToHub[0].wire);
    // A receiver does not open it, even under a MAC computed over its UTF-8 encoding.
    const [mine2, far2] = linkPair();
    const opened = sealLink(mine2, await deriveSealKeys(v.key, transcript, 'hub'));
    let closed = false;
    opened.onclose = () => (closed = true);
    const delivered = sink(opened);
    const forged = createHmac('sha256', Buffer.from(v.kPeerHex, 'hex'))
      .update(Buffer.concat([Buffer.alloc(8), Buffer.from([0x74]), Buffer.from(bad, 'utf8')]))
      .digest('base64url');
    far2.send(`${forged}.${bad}`);
    await vi.waitFor(() => expect(closed).toBe(true));
    expect(delivered).toHaveLength(0);
  });
});

describe('vectors: pointer frames (SPEC 11)', () => {
  const v = vector('pointer.json');

  it('VEC-PTR encodePointer produces the vector bytes', () => {
    for (const c of v.cases) expect(toHex(encodePointer(c.frame)), c.name).toBe(c.hex);
  });

  it('VEC-PTR decodePointer reads the vector bytes back', () => {
    for (const c of v.cases) {
      const bytes = fromHex(c.hex);
      expect(binaryKind(bytes)).toBe(1);
      expect(decodePointer(bytes), c.name).toEqual(c.frame);
    }
  });

  it('VEC-PTR encodePointer clamps x, y to 0..1 and dt to 0..65535', () => {
    for (const c of v.clamp) {
      const b = Buffer.from(encodePointer({ ch: 0, seq: 0, flags: 0, points: [c.point] }));
      expect({ xu: b.readUInt16LE(10), yu: b.readUInt16LE(12), dt: b.readUInt16LE(14) }, c.name).toEqual(c.expect);
    }
  });

  it('VEC-PTR a fraction is sent as round(f x 65535), halves up, and dt is rounded', () => {
    for (const c of v.rounding) {
      const b = Buffer.from(encodePointer({ ch: 0, seq: 0, flags: 0, points: [c.point] }));
      expect({ xu: b.readUInt16LE(10), yu: b.readUInt16LE(12), dt: b.readUInt16LE(14) }, c.name).toEqual(c.expect);
    }
  });

  it('VEC-PTR decodePointer refuses malformed frames with E_BAD_FRAME', () => {
    for (const c of v.invalid) {
      let code = 'none';
      try {
        decodePointer(fromHex(c.hex));
      } catch (e) {
        code = e instanceof ReinsError ? e.code : 'other';
      }
      expect(code, c.name).toBe('E_BAD_FRAME');
    }
  });
});

describe('vectors: JSON merge patch (SPEC 10, RFC 7396)', () => {
  const v = vector('merge-patch.json');

  it('VEC-MERGE mergeApply reproduces the RFC 7396 examples', () => {
    for (const c of v.apply) expect(mergeApply(c.target, c.patch), JSON.stringify(c)).toEqual(c.result);
  });

  it('VEC-MERGE mergeDiff yields a patch that turns from into to', () => {
    for (const c of v.diff) {
      const patch = mergeDiff(c.from, c.to);
      expect(patch, JSON.stringify(c)).not.toBeUndefined();
      expect(mergeApply(c.from, patch), JSON.stringify(c)).toEqual(c.to);
    }
  });

  it('VEC-MERGE mergeDiff of equal values is undefined', () => {
    for (const c of v.equal) expect(mergeDiff(c.from, c.to)).toBeUndefined();
  });
});

describe('vectors: UI-tree deltas (SPEC 10)', () => {
  const v = vector('ui-delta.json');

  it('VEC-DELTA applyOps follows the ordering rule', () => {
    for (const c of v.apply) expect(applyOps(c.nodes as UiNode[], c.ops as TreeOp[]), c.name).toEqual(c.expect);
  });

  it('VEC-DELTA applyOps(prev, diffNodes(prev, next)) equals next', () => {
    for (const c of v.diff) expect(applyOps(c.prev, diffNodes(c.prev, c.next)), c.name).toEqual(c.next);
  });

  it('VEC-DELTA diffNodes uses only set and del ops and nothing when the trees are equal', () => {
    for (const c of v.diff) for (const op of diffNodes(c.prev, c.next)) expect(['set', 'del']).toContain(op.op);
    for (const c of v.diff) expect(diffNodes(c.next, c.next)).toEqual([]);
  });

  it('VEC-DELTA renderTree prints the section 10 example exactly', () => {
    expect(renderTree(v.render.nodes)).toBe(v.render.text);
  });

  it('VEC-DELTA renderOps marks new nodes +, replaced nodes ~ and removed handles -', () => {
    const prev: UiNode[] = [
      { h: 'e1', role: 'button', name: 'A' },
      { h: 'e2', role: 'button', name: 'B' },
    ];
    const ops: TreeOp[] = [
      { op: 'del', h: 'e2' },
      { op: 'set', n: { h: 'e1', role: 'button', name: 'A2' } },
      { op: 'set', n: { h: 'e3', role: 'link', name: 'C' } },
    ];
    const lines = renderOps(ops, prev).split('\n');
    expect(lines.find((l) => l.startsWith('-'))).toMatch(/^- ?e2$/);
    expect(lines.find((l) => l.includes('e1'))).toMatch(/^~ /);
    expect(lines.find((l) => l.includes('e3'))).toMatch(/^\+ /);
  });

  it('VEC-DELTA node lines and delta lines have the exact section 10 text form', () => {
    for (const c of v.render.lines) expect(renderTree([c.node]), c.name).toBe(c.text);
    for (const c of v.renderDelta) expect(renderOps(c.ops, c.prev), c.name).toBe(c.text);
  });

  it('VEC-DELTA diffNodes emits every del before the first set', () => {
    for (const c of v.diff) {
      const ops = diffNodes(c.prev, c.next);
      const firstSet = ops.findIndex((o) => o.op === 'set');
      if (firstSet >= 0) expect(ops.slice(firstSet).some((o) => o.op === 'del'), c.name).toBe(false);
    }
  });
});

describe('vectors: methods and scopes (SPEC 8, 9)', () => {
  const v = vector('methods.json');

  it('VEC-SCOPE scopes are in canonical order', () => {
    expect([...SCOPES]).toEqual(v.scopes);
  });

  it('VEC-SCOPE every method maps to the scope in the section 9 table', () => {
    for (const c of v.methods) {
      expect(methodScope(c.m) ?? null, c.m).toBe(c.scope);
      if (c.scope !== null) expect(METHOD_SCOPE[c.m], c.m).toBe(c.scope);
    }
    expect(methodScope('nope')).toBeUndefined();
    expect(methodScope('constructor')).toBeUndefined();
  });

  it('VEC-SCOPE the hub answers hub.info, surfaces.list, attach, detach and the stream methods itself', () => {
    expect([...HUB_METHODS].sort()).toEqual(v.methods.filter((c: any) => c.hub).map((c: any) => c.m).sort());
  });

  it('VEC-SCOPE the read-only methods, and the chat methods served while paused, are those of section 9', () => {
    expect([...READ_ONLY_METHODS].sort()).toEqual([...v.readOnly.methods].sort());
    expect([...CHAT_SPEAK_METHODS].sort()).toEqual([...v.chatSpeak.methods].sort());
    // Every one of them is a method with a scope, and none is in both lists.
    for (const m of [...READ_ONLY_METHODS, ...CHAT_SPEAK_METHODS]) expect(methodScope(m), m).toBeDefined();
    expect(READ_ONLY_METHODS.filter((m) => CHAT_SPEAK_METHODS.includes(m))).toEqual([]);
  });

  it('VEC-SCOPE capScopes intersects in canonical order', () => {
    for (const c of v.capScopes) expect(capScopes(c.requested, ...c.caps)).toEqual(c.expect);
  });
});

describe('vectors: policy profiles (SPEC 12)', () => {
  const v = vector('policy.json');

  it('VEC-POLICY each profile matches the section 12 table', () => {
    for (const [name, want] of Object.entries<any>(v.profiles)) {
      const p: Policy = resolvePolicy(name as Policy['profile']);
      expect(p.profile).toBe(name);
      expect(p.attach, `${name} attach`).toBe(want.attach);
      expect(p.risk, `${name} risk`).toEqual(want.risk);
      expect(p.scopes, `${name} scopes`).toEqual(want.scopes);
      expect(p.exposure, `${name} exposure`).toBe(want.exposure);
      expect(p.coordinates, `${name} coordinates`).toBe(want.coordinates);
      expect(p.framed, `${name} framed`).toBe(want.framed);
      const sameOrigin = navAllowed(p, '/menu', 'http://localhost:5173/');
      expect(sameOrigin, `${name} navigation`).toBe(want.navigation === 'same origin');
      expect(navAllowed(p, 'http://evil.test/', 'http://localhost:5173/'), `${name} cross origin`).toBe(false);
      expect({ pause: p.human.pause, stop: p.human.stop }, `${name} controls`).toEqual(want.controls);
      expect(p.chatRelay, `${name} chatRelay`).toBe(want.chatRelay);
      expect(p.tripwire, `${name} tripwire`).toBe(want.tripwire);
    }
  });

  it('VEC-POLICY decideAction uses the risk tier of each profile', () => {
    for (const [name, want] of Object.entries<any>(v.profiles)) {
      for (const risk of ['safe', 'sensitive', 'dangerous'] as const) {
        expect(decideAction(resolvePolicy(name as Policy['profile']), { name: 'some.action', risk }), `${name} ${risk}`).toBe(want.risk[risk]);
      }
    }
  });

  it('VEC-POLICY overrides: exact name, then longest prefix, then risk', () => {
    for (const c of v.overrides) expect(decideAction(resolvePolicy({ profile: c.profile, actions: c.actions }), c.action), c.name).toBe(c.expect);
  });

  it('VEC-POLICY stricter orders allow < confirm < deny', () => {
    for (const [a, b, want] of v.stricter) expect(stricter(a, b)).toBe(want);
  });

  it('VEC-POLICY each profile has the remembered approvals, timeouts, rates and pointer rate of the section 12 table', () => {
    for (const [name, want] of Object.entries<any>(v.defaults)) {
      const p: Policy = resolvePolicy(name as Policy['profile']);
      expect(
        { remember: p.consent.remember, consentTimeoutMs: p.consent.timeoutMs, yieldMs: p.human.yieldMs, ttlMs: p.ttlMs, idleMs: p.idleMs, rates: p.rates, pointerRate: p.pointerRate },
        name,
      ).toEqual(want);
    }
  });
});

describe('vectors: levels and rules (SPEC 12)', () => {
  const v = vector('levels.json');

  it('VEC-POLICY each profile offers the levels and the panel of the section 12 table', () => {
    for (const [name, want] of Object.entries<any>(vector('policy.json').profiles)) {
      const p: Policy = resolvePolicy(name as Policy['profile']);
      expect(p.human.levels, `${name} levels`).toEqual(want.levels);
      expect(p.human.panel, `${name} panel`).toBe(want.panel);
    }
  });

  it('VEC-LEVELS the levels are strict, ask, auto and bypass, least permissive first, and a grant starts at ask', () => {
    expect([...LEVELS]).toEqual(v.levels);
    expect(DEFAULT_LEVEL).toBe(v.defaultLevel);
  });

  it('VEC-LEVELS decideAct reproduces every row of the decision table', () => {
    expect(v.rows.length).toBe(3 * 3 * 4 * 4 * 4);
    const none = (x: string) => (x === '-' ? undefined : x);
    for (const row of v.rows as string[]) {
      const [decision, risk, level, rule, offered, outcome, by, remember] = row.split(' ');
      const q: any = { base: decision, risk, level, offered: offered!.split('+') };
      if (none(rule!) !== undefined) q.rule = rule;
      const got = decideAct(q);
      const want: any = { outcome };
      if (none(by!) !== undefined) want.by = by;
      if (none(remember!) !== undefined) want.remember = remember === 'yes';
      expect(got, row).toEqual(want);
    }
  });

  it('VEC-LEVELS c:1 makes the policy decision confirm at least, and deny stays deny', () => {
    for (const c of v.c1) {
      for (const level of v.levels) {
        const offered = [...v.levels];
        const withC = decideAct({ base: c.decision, risk: 'sensitive', c: c.c, level, offered });
        const plain = decideAct({ base: c.counts, risk: 'sensitive', level, offered });
        expect(withC, `${c.decision} c=${c.c} ${level}`).toEqual(plain);
      }
    }
  });

  it('VEC-LEVELS the levels on offer are strict and ask, and auto and bypass where both lists name them', () => {
    for (const c of v.offered.cases) expect(capLevels(c.surface, c.hub ?? []), JSON.stringify(c)).toEqual(c.expect);
  });

  it('VEC-LEVELS the hub\'s decision for an action is read from `decisions`; anything missing or malformed is confirm', () => {
    for (const c of v.hub.cases) expect(hubDecision(c.decisions, c.action), JSON.stringify(c)).toBe(c.expect);
    expect(hubDecision(undefined, v.hub.missing.action)).toBe(v.hub.missing.expect);
    // The surface cap on grants (section 8) is the one the spec names.
    expect(MAX_SURFACE_SESSIONS).toBe(vector('limits.json').panel.maxSessions);
  });

  it('VEC-LEVELS the rule allow may waive a policy prompt only where a level on offer would', () => {
    for (const c of v.allowRule.cases) expect(allowRulePermitted(c.risk, c.offered), JSON.stringify(c)).toBe(c.expect);
  });
});

describe('vectors: error codes and limits', () => {
  it('VEC-ERR every error code the spec names exists', () => {
    const v = vector('errors.json');
    for (const c of v.codes) expect(ERROR_CODES as readonly string[], c.code).toContain(c.code);
    expect(decodeFrame('{"t":"bye","code":"OK"}')).toEqual({ t: 'bye', code: 'OK' });
  });

  it('VEC-ERR the error codes are exactly those of the section 6 table', () => {
    const v = vector('errors.json');
    expect([...ERROR_CODES].sort()).toEqual(v.codes.map((c: any) => c.code).sort());
  });

  it('VEC-LIMITS heartbeatMs, reqTimeoutMs, consentTimeoutMs and the initial pointer credit have the stated defaults', () => {
    const v = vector('limits.json');
    expect(DEFAULT_LIMITS).toEqual(v.defaultLimits);
    expect(PTR_INITIAL_CREDIT).toBe(v.pointerInitialCredit);
    expect(PTR_MAX_POINTS).toBe(v.pointerMaxPoints);
  });

  it('VEC-LIMITS the default limits and fixed sizes match the spec', () => {
    const v = vector('limits.json');
    expect(DEFAULT_LIMITS.maxText).toBe(v.defaultLimits.maxText);
    expect(DEFAULT_LIMITS.maxBinary).toBe(v.defaultLimits.maxBinary);
    expect(DEFAULT_PORT).toBe(v.defaultPort);
    expect(WS_SUBPROTOCOL).toBe(v.subprotocol);
    expect([...SUPPORTED_VERSIONS]).toEqual(v.versions);
    expect(MAX_MANIFEST_BYTES).toBe(v.manifest.maxBytes);
    expect(MAX_ACTIONS).toBe(v.manifest.maxActions);
    expect(MAX_VIEWS).toBe(v.manifest.maxViews);
    expect({ rate: MANIFEST_UPDATE_RATE, burst: MANIFEST_UPDATE_BURST, newNamesPerMin: MANIFEST_NEW_NAMES_PER_MIN, maxNames: MANIFEST_SEEN_MAX }).toEqual(v.manifestUpdate);
    expect(MAX_RESULT_BYTES).toBe(v.maxResultBytes);
    expect(MAX_NAME_CHARS).toBe(v.maxNameChars);
    expect(MAX_VALUE_CHARS).toBe(v.maxValueChars);
    expect(SEAL_MAC_TEXT_LENGTH).toBe(v.sealMacTextChars);
    expect(SEAL_MAC_BYTES).toBe(v.sealMacBytes);
    expect(SEAL_KIND).toEqual(v.sealKind);
  });

  it('VEC-LIMITS a preview is taken at its limits and refused beyond them', () => {
    const l = vector('limits.json').preview;
    expect([PREVIEW_MAX_CHANGES, PREVIEW_MAX_SUMMARY, PREVIEW_MAX_LABEL, PREVIEW_MAX_VALUE]).toEqual([l.maxChanges, l.maxSummary, l.maxLabel, l.maxValue]);
    // Code points, not UTF-16 units.
    const at = (n: number) => '😀'.repeat(n);
    const change = { label: at(l.maxLabel), from: at(l.maxValue), to: at(l.maxValue) };
    const full = { summary: at(l.maxSummary), changes: Array.from({ length: l.maxChanges }, () => change) };
    expect(checkPreview(full)).toEqual(full);
    for (const bad of [
      { summary: at(l.maxSummary + 1) },
      { changes: [{ label: at(l.maxLabel + 1) }] },
      { changes: [{ label: 'x', from: at(l.maxValue + 1) }] },
      { changes: [{ label: 'x', to: at(l.maxValue + 1) }] },
      { changes: Array.from({ length: l.maxChanges + 1 }, () => ({ label: 'x' })) },
      {},
      { changes: [] },
      { summary: ' ' },
      { changes: [{ to: 'x' }] },
      'text',
      null,
    ])
      expect(checkPreview(bad), JSON.stringify(bad)?.slice(0, 60)).toBeUndefined();
  });

  it('VEC-LIMITS playbackRate follows the catch-up curve', () => {
    const v = vector('limits.json');
    for (const c of v.playback) expect(playbackRate(c.queuedMs)).toBeCloseTo(c.rate, 9);
    // In proportion to the lag: monotonic between the ends.
    expect(playbackRate(200)).toBeLessThan(playbackRate(400));
  });

  it('VEC-LIMITS credit is returned in batches of at least a quarter of the window', () => {
    const g = new CreditGranter(512);
    expect(g.consumed(100)).toBe(0);
    expect(g.consumed(27)).toBe(0);
    expect(g.consumed(1)).toBe(128);
    expect(g.consumed(127)).toBe(0);
  });
});

describe('vectors: chat (SPEC 9, 12, 13)', () => {
  const v = vector('chat.json');
  const built = (c: any): string => (c.text !== undefined ? c.text : `${c.before ?? ''}${String(c.unit).repeat(c.times)}${c.after ?? ''}`);

  it('VEC-CHAT the limits and the states are those the spec states', () => {
    expect({
      maxTextChars: CHAT_MAX_TEXT,
      maxNoteChars: CHAT_MAX_NOTE,
      transcriptMessages: CHAT_TRANSCRIPT_MAX,
      readDefault: CHAT_READ_DEFAULT,
      readMax: CHAT_READ_MAX,
      readBytes: CHAT_READ_BYTES,
      statusTtlMs: CHAT_STATUS_TTL_MS,
    }).toEqual(v.limits);
    expect([...CHAT_STATES]).toEqual(v.states);
    const l = vector('limits.json').chat;
    expect([l.maxTextChars, l.maxNoteChars, l.transcriptMessages, l.readDefault, l.readMax, l.readBytes, l.statusTtlMs]).toEqual([
      CHAT_MAX_TEXT,
      CHAT_MAX_NOTE,
      CHAT_TRANSCRIPT_MAX,
      CHAT_READ_DEFAULT,
      CHAT_READ_MAX,
      CHAT_READ_BYTES,
      CHAT_STATUS_TTL_MS,
    ]);
  });

  it('VEC-CHAT a chat text is trimmed, 1 to 4000 characters and well-formed, or it is refused', () => {
    expect(v.text.cases.length).toBeGreaterThan(8);
    for (const c of v.text.cases) {
      const kept = chatText(built(c));
      if (!c.ok) expect(kept, c.name).toBeUndefined();
      else {
        expect(kept?.length, c.name).toBe(c.length);
        if (c.kept !== undefined) expect(kept, c.name).toBe(c.kept);
      }
    }
    for (const bad of [undefined, null, 7, {}, ['x']]) expect(chatText(bad)).toBeUndefined();
  });

  it('VEC-CHAT a status note is one line of at most 80 characters, or it is refused', () => {
    for (const c of v.statusNote.cases) {
      const kept = chatNote(c.unit !== undefined ? built(c) : c.note);
      expect(kept, c.name).toBe(c.ok ? c.kept : undefined);
    }
  });

  it('VEC-CHAT a message off the wire is rebuilt from its checked fields, or dropped', () => {
    for (const c of v.message.valid) {
      const m = chatMessage(c.message);
      expect(m, c.name).toEqual(c.expect ?? c.message);
      for (const k of Object.keys(m!)) expect(v.message.fields, c.name).toContain(k);
    }
    for (const c of v.message.invalid) expect(chatMessage(c.message), c.name).toBeUndefined();
  });

  it('VEC-CHAT chatAudience reproduces every row of who hears a message', () => {
    expect(v.audience.rows.length).toBe(78);
    for (const row of v.audience.rows as string[]) {
      const [members, relay, from, to, outcome, result] = row.split(' ');
      const list = (x: string) => (x === '-' ? [] : x.split('+'));
      const got = chatAudience({ relay: list(relay!), from: from === 'person' ? 'person' : { agent: from! }, members: list(members!), ...(to !== '-' && { to: to! }) });
      const want = outcome === 'post' ? { outcome, hear: list(result!) } : outcome === 'refuse' ? { outcome, code: result } : { outcome };
      expect(got, row).toEqual(want);
    }
  });

  it('VEC-CHAT chatRelay has three values, the stricter of two applies, and the two old values read as on and off', () => {
    expect([...CHAT_RELAY]).toEqual(v.relay.values);
    expect(CHAT_TO_PERSON).toBe(v.relay.toPerson);
    expect(v.relay.stricter.length).toBe(9);
    for (const row of v.relay.stricter as string[]) {
      const [a, b, want] = row.split(' ') as ['off' | 'person' | 'on', 'off' | 'person' | 'on', string];
      expect(stricterRelay(a, b), row).toBe(want);
    }
    expect(resolvePolicy({ chatRelay: true }).chatRelay).toBe(v.relay.legacy.true);
    expect(resolvePolicy({ chatRelay: false }).chatRelay).toBe(v.relay.legacy.false);
    for (const x of v.relay.values) expect(resolvePolicy({ chatRelay: x }).chatRelay).toBe(x);
    for (const bad of ['yes', 'ON', 1, null, {}]) expect(() => resolvePolicy({ chatRelay: bad as never }), String(bad)).toThrow();
  });

  it('VEC-CHAT the audit digest of a chat text covers the canonical JSON of {text}, with to when it has one, and nothing else an agent sent', async () => {
    for (const c of v.auditDigest.cases) {
      const { canonical, args, chars, sent, ...said } = c;
      expect(canonicalJson(said)).toBe(canonical);
      expect(await sha256(canonical)).toBe(args);
      expect(said.text.length).toBe(chars);
      if (sent !== undefined) expect(chatText(sent.text)).toBe(said.text);
    }
  });

  it('VEC-CHAT chat text handed to a model is cut into "| " lines at every line break and separator, with no control character left raw', () => {
    expect(v.lines.cases.length).toBeGreaterThan(6);
    for (const c of v.lines.cases) {
      const lines = chatDataLines(c.text);
      expect(lines, JSON.stringify(c.text)).toEqual(c.lines);
      for (const l of lines) {
        expect(l.startsWith('| ')).toBe(true);
        expect(/[\x00-\x08\x0a-\x1f\x7f-\x9f\u2028\u2029]/.test(l), JSON.stringify(l)).toBe(false);
      }
    }
    for (const c of v.lines.id) expect(chatIdShown(c.id), c.id).toBe(c.shown);
  });
});

describe('vectors: manifest digest and prompt card (SPEC 7)', () => {
  const v = vector('manifest.json');

  it('VEC-CARD canonicalJson sorts keys and drops whitespace', () => {
    expect(canonicalJson(v.manifest)).toBe(v.canonical);
  });

  it('VEC-CARD canonicalJson sorts keys by UTF-16 code units and writes strings and numbers as ECMAScript does', () => {
    for (const c of v.canonicalCases) expect(canonicalJson(c.value)).toBe(c.canonical);
    let deep: unknown = 1;
    for (let i = 0; i < 102; i++) deep = [deep];
    expect(() => canonicalJson(deep)).toThrow();
  });

  it('VEC-CARD manifestDigest is the base64url SHA-256 of the canonical JSON', async () => {
    expect(await manifestDigest(validateManifest(v.manifest))).toBe(v.digest);
  });

  it('VEC-CARD renderCard reproduces the section 7 prompt card', () => {
    const m: Manifest = validateManifest(v.manifest);
    const text = renderCard(m, { surface: v.card.surface as SurfaceInfo, scopes: v.card.scopes, policy: resolvePolicy(v.card.profile) });
    expect(text).toBe(v.card.text);
    // Without an explicit policy, the card shows the manifest profile's decisions.
    expect(renderCard(m, { surface: v.card.surface as SurfaceInfo, scopes: v.card.scopes })).toBe(v.card.text);
  });

  it('VEC-CARD renderCard marks an action that has a preview, and says what the mark means only where there is one', () => {
    expect(renderCard(validateManifest(v.previewCard.manifest))).toBe(v.previewCard.text);
    // Any other value than true reads as absent.
    const m = structuredClone(v.previewCard.manifest);
    for (const a of m.actions) a.preview = 'yes';
    expect(renderCard(validateManifest(m))).not.toContain('[preview]');
  });

  it('VEC-CARD renderCard marks an action the person can undo, after its other marks', () => {
    expect(renderCard(validateManifest(v.undoCard.manifest))).toBe(v.undoCard.text);
    // Any other value than true reads as absent.
    const m = structuredClone(v.undoCard.manifest);
    for (const a of m.actions) a.undo = 1;
    expect(renderCard(validateManifest(m))).not.toContain('[undo]');
  });

  it('VEC-CARD renderCard marks an action whose result others wrote, after its other marks', () => {
    expect(renderCard(validateManifest(v.untrustedCard.manifest))).toBe(v.untrustedCard.text);
    // Any other value than true reads as absent.
    const m = structuredClone(v.untrustedCard.manifest);
    for (const a of m.actions) a.untrusted = 'yes';
    expect(renderCard(validateManifest(m))).not.toContain('[untrusted]');
  });

  it('VEC-CARD validateManifest enforces 64 KiB, 256 actions and 64 views', () => {
    const base = v.manifest;
    const codeOf = (m: unknown) => {
      try {
        validateManifest(m);
        return 'ok';
      } catch (e) {
        return e instanceof ReinsError ? e.code : 'other';
      }
    };
    const action = (i: number) => ({ name: `a.n${i}`, description: 'x', risk: 'safe' });
    expect(codeOf({ ...base, actions: Array.from({ length: 256 }, (_, i) => action(i)) })).toBe('ok');
    expect(['E_BAD_ARGS', 'E_TOO_LARGE']).toContain(codeOf({ ...base, actions: Array.from({ length: 257 }, (_, i) => action(i)) }));
    const view = (i: number) => ({ name: `v${i}`, description: 'x' });
    expect(codeOf({ ...base, views: Array.from({ length: 64 }, (_, i) => view(i)) })).toBe('ok');
    expect(['E_BAD_ARGS', 'E_TOO_LARGE']).toContain(codeOf({ ...base, views: Array.from({ length: 65 }, (_, i) => view(i)) }));
    expect(['E_BAD_ARGS', 'E_TOO_LARGE']).toContain(codeOf({ ...base, app: { ...base.app, description: 'x'.repeat(65 * 1024) } }));
    expect(codeOf({ ...base, actions: [{ name: 'Bad Name', description: 'x', risk: 'safe' }] })).toBe('E_BAD_ARGS');
  });
});

describe('vectors: audit chain (SPEC 13)', () => {
  const v = vector('audit.json');

  it('VEC-AUDIT verifyAuditChain accepts the unkeyed and the keyed vector chains', async () => {
    expect(await verifyAuditChain(v.unkeyed)).toEqual({ ok: true });
    expect((await verifyAuditChain(v.keyed, { key: v.key })).ok).toBe(true);
  });

  it('VEC-AUDIT an edited record, a wrong key or a truncated log fails verification', async () => {
    const edited = v.unkeyed.map((r: any) => ({ ...r }));
    edited[1].outcome = 'denied';
    const r = await verifyAuditChain(edited);
    expect(r.ok).toBe(false);
    expect(r.badSeq).toBe(2);
    expect((await verifyAuditChain(v.keyed, { key: `${v.key}x` })).ok).toBe(false);
    const last = v.unkeyed[v.unkeyed.length - 1];
    expect((await verifyAuditChain(v.unkeyed.slice(0, 2), { head: { seq: last.seq, hash: last.hash } })).ok).toBe(false);
  });
});

describe('vectors: consent in 0.2 (SPEC 12)', () => {
  const v = vector('consent.json');

  it('VEC-CONSENT each profile has the waiting time, the time limit of a rule, the rate cap and the (empty) offers of the section 12 table', () => {
    for (const [name, want] of Object.entries<any>(v.defaults)) {
      const p: Policy = resolvePolicy(name as Policy['profile']);
      expect({ waitMs: p.consent.waitMs, allowMs: p.human.allowMs, burst: p.human.burst, offer: p.human.offer, undoMs: p.human.undoMs, untrusted: p.consent.untrusted }, name).toEqual(want);
    }
    expect(MAX_OFFERS).toBe(v.maxOffers);
  });

  it('VEC-CONSENT the time to undo has its upper limit, and an undo and its event are taken only in their shape', () => {
    const u = v.undo;
    expect(UNDO_MAX_MS).toBe(u.maxMs);
    expect(resolvePolicy({ human: { undoMs: u.maxMs } }).human.undoMs).toBe(u.maxMs);
    expect(() => resolvePolicy({ human: { undoMs: u.maxMs + 1 } })).toThrow(/undoMs/);
    expect(undoOffer({ id: 'u1', ms: u.maxMs, more: 1 })).toEqual({ id: 'u1', ms: u.maxMs });
    for (const bad of [null, {}, { id: 'u1' }, { id: '', ms: 1 }, { id: 'a b', ms: 1 }, { id: 'x'.repeat(33), ms: 1 }, { id: 'u1', ms: -1 }, { id: 'u1', ms: 1.5 }, { id: 'u1', ms: u.maxMs + 1 }]) expect(undoOffer(bad), JSON.stringify(bad)).toBeUndefined();
    expect(undoEvent({ kind: 'undo', a: 'x.y', id: 'u1', more: 1 })).toEqual({ kind: 'undo', a: 'x.y', id: 'u1' });
    for (const bad of [null, { kind: 'undo', id: 'u1' }, { kind: 'undo', a: '', id: 'u1' }, { kind: 'undo', a: 'x', id: 'u 1' }, { kind: 'answer', a: 'x', id: 'u1' }]) expect(undoEvent(bad), JSON.stringify(bad)).toBeUndefined();
  });

  it('VEC-CONSENT burstStep reproduces every row of the rate cap', () => {
    for (const c of v.burst) expect(burstStep(c.runs, c.now, c.cap), c.name).toEqual(c.expect);
  });

  it('VEC-CONSENT offeredActions offers what the rule allow could be set for, and nothing the person tightened before', () => {
    for (const c of v.offers) {
      const kept = { level: c.kept.level, rules: new Set<string>(c.kept.rules ?? []) };
      expect(offeredActions({ offer: c.offer, actions: c.actions, offered: c.levels, kept }), c.name).toEqual(c.expect);
    }
  });

  it('VEC-CONSENT two act requests are the same request when the action is the same and the arguments are equal as canonical JSON', () => {
    const key = (x: { a: string; args?: unknown }) => canonicalJson({ a: x.a, args: x.args === undefined ? {} : x.args });
    for (const c of v.sameRequest) expect(key(c.x) === key(c.y), c.name).toBe(c.same);
  });

  it('VEC-CONSENT a ticket is 1 to 32 characters of the base64url alphabet, and the answers are allow, deny and expired', () => {
    const re = new RegExp(v.ticket.pattern);
    for (const t of v.ticket.valid) expect(re.test(t), JSON.stringify(t)).toBe(true);
    for (const t of v.ticket.invalid) expect(re.test(t), JSON.stringify(t)).toBe(false);
    // 16 bytes from the platform's CSPRNG, as the reference driver makes one: 128 bits, 22 characters.
    const made = randomToken(16);
    expect(re.test(made)).toBe(true);
    expect(made).toHaveLength(22);
    expect(16 * 8).toBeGreaterThanOrEqual(v.ticket.minRandomBits);
    expect(v.answers).toEqual(['allow', 'deny', 'expired']);
    expect(v.list).toEqual({ perAgent: 3, total: 12 });
  });
});
