import { describe, expect, it } from 'vitest';
import { POLICY_PRESETS, ReinsError, capScopes, decideAction, methodScope, navAllowed, originAllowed, resolvePolicy, stricter } from '../src/index.js';
import type { Policy } from '../src/index.js';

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
    expect(p.human).toEqual({ yieldMs: 400, pause: true, stop: true });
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
      { consent: { remember: 'always' } },
      { privteInput: true },
      { exposure: 'everything' },
      { framed: 'yes' },
    ];
    for (const c of cases) expect(code(() => resolvePolicy(c as never)), JSON.stringify(c)).toBe('E_BAD_ARGS');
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
