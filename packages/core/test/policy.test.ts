import { describe, expect, it } from 'vitest';
import { DEFAULT_LEVEL, LEVELS, POLICY_PRESETS, ReinsError, actionDecisions, allowRulePermitted, capLevels, capScopes, decideAct, decideAction, hubDecision, methodScope, navAllowed, originAllowed, resolvePolicy, stricter, urlHasOrigin, urlOrigin } from '../src/index.js';
import type { ActQuery, Decision, Level, Policy, Risk } from '../src/index.js';

function code(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof ReinsError ? e.code : 'not-reins';
  }
  return undefined;
}

describe('resolvePolicy', () => {
  it('defaults to guarded and returns deep copies', () => {
    const p = resolvePolicy();
    expect(p).toEqual(POLICY_PRESETS.guarded);
    p.scopes.push('nav');
    p.human.pause = false;
    p.actions.x = 'deny';
    expect(POLICY_PRESETS.guarded.human.pause).toBe(true);
    expect(POLICY_PRESETS.guarded.actions).toEqual({});
    expect(resolvePolicy('kiosk')).toEqual(POLICY_PRESETS.kiosk);
    expect(resolvePolicy('open')).toEqual(POLICY_PRESETS.open);
  });

  it('applies overrides one level deep on the named profile', () => {
    const p = resolvePolicy({ profile: 'kiosk', risk: { sensitive: 'confirm' }, human: { stop: true }, rates: { act: 1 }, nav: ['/menu'], scopes: ['show', 'observe'] });
    expect(p.profile).toBe('kiosk');
    expect(p.risk).toEqual({ safe: 'allow', sensitive: 'confirm', dangerous: 'deny' });
    expect(p.human).toEqual({ yieldMs: 400, pause: true, stop: true, levels: [], panel: false, offer: [], allowMs: 900_000, burst: false, undoMs: 0 });
    expect(p.rates.act).toBe(1);
    expect(p.rates.observe).toBe(20);
    expect(p.nav).toEqual(['/menu']);
    expect(p.scopes).toEqual(['observe', 'show']);
    expect(p.exposure).toBe('annotated');
  });

it('no profile runs inside a frame unless the app says so', () => {
    for (const name of ['open', 'guarded', 'kiosk'] as const) expect(resolvePolicy(name).framed, name).toBe(false);
    expect(resolvePolicy().framed).toBe(false);
    expect(resolvePolicy({ framed: true }).framed).toBe(true);
    expect(resolvePolicy({ profile: 'open', framed: true }).framed).toBe(true);
  });

  it('a tripwire stops the agent in every profile, unless the app only wants a report', () => {
    for (const name of ['open', 'guarded', 'kiosk'] as const) expect(resolvePolicy(name).tripwire, name).toBe('stop');
    expect(resolvePolicy({ profile: 'kiosk', tripwire: 'report' }).tripwire).toBe('report');
  });

  it('rejects bad input', () => {
    const cases: unknown[] = [
      'root',
      { profile: 'root' },
      { attach: 'maybe' },
      { scopes: ['admin'] },
      { risk: { extreme: 'deny' } },
      { risk: { safe: 'yes' } },
      { actions: { 'Bad Name': 'deny' } },
      { actions: JSON.parse('{"__proto__":"deny"}') },
      { actions: { '*': 'deny' } },
      { nav: ['menu'] },
      { nav: ['//evil.com'] },
      { rates: { act: -1 } },
      { ttlMs: 0 },
      { human: { pause: 'yes' } },
      { human: { levels: 'auto' } },
      { human: { levels: ['auto', 'root'] } },
      { human: { panel: 'yes' } },
      { human: { level: 'bypass' } },
      { consent: { remember: 'always' } },
      { privteInput: true },
      { exposure: 'everything' },
      { framed: 'yes' },
      { tripwire: 'off' },
      { tripwire: true },
    ];
    for (const c of cases) expect(code(() => resolvePolicy(c as never)), JSON.stringify(c)).toBe('E_BAD_ARGS');
  });
});

describe('levels', () => {
  const ALL: Level[] = ['strict', 'ask', 'auto', 'bypass'];
  const q = (o: Partial<ActQuery>): ActQuery => ({ base: 'confirm', risk: 'sensitive', level: 'ask', offered: ALL, ...o });

  it('the presets: open and guarded offer every level and a panel, kiosk neither', () => {
    expect([...LEVELS]).toEqual(ALL);
    expect(DEFAULT_LEVEL).toBe('ask');
    expect(resolvePolicy('open').human).toMatchObject({ levels: ALL, panel: true });
    expect(resolvePolicy('guarded').human).toMatchObject({ levels: ALL, panel: true });
    expect(resolvePolicy('kiosk').human).toMatchObject({ levels: [], panel: false });
  });

  it('human.levels is validated, kept in order without repeats, and copied', () => {
    const p = resolvePolicy({ human: { levels: ['bypass', 'strict', 'bypass'] } });
    expect(p.human.levels).toEqual(['strict', 'bypass']);
    p.human.levels.push('auto');
    expect(POLICY_PRESETS.guarded.human.levels).toEqual(ALL);
    expect(resolvePolicy().human.levels).toEqual(ALL);
    expect(resolvePolicy({ profile: 'kiosk', human: { levels: ['auto'], panel: true } }).human).toMatchObject({ levels: ['auto'], panel: true, stop: false });
  });

  it('capLevels: strict and ask always (they let an agent do no more), auto and bypass where every list names them', () => {
    expect(capLevels(ALL, ALL)).toEqual(ALL);
    expect(capLevels(ALL, ['auto'])).toEqual(['strict', 'ask', 'auto']);
    expect(capLevels(['strict', 'bypass'], ['bypass', 'auto'])).toEqual(['strict', 'ask', 'bypass']);
    expect(capLevels(['auto', 'bypass'], ['ask'])).toEqual(['strict', 'ask']);
    expect(capLevels(ALL, [])).toEqual(['strict', 'ask']);
    expect(capLevels([], ALL)).toEqual(['strict', 'ask']);
    expect(capLevels([])).toEqual(['strict', 'ask']);
    expect(capLevels(ALL, undefined as never)).toEqual(['strict', 'ask']);
    expect(capLevels(ALL, 'bypass' as never)).toEqual(['strict', 'ask']);
  });

  it('actionDecisions and hubDecision: what a hub says it decides for each action, and how a surface reads it', () => {
    const actions = [
      { name: 'cart.add', risk: 'safe' as Risk },
      { name: 'order.submit', risk: 'sensitive' as Risk },
      { name: 'admin.wipe', risk: 'dangerous' as Risk },
      { name: 'constructor', risk: 'safe' as Risk },
    ];
    const said = actionDecisions(resolvePolicy({ profile: 'guarded', actions: { 'cart.add': 'confirm' } }), actions);
    expect(said).toEqual({ 'cart.add': 'confirm', 'order.submit': 'confirm', 'admin.wipe': 'deny', constructor: 'allow' });
    expect(Object.keys(said)).toEqual(['cart.add', 'order.submit', 'admin.wipe', 'constructor']);
    expect(actions.map((a) => hubDecision(said, a.name))).toEqual(['confirm', 'confirm', 'deny', 'allow']);
    // Missing or malformed, the hub may confirm anything: `confirm`, never `allow`.
    for (const bad of [undefined, null, 'allow', 7, ['allow'], [['cart.add', 'allow']]]) expect(hubDecision(bad, 'cart.add'), JSON.stringify(bad)).toBe('confirm');
    expect(hubDecision({}, 'cart.add')).toBe('confirm');
    expect(hubDecision({ 'cart.add': 'yes' }, 'cart.add')).toBe('confirm');
    expect(hubDecision({ 'cart.add': ['allow'] }, 'cart.add')).toBe('confirm');
    expect(hubDecision({ 'order.submit': 'allow' }, 'cart.add')).toBe('confirm');
    // Only an own entry counts: nothing inherited reads as a decision.
    expect(hubDecision({}, 'constructor')).toBe('confirm');
    expect(hubDecision(Object.create({ 'cart.add': 'allow' }), 'cart.add')).toBe('confirm');
    expect(hubDecision({ 'cart.add': 'allow' }, 'cart.add')).toBe('allow');
  });

  it('allowRulePermitted: auto or bypass for an action that is not dangerous, bypass for a dangerous one', () => {
    const table = (offered: Level[]) => (['safe', 'sensitive', 'dangerous'] as Risk[]).map((r) => allowRulePermitted(r, offered));
    expect(table(['ask'])).toEqual([false, false, false]);
    expect(table(['strict', 'ask'])).toEqual([false, false, false]);
    expect(table(['ask', 'auto'])).toEqual([true, true, false]);
    expect(table(['ask', 'bypass'])).toEqual([true, true, true]);
    expect(allowRulePermitted('weird' as Risk, ['ask', 'auto'])).toBe(false);
  });

  it('decideAct: the level decides whether a prompt the policy demands is shown', () => {
    const out = (o: Partial<ActQuery>) => decideAct(q(o)).outcome;
    expect(ALL.map((level) => out({ level }))).toEqual(['prompt', 'prompt', 'run', 'run']);
    expect(ALL.map((level) => out({ level, risk: 'dangerous' }))).toEqual(['prompt', 'prompt', 'prompt', 'run']);
    expect(ALL.map((level) => out({ level, base: 'allow', risk: 'safe' }))).toEqual(['prompt', 'run', 'run', 'run']);
    // auto adds no prompt to a dangerous action the policy allows outright.
    expect(decideAct(q({ base: 'allow', risk: 'dangerous', level: 'auto' }))).toEqual({ outcome: 'run', by: 'policy' });
    expect(decideAct(q({ level: 'auto' }))).toEqual({ outcome: 'run', by: 'level' });
    expect(decideAct(q({ level: 'ask' }))).toEqual({ outcome: 'prompt', remember: true });
    expect(decideAct(q({ level: 'strict' }))).toEqual({ outcome: 'prompt', remember: false });
  });

  it('decideAct: deny survives bypass, every rule and c:1', () => {
    for (const level of ALL) {
      for (const rule of [undefined, 'allow', 'confirm', 'deny'] as (Decision | undefined)[]) {
        for (const c of [false, true]) {
          const query = q({ base: 'deny', level, c });
          if (rule !== undefined) query.rule = rule;
          expect(decideAct(query), `${level} ${rule} ${c}`).toEqual({ outcome: 'denied' });
        }
      }
    }
  });

  it('decideAct: a rule beats the level', () => {
    expect(decideAct(q({ level: 'bypass', rule: 'deny' }))).toEqual({ outcome: 'blocked' });
    expect(decideAct(q({ level: 'bypass', rule: 'confirm' }))).toEqual({ outcome: 'prompt', remember: false });
    expect(decideAct(q({ level: 'bypass', base: 'allow', rule: 'confirm' }))).toEqual({ outcome: 'prompt', remember: false });
    expect(decideAct(q({ level: 'strict', rule: 'allow' }))).toEqual({ outcome: 'run', by: 'rule' });
    expect(decideAct(q({ level: 'strict', base: 'allow', rule: 'allow' }))).toEqual({ outcome: 'run', by: 'rule' });
    expect(decideAct(q({ level: 'ask', base: 'allow', rule: 'allow' }))).toEqual({ outcome: 'run', by: 'policy' });
  });

  it('decideAct: the rule allow waives a policy prompt only where a level on offer would', () => {
    expect(decideAct(q({ rule: 'allow', offered: ['ask'] })).outcome).toBe('prompt');
    expect(decideAct(q({ rule: 'allow', offered: ['ask', 'auto'] })).outcome).toBe('run');
    expect(decideAct(q({ rule: 'allow', risk: 'dangerous', offered: ['ask', 'auto'] })).outcome).toBe('prompt');
    expect(decideAct(q({ rule: 'allow', risk: 'dangerous', offered: ['ask', 'bypass'] })).outcome).toBe('run');
    // Where the policy asks for nothing, the rule only waives the person's own strict.
    expect(decideAct(q({ base: 'allow', level: 'strict', rule: 'allow', offered: ['strict', 'ask'] }))).toEqual({ outcome: 'run', by: 'rule' });
    // An allow that does not count leaves the level to decide.
    expect(decideAct(q({ rule: 'allow', risk: 'dangerous', level: 'auto', offered: ['ask', 'auto'] })).outcome).toBe('prompt');
  });

  it('decideAct: c:1 under each level', () => {
    const out = (level: Level, risk: Risk, base: Decision = 'allow') => decideAct(q({ base, risk, level, c: true })).outcome;
    expect(ALL.map((l) => out(l, 'safe'))).toEqual(['prompt', 'prompt', 'run', 'run']);
    expect(ALL.map((l) => out(l, 'dangerous'))).toEqual(['prompt', 'prompt', 'prompt', 'run']);
    expect(ALL.map((l) => out(l, 'safe', 'deny'))).toEqual(['denied', 'denied', 'denied', 'denied']);
    // With auto or bypass not on offer, c:1 asks at any level.
    expect(ALL.map((level) => decideAct(q({ base: 'allow', risk: 'safe', level, c: true, offered: ['strict', 'ask'] })).outcome)).toEqual(['prompt', 'prompt', 'prompt', 'prompt']);
  });

  it('decideAct fails closed on anything it does not recognise', () => {
    expect(decideAct(q({ level: 'bypass', offered: ['ask'] })).outcome).toBe('prompt');
    expect(decideAct(q({ level: 'auto', offered: ['ask', 'bypass'] })).outcome).toBe('prompt');
    expect(decideAct(q({ level: 'bypass', offered: undefined as never })).outcome).toBe('prompt');
    expect(decideAct(q({ level: 'turbo' as Level, base: 'allow' })).outcome).toBe('prompt');
    expect(decideAct(q({ base: 'maybe' as Decision, level: 'bypass' })).outcome).toBe('denied');
    expect(decideAct(q({ rule: 'sure' as Decision, level: 'bypass' })).outcome).toBe('blocked');
    expect(decideAct(q({ risk: 'mild' as Risk, level: 'auto' })).outcome).toBe('prompt');
  });
});

describe('decideAction', () => {
  it('uses risk tiers per preset', () => {
    const tiers = ['safe', 'sensitive', 'dangerous'] as const;
    const table = (p: Policy) => tiers.map((risk) => decideAction(p, { name: 'x', risk }));
    expect(table(resolvePolicy('open'))).toEqual(['allow', 'confirm', 'confirm']);
    expect(table(resolvePolicy('guarded'))).toEqual(['allow', 'confirm', 'deny']);
    expect(table(resolvePolicy('kiosk'))).toEqual(['allow', 'deny', 'deny']);
  });

  it('prefers exact name, then longest prefix, then risk', () => {
    const p = resolvePolicy({ profile: 'open', actions: { 'cart.*': 'deny', 'cart.items.*': 'confirm', 'cart.items.add': 'allow' } });
    expect(decideAction(p, { name: 'cart.items.add', risk: 'dangerous' })).toBe('allow');
    expect(decideAction(p, { name: 'cart.items.remove', risk: 'safe' })).toBe('confirm');
    expect(decideAction(p, { name: 'cart.clear', risk: 'safe' })).toBe('deny');
    expect(decideAction(p, { name: 'cart', risk: 'safe' })).toBe('allow');
    expect(decideAction(p, { name: 'cartx.add', risk: 'safe' })).toBe('allow');
  });

  it('never reads inherited properties', () => {
    const p = resolvePolicy('guarded');
    expect(decideAction(p, { name: 'constructor', risk: 'safe' })).toBe('allow');
    expect(decideAction(p, { name: 'tostring', risk: 'safe' })).toBe('allow');
    expect(decideAction(p, { name: 'x', risk: 'toString' as never })).toBe('deny');
    const q = resolvePolicy({ actions: { constructor: 'deny' } });
    expect(decideAction(q, { name: 'constructor', risk: 'safe' })).toBe('deny');
  });
});

describe('stricter', () => {
  it('orders allow < confirm < deny', () => {
    expect(stricter('allow', 'confirm')).toBe('confirm');
    expect(stricter('deny', 'confirm')).toBe('deny');
    expect(stricter('allow', 'allow')).toBe('allow');
    expect(stricter('allow', 'bogus' as never)).toBe('deny');
  });
});

describe('capScopes and methodScope', () => {
  it('intersects in canonical order', () => {
    expect(capScopes(['nav', 'observe', 'act', 'observe'])).toEqual(['observe', 'act', 'nav']);
    expect(capScopes(['show', 'ui', 'observe'], ['observe', 'ui', 'cursor'], undefined, ['ui', 'observe'])).toEqual(['observe', 'ui']);
    expect(capScopes(['act'], [])).toEqual([]);
    expect(capScopes(['admin' as never, 'act'])).toEqual(['act']);
  });

  it('maps methods to scopes', () => {
    expect(methodScope('ui.click')).toBe('ui');
    expect(methodScope('stream.open')).toBe('cursor');
    expect(methodScope('hub.info')).toBeUndefined();
    expect(methodScope('constructor')).toBeUndefined();
    expect(methodScope('__proto__')).toBeUndefined();
  });
});

describe('navAllowed', () => {
  const page = 'https://shop.example/menu/index.html';
  const p = resolvePolicy({ nav: ['/menu', '/help/'] });
  it('allows same-origin paths under a prefix', () => {
    expect(navAllowed(p, '/menu', page)).toBe(true);
    expect(navAllowed(p, '/menu/latte?x=1#y', page)).toBe(true);
    expect(navAllowed(p, 'latte', page)).toBe(true);
    expect(navAllowed(p, 'https://shop.example/help/faq', page)).toBe(true);
    expect(navAllowed(resolvePolicy('open'), '/anything', page)).toBe(true);
  });
  it('refuses everything else', () => {
    expect(navAllowed(p, '/menus', page)).toBe(false);
    expect(navAllowed(p, '/help', page)).toBe(false);
    expect(navAllowed(p, '/admin', page)).toBe(false);
    expect(navAllowed(p, 'https://evil.example/menu', page)).toBe(false);
    expect(navAllowed(p, '//evil.example/menu', page)).toBe(false);
    expect(navAllowed(p, 'http://shop.example/menu', page)).toBe(false);
    expect(navAllowed(p, 'https://shop.example:8443/menu', page)).toBe(false);
    expect(navAllowed(p, 'javascript:alert(1)', page)).toBe(false);
    expect(navAllowed(p, 'JavaScript:alert(1)//menu', page)).toBe(false);
    expect(navAllowed(p, 'data:text/html,hi', page)).toBe(false);
    expect(navAllowed(p, '/menu/../admin', page)).toBe(false);
    expect(navAllowed(p, '/menu/%2e%2e/admin', page)).toBe(false);
    expect(navAllowed(p, '/menu/..%2fadmin', page)).toBe(false);
    expect(navAllowed(p, '/menu\\..\\admin', page)).toBe(false);
    expect(navAllowed(p, 'https://user:pw@shop.example/menu', page)).toBe(false);
    expect(navAllowed(p, 'http://[bad', page)).toBe(false);
    expect(navAllowed(resolvePolicy('kiosk'), '/menu', page)).toBe(false);
    expect(navAllowed(p, '/menu', 'file:///menu/x.html')).toBe(false);
    expect(navAllowed(p, '/menu', 'not a url')).toBe(false);
  });
  it('checks the normalised path', () => {
    expect(navAllowed(p, '/admin/../menu/x', page)).toBe(true);
  });
});

describe('originAllowed', () => {
  it('matches exact origins', () => {
    expect(originAllowed('http://localhost:5173', ['http://localhost:5173'])).toBe(true);
    expect(originAllowed('http://localhost:5173', ['http://localhost:5174'])).toBe(false);
    expect(originAllowed('https://localhost:5173', ['http://localhost:5173'])).toBe(false);
    expect(originAllowed('http://example.com', ['http://example.com:80'])).toBe(true);
    expect(originAllowed('http://example.com', ['http://example.com/'])).toBe(true);
    expect(originAllowed('http://example.com', [])).toBe(false);
  });
  it('matches port wildcards on the exact host only', () => {
    const pats = ['http://localhost:*'];
    expect(originAllowed('http://localhost:3000', pats)).toBe(true);
    expect(originAllowed('http://localhost', pats)).toBe(true);
    expect(originAllowed('https://localhost:3000', pats)).toBe(false);
    expect(originAllowed('http://localhost.evil.com:3000', pats)).toBe(false);
    expect(originAllowed('http://evil-localhost:3000', pats)).toBe(false);
    expect(originAllowed('http://[::1]:8080', ['http://[::1]:*'])).toBe(true);
    expect(originAllowed('http://127.0.0.1:8080', ['http://[::1]:*'])).toBe(false);
  });
  it('handles * and malformed origins', () => {
    expect(originAllowed('https://anything.example', ['*'])).toBe(true);
    expect(originAllowed('null', ['*'])).toBe(false);
    expect(originAllowed('null', ['null'])).toBe(true);
    expect(originAllowed('http://localhost:5173/path', ['*'])).toBe(false);
    expect(originAllowed('http://user@localhost:5173', ['http://localhost:5173'])).toBe(false);
    expect(originAllowed('not an origin', ['*'])).toBe(false);
    expect(originAllowed('http://localhost:5173', ['http://localhost:5173/path'])).toBe(false);
  });
});

describe('origins that are not web origins', () => {
  it('gives a file: URL the origin file:// and an app-scheme URL its scheme, host and port', () => {
    expect(urlOrigin('http://localhost:5173/menu')).toBe('http://localhost:5173');
    expect(urlOrigin('file:///C:/app/index.html')).toBe('file://');
    expect(urlOrigin('file://server/share/x.html')).toBe('file://');
    expect(urlOrigin('app://Notes/index.html')).toBe('app://notes');
    expect(urlOrigin('app://user:pw@notes:8080/x')).toBe('app://notes:8080');
    expect(urlOrigin('app:notes')).toBe('null');
    expect(urlOrigin('data:text/plain,x')).toBe('null');
    expect(urlOrigin('blob:https://example.com/1')).toBe('https://example.com');
    expect(urlOrigin('nope')).toBeNull();
    expect(urlOrigin(undefined as unknown as string)).toBeNull();
  });
  it('admits file:// and an app origin only by an entry that names them', () => {
    expect(originAllowed('file://', ['*'])).toBe(false);
    expect(originAllowed('file://', ['file://'])).toBe(true);
    expect(originAllowed('app://notes', ['*'])).toBe(false);
    expect(originAllowed('app://notes', ['app://notes'])).toBe(true);
    expect(originAllowed('app://notes', ['App://Notes/'])).toBe(true);
    expect(originAllowed('app://notes:8080', ['app://notes:*'])).toBe(true);
    expect(originAllowed('app://notes', ['app://notes.evil', 'other://notes'])).toBe(false);
    // An origin has to arrive in its canonical form.
    expect(originAllowed('app://Notes', ['app://notes'])).toBe(false);
    expect(originAllowed('file:///', ['file://'])).toBe(false);
    expect(originAllowed('app://notes', [null as unknown as string, 'app://notes'])).toBe(true);
  });
  it('checks a surface URL against the connection origin', () => {
    expect(urlHasOrigin('app://notes/index.html', 'app://notes')).toBe(true);
    expect(urlHasOrigin('app://other/index.html', 'app://notes')).toBe(false);
    expect(urlHasOrigin('file:///C:/x.html', 'file://')).toBe(true);
    expect(urlHasOrigin('http://localhost:5173/', 'file://')).toBe(false);
    expect(urlHasOrigin('http://localhost:5173/a', 'http://localhost:5173')).toBe(true);
    expect(urlHasOrigin('file:///C:/x.html', 'null')).toBe(true);
    expect(urlHasOrigin('http://localhost:5173/', 'null')).toBe(false);
    expect(urlHasOrigin('nope', 'null')).toBe(false);
  });
});
