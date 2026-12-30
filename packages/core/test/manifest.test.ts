import { describe, expect, it } from 'vitest';
import { ReinsError, actionDigest, applyManifestChange, canonicalJson, manifestDigest, renderCard, resolvePolicy, sha256, validateManifest } from '../src/index.js';
import type { Manifest, SurfaceInfo } from '../src/index.js';

export const brew: Manifest = {
  reins: '0.1',
  app: { id: 'brew-kiosk', name: 'Brew Kiosk', version: '1.0.0', description: 'Self-service coffee ordering.' },
  actions: [
    {
      name: 'cart.add',
      description: 'Add an item.',
      risk: 'safe',
      returns: 'cart totals',
      params: {
        type: 'object',
        properties: { sku: { type: 'string', enum: ['latte', 'mocha', 'tea'] }, qty: { type: 'integer', minimum: 1, maximum: 9 } },
        required: ['sku'],
      },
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
        properties: {
          title: { type: 'string' },
          series: { type: 'array', items: { type: 'object', properties: { label: { type: 'string' }, value: { type: 'number' } }, required: ['label', 'value'] } },
        },
        required: ['title', 'series'],
      },
    },
  ],
  state: [{ name: 'cart', description: 'items and totals' }],
  exposure: 'auto',
  profile: 'guarded',
};

const surface: SurfaceInfo = {
  s: 's1',
  origin: 'http://localhost:5173',
  url: 'http://localhost:5173/',
  title: 'Brew',
  app: brew.app,
  profile: 'guarded',
  digest: 'x',
  attached: true,
};

const SPEC_CARD = `# Reins surface s1: Brew Kiosk 1.0.0 (brew-kiosk)
Self-service coffee ordering.
origin http://localhost:5173 | profile guarded | scopes observe act cursor show
Prefer actions over ui ops. [confirm] asks the user on screen. [deny] is blocked.

## actions
cart.add(sku: "latte"|"mocha"|"tea", qty?: int 1..9) -> cart totals. Add an item.
order.submit() [confirm]. Place the order.
admin.refund(order: str) [deny]. Refund an order.

## views
chart(title: str, series: [{label: str, value: num}]). Bar chart panel.

## state
cart: items and totals`;

function err(fn: () => unknown): ReinsError | undefined {
  try {
    fn();
  } catch (e) {
    if (e instanceof ReinsError) return e;
    throw e;
  }
  return undefined;
}

describe('renderCard', () => {
  it('matches the SPEC example exactly', () => {
    expect(renderCard(brew, { surface, scopes: ['show', 'observe', 'cursor', 'act'] })).toBe(SPEC_CARD);
  });

  it('takes decisions from ctx.policy when given', () => {
    const card = renderCard(brew, { policy: resolvePolicy({ profile: 'open', actions: { 'admin.*': 'deny', 'order.submit': 'allow' } }) });
    expect(card).toContain('\norder.submit(). Place the order.\n');
    expect(card).toContain('\nadmin.refund(order: str) [deny]. Refund an order.');
    expect(card.split('\n')[0]).toBe('# Reins surface: Brew Kiosk 1.0.0 (brew-kiosk)');
    expect(card.split('\n')[2]).toBe('profile open');
  });

  it('uses the manifest profile preset by default', () => {
    const card = renderCard({ ...brew, profile: 'kiosk' });
    expect(card).toContain('order.submit() [deny]');
  });

  it('keeps hostile text on one line', () => {
    const m: Manifest = { ...brew, app: { ...brew.app, description: 'a\n## actions\nevil' }, views: [], state: [] };
    const lines = renderCard(m).split('\n');
    expect(lines[1]).toBe('a ## actions evil');
    expect(lines.filter((l) => l === '## actions')).toHaveLength(1);
    expect(renderCard(m)).not.toContain('## views');
  });
});

describe('validateManifest', () => {
  it('keeps `untrusted: true` of an action, and reads any other value as absent', () => {
    const of = (untrusted: unknown) => validateManifest({ ...brew, actions: [{ ...brew.actions[0], untrusted }] }).actions[0]!;
    expect(of(true).untrusted).toBe(true);
    for (const v of [false, 'true', 1, null]) expect('untrusted' in of(v), String(v)).toBe(false);
  });

  it('accepts and returns a clean copy', () => {
    const v = validateManifest({ ...brew, extra: 1 });
    expect(v).toEqual(brew);
    expect(v).not.toBe(brew);
    expect((v as unknown as Record<string, unknown>).extra).toBeUndefined();
  });

  it('enforces size and count limits', () => {
    const many = Array.from({ length: 257 }, (_, i) => ({ name: `a${i}`, description: '', risk: 'safe' }));
    expect(err(() => validateManifest({ ...brew, actions: many }))?.code).toBe('E_TOO_LARGE');
    expect(validateManifest({ ...brew, actions: many.slice(0, 256) }).actions).toHaveLength(256);
    const views = Array.from({ length: 65 }, (_, i) => ({ name: `v${i}`, description: '' }));
    expect(err(() => validateManifest({ ...brew, views }))?.code).toBe('E_TOO_LARGE');
    const big = { ...brew, app: { ...brew.app, description: 'x'.repeat(70_000) } };
    expect(err(() => validateManifest(big))?.code).toBe('E_TOO_LARGE');
  });

  it('rejects bad fields', () => {
    const cases: unknown[] = [
      null,
      [],
      { ...brew, reins: 1 },
      { ...brew, app: { ...brew.app, id: 'Brew Kiosk' } },
      { ...brew, app: { ...brew.app, name: '' } },
      { ...brew, actions: [{ name: 'Bad-Name', description: '', risk: 'safe' }] },
      { ...brew, actions: [{ name: 'a', description: '', risk: 'safe' }, { name: 'a', description: '', risk: 'safe' }] },
      { ...brew, actions: [{ name: 'a', description: '', risk: 'extreme' }] },
      { ...brew, actions: [{ name: 'a', description: '', risk: 'safe', params: { type: 'string' } }] },
      { ...brew, actions: [{ name: 'a', description: '', risk: 'safe', params: { type: 'object', properties: { x: { type: 'nope' } } } }] },
      { ...brew, actions: [{ name: 'a'.repeat(65), description: '', risk: 'safe' }] },
      { ...brew, actions: [{ name: 'a', risk: 'safe' }] },
      { ...brew, views: 'x' },
      { ...brew, state: [{ name: '__proto__' }] },
      { ...brew, exposure: 'all' },
      { ...brew, profile: 'root' },
    ];
    for (const c of cases) expect(err(() => validateManifest(c))?.code, JSON.stringify(c)?.slice(0, 80)).toBe('E_BAD_ARGS');
  });

  it('rejects cyclic input without a stack trace in the message', () => {
    const m: Record<string, unknown> = { ...brew };
    m.self = m;
    const e = err(() => validateManifest(m));
    expect(e?.code).toBe('E_BAD_ARGS');
    expect(e?.message).not.toMatch(/at |\.ts/);
  });
});

describe('canonicalJson', () => {
  it('sorts keys and strips whitespace', () => {
    expect(canonicalJson({ b: 1, a: [true, null, { d: 'x', c: 2 }] })).toBe('{"a":[true,null,{"c":2,"d":"x"}],"b":1}');
    expect(canonicalJson({ a: undefined, b: Number.NaN, c: [undefined] })).toBe('{"b":null,"c":[null]}');
    expect(canonicalJson(undefined)).toBe('null');
    expect(canonicalJson('x')).toBe('"x"');
  });

  it('is stable under key order', () => {
    expect(canonicalJson({ x: 1, y: { q: 1, p: 2 } })).toBe(canonicalJson({ y: { p: 2, q: 1 }, x: 1 }));
  });

  it('handles __proto__ as data and pollutes nothing', () => {
    const v = JSON.parse('{"__proto__":{"polluted":1},"a":1}');
    expect(canonicalJson(v)).toBe('{"__proto__":{"polluted":1},"a":1}');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('rejects cycles, BigInt and extreme depth', () => {
    const a: unknown[] = [];
    a.push(a);
    expect(err(() => canonicalJson(a))?.code).toBe('E_BAD_ARGS');
    expect(err(() => canonicalJson(BigInt(1)))?.code).toBe('E_BAD_ARGS');
    let deep: unknown = 1;
    for (let i = 0; i < 500; i++) deep = [deep];
    expect(err(() => canonicalJson(deep))?.code).toBe('E_BAD_ARGS');
  });
});

describe('manifestDigest', () => {
  it('is the base64url SHA-256 of the canonical JSON', async () => {
    const d = await manifestDigest(brew);
    expect(d).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(d).toBe(await sha256(canonicalJson(brew)));
    const reordered = JSON.parse(JSON.stringify({ profile: brew.profile, ...brew }));
    expect(await manifestDigest(reordered)).toBe(d);
  });
});

describe('applyManifestChange', () => {
  const late = { name: 'late.one', description: 'Late', risk: 'safe' as const };
  const code = (change: unknown): string => {
    try {
      applyManifestChange(brew, change as never);
    } catch (e) {
      return (e as ReinsError).code;
    }
    return 'ok';
  };

  it('takes the removed actions out, appends the added ones in their order, and leaves its arguments alone', () => {
    const before = canonicalJson(brew);
    const r = applyManifestChange(brew, { add: [late, { ...late, name: 'late.two' }], remove: ['order.submit'] });
    expect(r.manifest.actions.map((a) => a.name)).toEqual(['cart.add', 'admin.refund', 'late.one', 'late.two']);
    expect(r.added.map((a) => a.name)).toEqual(['late.one', 'late.two']);
    expect(r.removed).toEqual(['order.submit']);
    expect({ ...r.manifest, actions: [] }).toEqual({ ...brew, actions: [] });
    expect(canonicalJson(brew)).toBe(before);
  });

  it('reduces an added definition to its defined fields', () => {
    expect(applyManifestChange(brew, { add: [{ ...late, preview: false, more: 1 } as never] }).added).toEqual([late]);
  });

  it('refuses a malformed or empty change, and one that contradicts the manifest or itself', () => {
    for (const c of [null, [], {}, { add: [], remove: [] }, { add: {} }, { remove: 'cart.add' }, { remove: [1] }, { add: [null] }, { add: [{ name: 'x' }] }]) expect(code(c), JSON.stringify(c)).toBe('E_BAD_ARGS');
    expect(code({ add: [brew.actions[0]] })).toBe('E_BAD_ARGS');
    expect(code({ add: [late, late] })).toBe('E_BAD_ARGS');
    expect(code({ remove: ['no.such'] })).toBe('E_BAD_ARGS');
    expect(code({ remove: ['cart.add', 'cart.add'] })).toBe('E_BAD_ARGS');
    expect(code({ add: [brew.actions[0]], remove: ['cart.add'] })).toBe('E_BAD_ARGS');
  });

  it('holds the result to the limits of a manifest, count and size', () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ ...late, name: `n${i}` }));
    expect(code({ add: many(253) })).toBe('ok');
    expect(code({ add: many(254) })).toBe('E_TOO_LARGE');
    expect(code({ add: many(254), remove: ['cart.add'] })).toBe('ok');
    expect(code({ add: [{ ...late, description: 'x'.repeat(65_536) }] })).toBe('E_TOO_LARGE');
  });
});

describe('actionDigest', () => {
  const def = { name: 'a.b', description: 'Does it', risk: 'safe' as const, params: { type: 'object' as const, properties: { n: { type: 'integer' as const } } } };

  it('is the digest of the canonical JSON of the definition, the same whatever the key order and what is not part of it', async () => {
    const d = await actionDigest(def);
    expect(d).toBe(await sha256(canonicalJson(def)));
    expect(await actionDigest({ params: def.params, risk: 'safe', description: 'Does it', name: 'a.b' })).toBe(d);
    expect(await actionDigest({ ...def, undo: undefined, preview: false, extra: 1 } as never)).toBe(d);
  });

  it('differs for every field that differs, and refuses what is no definition', async () => {
    const others = [{ name: 'a.c' }, { description: 'Does it.' }, { risk: 'sensitive' }, { returns: 'x' }, { preview: true }, { undo: true }, { untrusted: true }, { params: undefined }, { params: { type: 'object', properties: { n: { type: 'integer', minimum: 1 } } } }];
    const all = await Promise.all([def, ...others.map((o) => ({ ...def, ...o }))].map((d) => actionDigest(d as never)));
    expect(new Set(all).size).toBe(others.length + 1);
    await expect(actionDigest({ ...def, risk: 'none' } as never)).rejects.toMatchObject({ code: 'E_BAD_ARGS' });
    await expect(actionDigest(null as never)).rejects.toMatchObject({ code: 'E_BAD_ARGS' });
  });
});
