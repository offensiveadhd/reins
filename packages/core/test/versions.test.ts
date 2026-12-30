// Protocol versions (SPEC 16): which version a link speaks, and what 0.1 has. The tables in
// versions.ts are checked against the tables of the protocol as it is now, so that a scope,
// method or topic added later is, without anyone remembering, something 0.1 does not have.
import { describe, expect, it } from 'vitest';
import { ERROR_CODES, HUB_METHODS, METHOD_SCOPE, PROTOCOL_VERSION, ReinsError, SCOPES, SUPPORTED_VERSIONS, TOPICS, clientHandshake, encodeFrame, linkPair, decodeFrame } from '../src/index.js';
import { V01, errorIn, eventIn, fieldsIn, methodIn, pickVersion, scopesIn, speaks01, versionAtLeast } from '../src/versions.js';
import type { HelloFrame } from '../src/index.js';
import { DEFAULT_LIMITS } from '../src/index.js';

describe('the versions this implementation speaks', () => {
  it('are 0.2 and 0.1, the newer one first, and the first is the one it prefers', () => {
    expect(SUPPORTED_VERSIONS).toEqual(['0.2', '0.1']);
    expect(PROTOCOL_VERSION).toBe('0.2');
    expect(SUPPORTED_VERSIONS[0]).toBe(PROTOCOL_VERSION);
  });
});

describe('pickVersion', () => {
  it('takes the first version in the hub\'s list that the peer speaks: the hub\'s order decides, not the peer\'s', () => {
    expect(pickVersion(['0.2', '0.1'])).toBe('0.2');
    expect(pickVersion(['0.1', '0.2'])).toBe('0.1');
    expect(pickVersion(['0.1'])).toBe('0.1');
    expect(pickVersion(['0.3', '0.2', '0.1'])).toBe('0.2');
    expect(pickVersion(['9.9', '0.1'])).toBe('0.1');
    // A peer that speaks 0.1 alone picks 0.1 from the list of a hub that speaks both.
    expect(pickVersion(['0.2', '0.1'], ['0.1'])).toBe('0.1');
    expect(pickVersion(['0.2', '0.1'], ['0.1', '0.2'])).toBe('0.2');
  });

  it('is undefined when the two have no version in common, and for a list that is no list of versions', () => {
    expect(pickVersion(['0.3'])).toBeUndefined();
    expect(pickVersion(['0.2'], ['0.1'])).toBeUndefined();
    expect(pickVersion([])).toBeUndefined();
    for (const bad of [undefined, null, '0.2', 0.2, { 0: '0.2' }, [0.2], [['0.2']], [null]]) expect(pickVersion(bad), JSON.stringify(bad)).toBeUndefined();
    // Something in the list that is no text is passed over, not taken.
    expect(pickVersion([0.2, '0.1'])).toBe('0.1');
  });
});

describe('versionAtLeast and speaks01', () => {
  it('compares major and minor as numbers', () => {
    expect(versionAtLeast('0.2', '0.2')).toBe(true);
    expect(versionAtLeast('0.3', '0.2')).toBe(true);
    expect(versionAtLeast('0.10', '0.2')).toBe(true);
    expect(versionAtLeast('1.0', '0.2')).toBe(true);
    expect(versionAtLeast('0.1', '0.2')).toBe(false);
    expect(versionAtLeast('0.0', '0.2')).toBe(false);
  });

  it('is false for anything that is no version, so that a link whose version is unknown is treated as the oldest', () => {
    for (const bad of [undefined, null, '', '0', '0.2.0', 'v0.2', '0.2 ', ' 0.2', '0.x', '-1.2', '0.2\n', 0.2, ['0.2'], '99999.1']) {
      expect(versionAtLeast(bad, '0.2'), JSON.stringify(bad)).toBe(false);
      expect(speaks01(bad), JSON.stringify(bad)).toBe(true);
    }
    expect(versionAtLeast('0.2', 'x')).toBe(false);
    expect(speaks01('0.1')).toBe(true);
    expect(speaks01('0.2')).toBe(false);
    expect(speaks01('0.3')).toBe(false);
  });
});

describe('what 0.1 has', () => {
  it('is a part of what the protocol has now: every scope, method and topic of 0.1 still exists', () => {
    for (const s of V01.scopes) expect(SCOPES as readonly string[], s).toContain(s);
    const methods = new Set<string>([...HUB_METHODS, ...Object.keys(METHOD_SCOPE)]);
    for (const m of V01.methods) expect(methods.has(m), m).toBe(true);
    for (const t of Object.keys(V01.events)) expect(TOPICS as readonly string[], t).toContain(t);
    // No scope of 0.1 is reached through a method 0.1 does not have, and the other way round.
    for (const m of V01.methods) if (m in METHOD_SCOPE) expect(V01.scopes, m).toContain(METHOD_SCOPE[m]);
  });

  it('is exactly what 0.2 has without chat and without act.preview: a scope, four methods and a topic are what 0.2 added there', () => {
    expect((SCOPES as readonly string[]).filter((s) => !V01.scopes.includes(s))).toEqual(['chat']);
    const methods = [...HUB_METHODS, ...Object.keys(METHOD_SCOPE)];
    expect([...new Set(methods)].filter((m) => !V01.methods.includes(m)).sort()).toEqual(['act.preview', 'chat.read', 'chat.say', 'chat.status']);
    expect((TOPICS as readonly string[]).filter((t) => !(t in V01.events))).toEqual(['chat']);
  });

  it('cannot be changed by the code that reads it', () => {
    expect(Object.isFrozen(V01)).toBe(true);
    for (const v of Object.values(V01)) expect(Object.isFrozen(v)).toBe(true);
    expect(Object.isFrozen(V01.events.user)).toBe(true);
  });
});

describe('scopesIn, methodIn, eventIn, fieldsIn', () => {
  const all = [...SCOPES];

  it('scopesIn: a link on 0.1 has no chat scope; one on 0.2 has every scope; the order is kept and the list is a copy', () => {
    expect(scopesIn('0.1', all)).toEqual(['observe', 'act', 'ui', 'cursor', 'show', 'nav']);
    expect(scopesIn('0.1', ['chat', 'nav', 'observe'])).toEqual(['nav', 'observe']);
    expect(scopesIn('0.1', ['chat'])).toEqual([]);
    expect(scopesIn(undefined, ['chat', 'act'])).toEqual(['act']);
    const got = scopesIn('0.2', all);
    expect(got).toEqual(all);
    expect(got).not.toBe(all);
  });

  it('methodIn: on 0.1 only the methods 0.1 has, and no name from an object\'s prototype', () => {
    for (const m of V01.methods) expect(methodIn('0.1', m), m).toBe(true);
    for (const m of ['chat.say', 'chat.read', 'chat.status', 'toString', 'constructor', '__proto__', '']) expect(methodIn('0.1', m), m).toBe(false);
    for (const m of ['chat.say', 'observe', 'anything']) expect(methodIn('0.2', m), m).toBe(true);
  });

  it('eventIn: on 0.1 only the topics of 0.1, and on user, grant and surface only the kinds 0.1 has', () => {
    const yes: Array<[string, unknown]> = [
      ['ui', { rev: 3 }],
      ['state', { name: 'cart', patch: {} }],
      ['nav', { url: 'http://x/' }],
      ['user', { kind: 'override' }],
      ['user', { kind: 'pause' }],
      ['user', { kind: 'resume' }],
      ['grant', { kind: 'revoked' }],
      ['grant', { kind: 'expired' }],
      ['surface', { kind: 'added', surface: {} }],
      ['surface', { kind: 'gone', s: 's1' }],
      ['surface', { kind: 'changed', surface: {} }],
    ];
    const no: Array<[string, unknown]> = [
      ['grant', { kind: 'scopes', scopes: ['observe'] }],
      ['user', { kind: 'level', level: 'strict' }],
      ['user', { kind: 'rule', a: 'cart.add', d: 'deny' }],
      ['user', { kind: 'relay', on: true }],
      // What a later stage adds is left out the same way, with no change to the table.
      ['user', { kind: 'answer', tk: 't', answer: 'allow' }],
      ['chat', { id: 1, text: 'hi' }],
      ['grant', {}],
      ['grant', undefined],
      ['grant', 'revoked'],
      ['grant', ['revoked']],
      ['user', { kind: 7 }],
      ['user', { kind: ['pause'] }],
      ['user', { kind: 'toString' }],
      ['toString', {}],
      ['__proto__', {}],
      ['constructor', { kind: 'pause' }],
      ['', {}],
    ];
    for (const [t, d] of yes) expect(eventIn('0.1', t, d), `${t} ${JSON.stringify(d)}`).toBe(true);
    for (const [t, d] of no) expect(eventIn('0.1', t, d), `${t} ${JSON.stringify(d)}`).toBe(false);
    // A link on 0.2 has all of them: what such an event means is checked where it is read.
    for (const [t, d] of [...yes, ...no]) expect(eventIn('0.2', t, d), `${t} ${JSON.stringify(d)}`).toBe(true);
  });

  it('errorIn: on 0.1 a request that waits is E_CONSENT without its data, a code 0.1 has goes as it is, and any other is E_INTERNAL', () => {
    const waits = new ReinsError('E_WAITING', 'waits for the person', { tk: 't1', ms: 5 });
    const no = new ReinsError('E_CONSENT', 'the user declined', { why: 1 });
    expect(errorIn('0.2', waits)).toBe(waits);
    expect(errorIn('0.2', no)).toBe(no);
    expect(errorIn('0.1', no)).toBe(no);
    const sent = errorIn('0.1', waits);
    expect([sent.code, sent.message, sent.data]).toEqual(['E_CONSENT', 'the user did not answer', undefined]);
    expect(sent.toWire()).toEqual({ code: 'E_CONSENT', msg: 'the user did not answer' });
    // Every code is either one 0.1 has or one this function has an answer for.
    expect((ERROR_CODES as readonly string[]).filter((c) => !V01.errors.includes(c))).toEqual(['E_WAITING']);
    for (const c of V01.errors) expect(ERROR_CODES as readonly string[], c).toContain(c);
    for (const c of ERROR_CODES) expect(V01.errors, c).toContain(errorIn('0.1', new ReinsError(c, 'm')).code);
    const later = errorIn('0.1', new ReinsError('E_LATER' as never, 'something 0.3 added', { x: 1 }));
    expect([later.code, later.message, later.data]).toEqual(['E_INTERNAL', 'something 0.3 added', undefined]);
  });

  it('fieldsIn: the named fields that are set, own fields only, in the order they are named', () => {
    const p = { agent: { id: 'a1' }, scopes: ['observe'], reason: undefined, levels: ['ask'], cred: 'k' };
    expect(fieldsIn(p, V01.attachParams)).toEqual({ agent: { id: 'a1' }, scopes: ['observe'] });
    expect(Object.keys(fieldsIn({ reason: 'r', scopes: [], agent: 1 }, V01.attachParams))).toEqual(['agent', 'scopes', 'reason']);
    expect(fieldsIn({}, ['toString', 'constructor'])).toEqual({});
    expect(fieldsIn({ kept: 1, scopes: [], ttlMs: 5 }, V01.attachAnswer)).toEqual({ scopes: [], ttlMs: 5 });
  });
});

describe('the handshake picks the version', () => {
  // A hub that sends the challenge it is told to, records the hello, and welcomes in the version the hello names.
  function hub(versions: unknown) {
    const [client, side] = linkPair();
    const hellos: HelloFrame[] = [];
    const byes: unknown[] = [];
    side.onmessage = (d) => {
      const f = decodeFrame(d as string);
      if (f.t === 'bye') return void byes.push(f);
      if (f.t !== 'hello') return;
      hellos.push(f);
      side.send(encodeFrame({ t: 'welcome', v: f.v, session: 'a1', role: f.role, limits: DEFAULT_LIMITS }));
    };
    side.send(JSON.stringify({ t: 'challenge', v: versions, nonce: 'n'.repeat(43), hub: { name: 'test', ver: '0' } }));
    return { client, hellos, byes };
  }

  it('names in hello the first version of the hub\'s list that it speaks, whatever the order of its own list', async () => {
    for (const [offered, mine, want] of [
      [['0.2', '0.1'], undefined, '0.2'],
      [['0.1', '0.2'], undefined, '0.1'],
      [['0.1'], undefined, '0.1'],
      [['0.3', '0.2'], undefined, '0.2'],
      [['0.2', '0.1'], ['0.1'], '0.1'],
      [['0.2', '0.1'], ['0.1', '0.2'], '0.2'],
    ] as Array<[string[], string[] | undefined, string]>) {
      const h = hub(offered);
      const welcome = await clientHandshake(h.client, { role: 'agent', name: 'bot' }, mine ? { versions: mine } : {});
      expect(h.hellos[0]!.v, JSON.stringify([offered, mine])).toBe(want);
      expect(welcome.v).toBe(want);
    }
  });

  it('ends with E_VERSION, and says so to the hub, when there is none in common', async () => {
    for (const [offered, mine] of [
      [['0.3'], undefined],
      [['0.2'], ['0.1']],
      [['0.1'], ['0.2']],
    ] as Array<[string[], string[] | undefined]>) {
      const h = hub(offered);
      await expect(clientHandshake(h.client, { role: 'agent', name: 'bot' }, mine ? { versions: mine } : {})).rejects.toMatchObject({ code: 'E_VERSION' });
      await new Promise((r) => setTimeout(r, 0));
      expect(h.hellos).toEqual([]);
      expect(h.byes).toEqual([expect.objectContaining({ t: 'bye', code: 'E_VERSION' })]);
    }
  });

  it('refuses a welcome in another version than the one it named', async () => {
    const [client, side] = linkPair();
    side.onmessage = (d) => {
      const f = decodeFrame(d as string);
      if (f.t === 'hello') side.send(encodeFrame({ t: 'welcome', v: f.v === '0.2' ? '0.1' : '0.2', session: 'a1', role: f.role, limits: DEFAULT_LIMITS }));
    };
    side.send(encodeFrame({ t: 'challenge', v: ['0.2', '0.1'], nonce: 'n'.repeat(43), hub: { name: 'test', ver: '0' } }));
    await expect(clientHandshake(client, { role: 'agent', name: 'bot' })).rejects.toMatchObject({ code: 'E_VERSION' });
  });
});

describe('actions that come and go (`evt surface {kind:"manifest"}`)', () => {
  it('is an event of 0.2 only: a 0.1 link has no such kind', () => {
    const d = { kind: 'manifest', surface: {}, add: [], remove: [] };
    expect(eventIn('0.2', 'surface', d)).toBe(true);
    expect(eventIn('0.1', 'surface', d)).toBe(false);
  });

  it('`welcome.caps` is a list of strings or absent, and never a reason to refuse the frame', () => {
    const w = { t: 'welcome', v: '0.2', session: 's1', role: 'surface', limits: DEFAULT_LIMITS };
    expect(decodeFrame(JSON.stringify({ ...w, caps: ['manifest.update', 'other'] }))).toEqual({ ...w, caps: ['manifest.update', 'other'] });
    for (const caps of [undefined, null, 'manifest.update', [1], {}]) expect(decodeFrame(JSON.stringify({ ...w, caps }))).toEqual(w);
  });
});
