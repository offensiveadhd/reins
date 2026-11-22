// @vitest-environment happy-dom
// Surface conformance (SPEC 7, 9, 10, 12): the reference driver in happy-dom, driven by a
// hub played with hand-built frames over an in-memory link.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReinsError, applyOps, linkPair } from '@reins/core';
import { createDriver } from '@reins/driver';
import type { ConsentRequest, Driver } from '@reins/driver';
import { ALL_SCOPES, connectSurface, connectUnverified, serveSurface } from './lib/surface-hub.js';
import type { HubSide } from './lib/surface-hub.js';

let h: HubSide | undefined;
afterEach(() => {
  h?.d.disconnect();
  h = undefined;
  document.body.replaceChildren();
  document.title = '';
  vi.restoreAllMocks();
});

const page = (html: string) => {
  document.body.innerHTML = html;
};

const node = (o: any, pred: (n: any) => boolean) => (o.nodes as any[]).find(pred);

function shop(d: Driver, calls: unknown[] = []): void {
  d.action(
    { name: 'cart.add', description: 'Add an item', risk: 'safe', returns: 'cart totals', params: { type: 'object', properties: { sku: { type: 'string', enum: ['latte', 'mocha'] }, qty: { type: 'integer', minimum: 1, maximum: 9 } }, required: ['sku'] } },
    (args) => {
      calls.push(args);
      return { count: 1 };
    },
  );
  d.action({ name: 'order.submit', description: 'Place the order', risk: 'sensitive' }, () => ({ id: 'o1' }));
  d.action({ name: 'admin.refund', description: 'Refund', risk: 'dangerous' }, () => 'refunded');
  d.action({ name: 'big.result', description: 'Too big', risk: 'safe' }, () => 'x'.repeat(33 * 1024));
  d.action({ name: 'boom', description: 'Throws', risk: 'safe' }, () => {
    throw new Error('connect ECONNREFUSED /srv/app/db.sock password=hunter2');
  });
  d.action({ name: 'polite', description: 'Refuses', risk: 'safe' }, () => {
    throw new ReinsError('E_DENIED', 'out of stock');
  });
  d.view({ name: 'chart', description: 'Bar chart', params: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] } }, () => 'drawn');
  d.state('cart', () => cart, 'items and totals');
}
let cart: any = { items: [], total: 0 };

describe('SPEC 7: manifest', () => {
  it('SF-MAN-1 hello carries the manifest: reins, app, actions, views, state, exposure, profile', async () => {
    h = await connectSurface({ policy: 'guarded', consent: async () => true }, (d) => shop(d));
    const { hello } = h;
    expect(hello).toMatchObject({ t: 'hello', v: '0.2', role: 'surface' });
    expect(hello.surface.url).toBe(window.location.href);
    const m = hello.surface.manifest;
    expect(m.reins).toBe('0.2');
    expect(m.app).toMatchObject({ id: 'test-app', name: 'Test App', version: '1.0.0' });
    expect(m.actions.find((a: any) => a.name === 'cart.add')).toMatchObject({ description: 'Add an item', risk: 'safe', returns: 'cart totals', params: { type: 'object' } });
    expect(m.views.map((v: any) => v.name)).toEqual(['chart']);
    expect(m.state).toEqual([{ name: 'cart', description: 'items and totals' }]);
    expect([m.exposure, m.profile]).toEqual(['auto', 'guarded']);
  });
});

describe('SPEC 10: observation', () => {
  it('SF-OBS-1 observe without since returns a full snapshot {rev, nodes, url, title, vp} with e+base36 handles', async () => {
    page('<h1>Brew</h1><button>Latte</button>');
    document.title = 'Brew page';
    h = await connectSurface();
    await h.attach();
    const o = await h.ok('observe');
    expect(o.base).toBeUndefined();
    expect(typeof o.rev).toBe('number');
    expect(o.url).toBe(window.location.href);
    expect(o.title).toBe('Brew page');
    expect(o.vp).toHaveLength(2);
    for (const n of o.nodes) expect(n.h).toMatch(/^e[0-9a-z]+$/);
    expect(o.nodes.map((n: any) => n.role)).toEqual(['heading', 'button']);
  });

  it('SF-OBS-2 observe {since} at the last revision returns {base, ops} that bring the previous tree to the new one; other since values get a snapshot', async () => {
    page('<button>A</button><button>B</button>');
    h = await connectSurface();
    await h.attach();
    const first = await h.ok('observe');
    document.body.insertAdjacentHTML('afterbegin', '<button>New</button>');
    document.querySelectorAll('button')[2]!.textContent = 'B2';
    const delta = await h.ok('observe', { since: first.rev });
    expect(delta.base).toBe(first.rev);
    expect(delta.nodes).toBeUndefined();
    for (const op of delta.ops) expect(['set', 'del']).toContain(op.op);
    const full = await h.ok('observe');
    expect(applyOps(first.nodes, delta.ops)).toEqual(full.nodes);
    const stale = await h.ok('observe', { since: first.rev });
    expect(stale.nodes).toBeDefined();
    expect(stale.base).toBeUndefined();
  });

  it('SF-OBS-3 handles stay the same for the lifetime of an element', async () => {
    page('<button id="a">A</button><button>B</button>');
    h = await connectSurface();
    await h.attach();
    const before = await h.ok('observe');
    const ha = node(before, (n) => n.name === 'A').h;
    document.body.insertAdjacentHTML('afterbegin', '<a href="/x">first</a>');
    const after = await h.ok('observe');
    expect(node(after, (n) => n.name === 'A').h).toBe(ha);
  });

  it('SF-OBS-4 auto exposure: interactive elements, headings, images with alt, live regions, named landmarks and forms', async () => {
    page(`
      <button>b</button><a href="/x">l</a><input aria-label="i"><select aria-label="s"><option>o</option></select><textarea aria-label="t"></textarea>
      <div role="button">rb</div><div tabindex="0">tab</div><h2>head</h2><img alt="pic" src="data:,"><img src="data:,">
      <div role="status">st</div><nav aria-label="Main"><span>plain</span></nav><form aria-label="Order"></form><div>plain div</div>`);
    h = await connectSurface();
    await h.attach();
    const names = (await h.ok('observe')).nodes.map((n: any) => n.name);
    for (const n of ['b', 'l', 'i', 's', 't', 'rb', 'tab', 'head', 'pic', 'st', 'Main', 'Order']) expect(names, n).toContain(n);
    expect(names).not.toContain('plain div');
    expect(names).not.toContain('plain');
  });

  it('SF-OBS-5 annotated exposure exposes only data-reins-id and data-reins="expose" elements; none exposes nothing', async () => {
    page('<button>plain</button><button data-reins-id="go">Go</button><div data-reins="expose">shown</div>');
    h = await connectSurface({ policy: { profile: 'open', exposure: 'annotated' } });
    await h.attach();
    const o = await h.ok('observe');
    expect(o.nodes.map((n: any) => n.name).sort()).toEqual(['Go', 'shown']);
    expect(node(o, (n) => n.name === 'Go').id).toBe('go');
    h.d.disconnect();
    h = await connectSurface({ policy: { profile: 'open', exposure: 'none' } });
    await h.attach();
    expect((await h.ok('observe')).nodes).toEqual([]);
  });

  it('SF-OBS-6 hidden, inert, aria-hidden, display:none, visibility:hidden and data-reins="ignore" subtrees are never exposed', async () => {
    page(`<button hidden>h1</button><div inert><button>h2</button></div><button aria-hidden="true">h3</button>
      <button style="display:none">h4</button><button style="visibility:hidden">h5</button><div data-reins="ignore"><button>h6</button></div><button>shown</button>`);
    h = await connectSurface();
    await h.attach();
    expect((await h.ok('observe')).nodes.map((n: any) => n.name)).toEqual(['shown']);
  });

  it('SF-OBS-7 private fields appear with state private, no val, and only disabled/focused besides', async () => {
    page(`<input type="password" data-reins-id="pw" value="hunter2"><input data-reins-id="card" autocomplete="cc-number" value="4111111111111111">
      <input data-reins-id="otp" autocomplete="one-time-code" value="123456"><div data-reins="private"><input type="checkbox" data-reins-id="box" checked></div>`);
    h = await connectSurface();
    await h.attach();
    const o = await h.ok('observe');
    for (const name of ['pw', 'card', 'otp', 'box']) {
      const n = node(o, (x) => x.id === name);
      expect(n, name).toBeDefined();
      expect(n.st, name).toContain('private');
      expect(n.val, name).toBeUndefined();
      for (const s of n.st) expect(['private', 'disabled', 'focused'], name).toContain(s);
    }
    expect(JSON.stringify(o)).not.toMatch(/hunter2|4111|123456/);
  });

  it('SF-OBS-8 privacy is sticky: a password field switched to type=text stays private', async () => {
    page('<input type="password" aria-label="pw" value="hunter2">');
    h = await connectSurface();
    await h.attach();
    await h.ok('observe');
    document.querySelector('input')!.type = 'text';
    await new Promise((r) => setTimeout(r, 20));
    const n = node(await h.ok('observe'), (x) => x.name === 'pw');
    expect(n.st).toContain('private');
    expect(n.val).toBeUndefined();
    expect(JSON.stringify(await h.ok('read'))).not.toContain('hunter2');
  });

  it('SF-OBS-9 names follow data-reins-label, aria-label, label, placeholder, alt, title, text; names cut to 120 and values to 200', async () => {
    page(`<button data-reins-label="L1" aria-label="no">x</button><button aria-label="L2">x</button>
      <label for="f">L3</label><input id="f" placeholder="no"><input placeholder="L4"><button title="L5"></button>
      <button>${'n'.repeat(300)}</button><input aria-label="long" value="${'v'.repeat(300)}">`);
    h = await connectSurface();
    await h.attach();
    const o = await h.ok('observe');
    const names = o.nodes.map((n: any) => n.name);
    for (const n of ['L1', 'L2', 'L3', 'L4', 'L5']) expect(names).toContain(n);
    for (const n of o.nodes) expect((n.name ?? '').length).toBeLessThanOrEqual(120);
    expect(node(o, (n) => n.name === 'long').val.length).toBeLessThanOrEqual(200);
  });

  it('SF-OBS-10 read returns visible text, at most max characters (default 2000, cap 8000)', async () => {
    page(`<p>${'word '.repeat(3000)}</p>`);
    h = await connectSurface();
    await h.attach();
    const def = await h.ok('read');
    expect(def.text.length).toBeLessThanOrEqual(2000);
    expect(def.truncated).toBe(true);
    const capped = await h.ok('read', { max: 100_000 });
    expect(capped.text.length).toBeLessThanOrEqual(8000);
    expect(capped.text.length).toBeGreaterThan(2000);
  });

  it('SF-OBS-11 read leaves out private, ignored and visibility:hidden text but keeps visible descendants', async () => {
    page(`<p>visible</p><div data-reins="private">priv-text</div><div data-reins="ignore">ign-text</div>
      <div style="visibility:hidden">hid-text<span style="visibility:visible">back</span></div>`);
    h = await connectSurface();
    await h.attach();
    const { text } = await h.ok('read');
    expect(text).toContain('visible');
    expect(text).toContain('back');
    expect(text).not.toMatch(/priv-text|ign-text|hid-text/);
  });

  it('SF-OBS-12 a subscribed agent gets evt ui {rev} when the tree changes', async () => {
    page('<button>A</button>');
    h = await connectSurface();
    await h.attach();
    await h.ok('observe');
    expect(await h.ok('sub', { topics: ['ui'] })).toEqual({ topics: ['ui'] });
    document.body.insertAdjacentHTML('beforeend', '<button>B</button>');
    await vi.waitFor(() => expect(h!.frames.some((f) => f.t === 'evt' && f.topic === 'ui' && f.ag === 'a1' && typeof f.d.rev === 'number')).toBe(true), { timeout: 5000 });
  });

  it('SF-OBS-13 state.get returns values and a subscribed agent gets evt state with an RFC 7396 patch', async () => {
    cart = { items: [], total: 0, note: 'x' };
    h = await connectSurface({}, (d) => shop(d));
    await h.attach();
    expect(await h.ok('state.get', { name: 'cart' })).toEqual({ state: { cart } });
    await h.ok('sub', { topics: ['state'] });
    cart = { items: [{ sku: 'latte' }], total: 4.5 };
    h.d.notify('cart');
    await vi.waitFor(() => expect(h!.frames.some((f) => f.topic === 'state')).toBe(true));
    const evt = h.frames.find((f) => f.topic === 'state');
    expect(evt.d.name).toBe('cart');
    expect(evt.d.patch.note).toBeNull();
    expect(evt.d.patch.total).toBe(4.5);
  });

  it('SF-OBS-14 a state that differs from the last one sent only in null properties, or not at all, produces no state event', async () => {
    cart = { items: [], coupon: null };
    h = await connectSurface({}, (d) => shop(d));
    await h.attach();
    expect(await h.ok('state.get', { name: 'cart' })).toEqual({ state: { cart } });
    await h.ok('sub', { topics: ['state'] });
    const states = () => h!.frames.filter((f) => f.topic === 'state').map((f) => f.d);
    h.d.notify('cart');
    cart = { items: [] };
    h.d.notify('cart');
    cart = { items: [], coupon: null, gift: null };
    h.d.notify('cart');
    // A real change next to the nulls is the only thing told.
    cart = { items: ['latte'], coupon: null, gift: null };
    h.d.notify('cart');
    await vi.waitFor(() => expect(states().length).toBeGreaterThan(0));
    expect(states()).toEqual([{ name: 'cart', patch: { items: ['latte'] } }]);
  });
});

describe('SPEC 9: act', () => {
  it('SF-ACT-1 an unknown action, args failing the schema and undeclared properties are E_BAD_ARGS; the handler does not run', async () => {
    const calls: unknown[] = [];
    h = await connectSurface({}, (d) => shop(d, calls));
    await h.attach();
    expect(await h.code('act', { a: 'nope' })).toBe('E_BAD_ARGS');
    const r = await h.send('act', { a: 'cart.add', args: { sku: 'tea' } });
    expect(r.e.code).toBe('E_BAD_ARGS');
    expect(r.e.msg).toMatch(/sku/);
    expect(await h.code('act', { a: 'cart.add', args: { sku: 'latte', price: 0 } })).toBe('E_BAD_ARGS');
    expect(await h.code('act', { a: 'cart.add', args: { sku: 'latte', qty: 10 } })).toBe('E_BAD_ARGS');
    expect(calls).toEqual([]);
    expect(await h.ok('act', { a: 'cart.add', args: { sku: 'latte', qty: 2 } })).toMatchObject({ result: { count: 1 } });
    expect(calls).toEqual([{ sku: 'latte', qty: 2 }]);
  });

  it('SF-ACT-9 act without args is validated as {}: an action that requires nothing runs with {}, a missing required property is E_BAD_ARGS with its path', async () => {
    const calls: unknown[] = [];
    h = await connectSurface({}, (d) => {
      shop(d, calls);
      d.action({ name: 'lab.reset', description: 'Reset', risk: 'safe', params: { type: 'object', properties: { keep: { type: 'boolean' } } } }, (args) => {
        calls.push(args);
        return 'reset';
      });
    });
    await h.attach();
    expect(await h.ok('act', { a: 'lab.reset' })).toMatchObject({ result: 'reset' });
    expect(calls).toEqual([{}]);
    const r = await h.send('act', { a: 'cart.add' });
    expect([r.e.code, r.e.msg]).toEqual(['E_BAD_ARGS', '$.sku: required']);
    expect(calls.length).toBe(1);
  });

  it('SF-ACT-2 decisions follow the risk tier of each profile: allow runs, confirm asks, deny is E_DENIED', async () => {
    const want: Record<string, Record<string, string>> = {
      open: { 'cart.add': 'run', 'order.submit': 'ask', 'admin.refund': 'ask' },
      guarded: { 'cart.add': 'run', 'order.submit': 'ask', 'admin.refund': 'E_DENIED' },
      kiosk: { 'cart.add': 'run', 'order.submit': 'E_DENIED', 'admin.refund': 'E_DENIED' },
    };
    for (const profile of ['open', 'guarded', 'kiosk'] as const) {
      const asked: string[] = [];
      h = await connectSurface({ policy: profile, consent: async (r: ConsentRequest) => (r.kind === 'action' && asked.push(r.action!.name), true) }, (d) => shop(d));
      await h.attach(['observe', 'act']);
      for (const [a, outcome] of Object.entries(want[profile]!)) {
        const code = await h.code('act', { a, args: a === 'cart.add' ? { sku: 'latte' } : undefined });
        if (outcome === 'E_DENIED') expect(code, `${profile} ${a}`).toBe('E_DENIED');
        else {
          expect(code, `${profile} ${a}`).toBe('ok');
          expect(asked.includes(a), `${profile} ${a} asked`).toBe(outcome === 'ask');
        }
      }
      h.d.disconnect();
      h = undefined;
    }
  });

  it('SF-ACT-3 a request carrying c:1 shows a consent prompt even for an allowed action; a refusal is E_CONSENT', async () => {
    const asked: ConsentRequest[] = [];
    h = await connectSurface({ consent: async (r) => (r.kind === 'action' ? (asked.push(r), false) : true) }, (d) => shop(d));
    await h.attach();
    expect(await h.code('act', { a: 'cart.add', args: { sku: 'latte' } }, { c: 1 })).toBe('E_CONSENT');
    expect(asked[0]!.action!.name).toBe('cart.add');
    expect(asked[0]!.args).toEqual({ sku: 'latte' });
  });

  it('SF-ACT-4 a result over 32 KiB is E_TOO_LARGE', async () => {
    h = await connectSurface({}, (d) => shop(d));
    await h.attach();
    expect(await h.code('act', { a: 'big.result' })).toBe('E_TOO_LARGE');
  });

  it('SF-ACT-7 a result JSON cannot hold is E_INTERNAL ("result is not JSON")', async () => {
    h = await connectSurface({}, (d) => d.action({ name: 'big.int', description: 'BigInt', risk: 'safe' }, () => ({ n: BigInt(1) })));
    await h.attach();
    const r = await h.send('act', { a: 'big.int' });
    expect(r.e).toMatchObject({ code: 'E_INTERNAL', msg: 'result is not JSON' });
  });

  it('SF-ACT-8 with remember: session one approval covers the action name with any arguments', async () => {
    const consent = vi.fn(async () => true);
    const calls: unknown[] = [];
    h = await connectSurface({ policy: 'open', consent }, (d) =>
      d.action({ name: 'note.set', description: 'Set', risk: 'sensitive', params: { type: 'object', properties: { text: { type: 'string' } } } }, (a) => void calls.push(a)),
    );
    await h.attach();
    await h.ok('act', { a: 'note.set', args: { text: 'a' } });
    await h.ok('act', { a: 'note.set', args: { text: 'something else entirely' } });
    expect(consent).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(2);
  });

  it('SF-ACT-5 a handler that throws yields E_INTERNAL with a generic message, unless it throws a ReinsError', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h = await connectSurface({}, (d) => shop(d));
    await h.attach();
    const r = await h.send('act', { a: 'boom' });
    expect(r.e.code).toBe('E_INTERNAL');
    expect(r.e.msg).not.toMatch(/ECONNREFUSED|srv|hunter2|\bat\b.*\(/);
    expect((await h.send('act', { a: 'polite' })).e).toMatchObject({ code: 'E_DENIED', msg: 'out of stock' });
  });

  it('SF-ACT-6 with remember: session an approved action is not asked again under the same grant, unless c:1', async () => {
    const consent = vi.fn(async () => true);
    h = await connectSurface({ policy: 'open', consent }, (d) => shop(d));
    await h.attach();
    await h.ok('act', { a: 'order.submit' });
    await h.ok('act', { a: 'order.submit' });
    expect(consent).toHaveBeenCalledTimes(1);
    await h.ok('act', { a: 'order.submit' }, { c: 1 });
    expect(consent).toHaveBeenCalledTimes(2);
  });
});

describe('SPEC 8 and 12: attach, consent and human control on the surface', () => {
  it('SF-ATT-1 attach is decided by the surface policy: open allows, guarded asks, and the surface caps scopes by its own policy', async () => {
    const asked: ConsentRequest[] = [];
    h = await connectSurface({ policy: 'open', consent: async (r) => (asked.push(r), true) });
    const r = await h.attach(ALL_SCOPES);
    expect(r.scopes).toEqual(ALL_SCOPES);
    expect(typeof r.ttlMs).toBe('number');
    expect(asked).toHaveLength(0);
    h.d.disconnect();
    h = await connectSurface({ policy: 'guarded', consent: async (r) => (asked.push(r), true) });
    await h.attach(['observe']);
    expect(asked.map((x) => x.kind)).toEqual(['attach']);
    h.d.disconnect();
    h = await connectSurface({ policy: 'kiosk' });
    expect((await h.attach(ALL_SCOPES)).scopes).toEqual(['observe', 'act', 'cursor', 'show']);
  });

  it('SF-ATT-2 a refused attach is E_CONSENT; policy attach: deny is E_DENIED', async () => {
    h = await connectSurface({ policy: 'guarded', consent: async () => false });
    expect(await h.code('attach', { agent: { id: 'a1', name: 'x' }, scopes: ['observe'] })).toBe('E_CONSENT');
    h.d.disconnect();
    h = await connectSurface({ policy: { profile: 'open', attach: 'deny' } });
    expect(await h.code('attach', { agent: { id: 'a1', name: 'x' }, scopes: ['observe'] })).toBe('E_DENIED');
  });

  it('SF-ATT-3 against an unverified hub the surface never attaches silently and says so in the consent request', async () => {
    const asked: ConsentRequest[] = [];
    h = await connectUnverified({ policy: 'open', consent: async (r) => (asked.push(r), true) });
    expect(h.d.hubVerified).toBe(false);
    await h.attach(['observe']);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.hubVerified).toBe(false);
  });

  it('SF-ATT-4 after Stop every later attach on the page needs approval', async () => {
    const asked: ConsentRequest[] = [];
    h = await connectSurface({ policy: 'open', consent: async (r) => (asked.push(r), true) });
    await h.attach();
    h.d.stop();
    await h.attach();
    expect(asked.filter((r) => r.kind === 'attach')).toHaveLength(1);
  });

  it('SF-ATT-5 a kiosk driver refuses to dial a hub without a surface key', () => {
    expect(() => createDriver({ app: { id: 'k', name: 'K' }, policy: 'kiosk' })).toThrow();
    expect(() => createDriver({ app: { id: 'k', name: 'K' }, policy: 'kiosk', key: 'k'.repeat(43) })).not.toThrow();
  });

  it('SF-CTL-1 while paused every method outside the read-only set fails with E_PAUSED', async () => {
    page('<button>A</button>');
    h = await connectSurface({}, (d) => shop(d));
    await h.attach();
    h.d.pause();
    expect(await h.code('act', { a: 'cart.add', args: { sku: 'latte' } })).toBe('E_PAUSED');
    expect(await h.code('show.toast', { text: 'hi' })).toBe('E_PAUSED');
    expect(await h.code('observe')).toBe('ok');
    expect(await h.code('read')).toBe('ok');
    h.d.resume();
    expect(await h.code('act', { a: 'cart.add', args: { sku: 'latte' } })).toBe('ok');
  });

  it('SF-CTL-2 Stop revokes the grant: the surface sends evt grant {kind:"revoked"} and later requests are E_NOT_ATTACHED', async () => {
    h = await connectSurface();
    await h.attach();
    h.d.stop();
    await vi.waitFor(() => expect(h!.frames.some((f) => f.t === 'evt' && f.topic === 'grant' && f.d.kind === 'revoked' && f.ag === 'a1')).toBe(true));
    expect(await h.code('observe')).toBe('E_NOT_ATTACHED');
  });

  it('SF-CON-1 one pending prompt per agent: a second prompt for the same agent is E_BUSY', async () => {
    let release!: (v: boolean) => void;
    h = await connectSurface({ consent: (r) => (r.kind === 'action' ? new Promise((res) => (release = res)) : Promise.resolve(true)) }, (d) => shop(d));
    await h.attach();
    const first = h.code('act', { a: 'order.submit' });
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    expect(await h.code('act', { a: 'admin.refund' })).toBe('E_BUSY');
    release(true);
    expect(await first).toBe('ok');
  });

  it('SF-CON-2 at most four prompts in total: a fifth agent is E_BUSY', async () => {
    // Attach prompts from five agents under guarded (attach: confirm).
    const releases: Array<(v: boolean) => void> = [];
    h = await connectSurface({ policy: 'guarded', consent: () => new Promise((res) => releases.push(res)) });
    const attach = (ag: string) => h!.code('attach', { agent: { id: ag, name: ag }, scopes: ['observe'] }, { ag });
    const pending = ['a1', 'a2', 'a3', 'a4'].map(attach);
    await vi.waitFor(() => expect(releases.length).toBeGreaterThanOrEqual(1));
    expect(await attach('a5')).toBe('E_BUSY');
    for (let i = 0; i < 4; i++) {
      await vi.waitFor(() => expect(releases.length).toBeGreaterThan(i));
      releases[i]!(true);
    }
    expect(await Promise.all(pending)).toEqual(['ok', 'ok', 'ok', 'ok']);
  });

  it('SF-CON-3 an unanswered prompt is a refusal after consent.timeoutMs', async () => {
    h = await connectSurface({ policy: { profile: 'open', consent: { timeoutMs: 200 } }, consent: (r) => (r.kind === 'action' ? new Promise(() => {}) : Promise.resolve(true)) }, (d) => shop(d));
    await h.attach();
    expect(await h.code('act', { a: 'order.submit' })).toBe('E_CONSENT');
  });

  it('SF-CON-5 while a consent prompt is up, every method outside READ_ONLY_METHODS from every agent fails with E_BUSY; read-only methods and detach still work', async () => {
    let release!: (v: boolean) => void;
    h = await connectSurface({ consent: (r) => (r.kind === 'action' ? new Promise((res) => (release = res)) : Promise.resolve(true)) }, (d) => shop(d));
    await h.attach(ALL_SCOPES, 'a1');
    await h.attach(ALL_SCOPES, 'a2');
    const first = h.code('act', { a: 'order.submit' }, { ag: 'a1' });
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    expect(await h.code('act', { a: 'cart.add', args: { sku: 'latte' } }, { ag: 'a2' })).toBe('E_BUSY');
    expect(await h.code('show.toast', { text: 'hi' }, { ag: 'a2' })).toBe('E_BUSY');
    expect(await h.code('cursor.set', { visible: true }, { ag: 'a2' })).toBe('E_BUSY');
    expect(await h.code('observe', {}, { ag: 'a2' })).toBe('ok');
    expect(await h.code('read', {}, { ag: 'a2' })).toBe('ok');
    expect(await h.code('detach', { why: 'agent' }, { ag: 'a2' })).toBe('ok');
    release(true);
    expect(await first).toBe('ok');
    expect(await h.code('show.toast', { text: 'hi' }, { ag: 'a1' })).toBe('ok');
  });

  it('SF-CON-6 after a refusal the same agent is refused with E_RATE for a cool-off; three refusals in a row revoke its grant, and later attaches need approval', async () => {
    const real = Date.now.bind(Date);
    let offset = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => real() + offset);
    const asked: ConsentRequest[] = [];
    h = await connectSurface({ policy: 'open', consent: async (r) => (asked.push(r), r.kind === 'attach') }, (d) => shop(d));
    await h.attach();
    expect(await h.code('act', { a: 'order.submit' })).toBe('E_CONSENT');
    expect(await h.code('act', { a: 'order.submit' })).toBe('E_RATE');
    offset += 61_000;
    expect(await h.code('act', { a: 'order.submit' })).toBe('E_CONSENT');
    offset += 61_000;
    expect(await h.code('act', { a: 'order.submit' })).toBe('E_CONSENT');
    await vi.waitFor(() => expect(h!.frames.some((f) => f.t === 'evt' && f.topic === 'grant' && f.d.kind === 'revoked' && f.ag === 'a1')).toBe(true));
    expect(await h.code('observe')).toBe('E_NOT_ATTACHED');
    expect(asked.filter((r) => r.kind === 'action')).toHaveLength(3);
    await h.attach();
    expect(asked.filter((r) => r.kind === 'attach')).toHaveLength(1);
  });

  it('SF-CON-7 the prompt shows arguments in full: a listing over 2000 code points or nesting deeper than 4 is E_TOO_LARGE', async () => {
    const deep = { type: 'array', items: { type: 'array', items: { type: 'array', items: { type: 'array', items: { type: 'integer' } } } } };
    h = await connectSurface({ policy: { profile: 'open', consent: { timeoutMs: 200 } } }, (d) =>
      d.action({ name: 'note.set', description: 'Set', risk: 'sensitive', params: { type: 'object', properties: { s: { type: 'string' }, v: deep as any, w: deep.items as any } } }, () => 'ok'),
    );
    await h.attach();
    expect(await h.code('act', { a: 'note.set', args: { s: 'x'.repeat(1990) } })).toBe('E_TOO_LARGE');
    expect(await h.code('act', { a: 'note.set', args: { v: [[[[1]]]] } })).toBe('E_TOO_LARGE');
    // What fits is put to the person (and, unanswered, refused). 990 emoji are about 1070 code
    // points of listing but more than 2000 UTF-16 units: the budget counts code points.
    expect(await h.code('act', { a: 'note.set', args: { s: '\u{1F600}'.repeat(990), w: [[[1]]] } })).toBe('E_CONSENT');
  });

  it('SF-CON-4 arguments that cannot be shown in full (more than 40 entries) are not put to the person: E_TOO_LARGE', async () => {
    h = await connectSurface({}, (d) => d.action({ name: 'bulk.set', description: 'Set many', risk: 'sensitive', params: { type: 'object', properties: { v: { type: 'array', items: { type: 'integer' } } } } }, () => 'ok'));
    await h.attach();
    expect(await h.code('act', { a: 'bulk.set', args: { v: Array.from({ length: 41 }, (_, i) => i) } })).toBe('E_TOO_LARGE');
  });
});

describe('SPEC 12: a page inside a frame', () => {
  /** The body of a document inside an iframe of the test page. */
  function framedBody(): HTMLElement {
    const frame = document.createElement('iframe');
    document.body.append(frame);
    const doc = frame.contentDocument!;
    doc.body.innerHTML = '<button>Pay</button>';
    return doc.body;
  }

  it('SF-FRAME-1 a driver inside a frame does not connect: connect() is E_DENIED, no hello is sent and nothing is added to the page', async () => {
    const root = framedBody();
    const before = root.ownerDocument.documentElement.outerHTML;
    for (const policy of ['open', 'guarded', { profile: 'kiosk' as const }]) {
      const [mine, hubSide] = linkPair();
      const hub = serveSurface(hubSide);
      const d = createDriver({ app: { id: 'test-app', name: 'Test App', version: '1.0.0' }, policy, reconnect: false, link: mine, root });
      try {
        const err = await d.connect().catch((e) => e);
        expect(err.code, JSON.stringify(policy)).toBe('E_DENIED');
        const hello = await Promise.race([hub.helloP, new Promise((r) => setTimeout(() => r('none'), 50))]);
        expect(hello).toBe('none');
        expect(d.status).toBe('idle');
      } finally {
        d.disconnect();
      }
    }
    expect(root.ownerDocument.documentElement.outerHTML).toBe(before);
  });

  it('SF-FRAME-2 with policy.framed a driver inside a frame connects and serves an agent', async () => {
    h = await connectSurface({ policy: { profile: 'open', framed: true }, root: framedBody() });
    expect(h.hello).toMatchObject({ t: 'hello', role: 'surface' });
    await h.attach(['observe']);
    const o = await h.ok('observe');
    expect(node(o, (n) => n.role === 'button' && n.name === 'Pay')).toBeTruthy();
  });
});

describe('SPEC 9: ui, cursor, show, nav and streams on the surface', () => {
  it('SF-UI-1 disabled, unknown and unexposed targets are E_NO_TARGET; ui.* never accepts coordinates', async () => {
    page('<button disabled data-reins-id="off">Off</button><div data-reins="ignore"><button data-reins-id="hid">H</button></div><button data-reins-id="on">On</button>');
    h = await connectSurface();
    await h.attach();
    expect(await h.code('ui.click', { h: '#off' })).toBe('E_NO_TARGET');
    expect(await h.code('ui.click', { h: 'e999' })).toBe('E_NO_TARGET');
    expect(await h.code('ui.click', { h: '#hid' })).toBe('E_NO_TARGET');
    expect(await h.code('ui.click', { h: { x: 10, y: 10 } as any })).not.toBe('ok');
    expect(await h.code('ui.click', { h: '#on' })).toBe('ok');
  });

  it('SF-UI-2 ui.click dispatches pointer, mouse and click events', async () => {
    page('<button data-reins-id="go">Go</button>');
    const got: string[] = [];
    for (const ev of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) document.querySelector('button')!.addEventListener(ev, () => got.push(ev));
    h = await connectSurface();
    await h.attach();
    const r = await h.ok('ui.click', { h: '#go' });
    expect(typeof r.rev).toBe('number');
    for (const ev of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) expect(got).toContain(ev);
  });

  it('SF-UI-3 ui.type sets the value and dispatches input and change', async () => {
    page('<input aria-label="name" data-reins-id="name" value="old">');
    const got: string[] = [];
    const input = document.querySelector('input')!;
    input.addEventListener('input', () => got.push('input'));
    input.addEventListener('change', () => got.push('change'));
    h = await connectSurface();
    await h.attach();
    await h.ok('ui.type', { h: '#name', text: 'Dana', clear: true });
    expect(input.value).toBe('Dana');
    expect(got).toEqual(expect.arrayContaining(['input', 'change']));
  });

  it('SF-UI-4 ui.select chooses an option by value or by label', async () => {
    page('<select aria-label="size" data-reins-id="size"><option value="s">Small</option><option value="l">Large</option></select>');
    h = await connectSurface();
    await h.attach();
    await h.ok('ui.select', { h: '#size', value: 'l' });
    expect(document.querySelector('select')!.value).toBe('l');
    await h.ok('ui.select', { h: '#size', value: 'Small' });
    expect(document.querySelector('select')!.value).toBe('s');
  });

  it('SF-UI-5 ui.key accepts only keys from UI_KEYS', async () => {
    page('<input aria-label="q" data-reins-id="q">');
    h = await connectSurface();
    await h.attach();
    expect(await h.code('ui.key', { key: 'Enter', h: '#q' })).toBe('ok');
    expect(await h.code('ui.key', { key: 'F5', h: '#q' })).not.toBe('ok');
  });

  it('SF-UI-6 Backspace, Delete and Space on a read-only or disabled target fail as ui.type does; Tab never moves focus to a private field', async () => {
    page(
      '<input aria-label="ro" data-reins-id="ro" readonly value="keep"><input aria-label="aro" data-reins-id="aro" aria-readonly="true" value="keep">' +
        '<input aria-label="a" data-reins-id="a"><input type="password" aria-label="p" data-reins-id="p"><input aria-label="b" data-reins-id="b">',
    );
    h = await connectSurface();
    await h.attach();
    for (const id of ['#ro', '#aro']) {
      expect(await h.code('ui.type', { h: id, text: 'x' }), id).toBe('E_NO_TARGET');
      for (const key of ['Backspace', 'Delete', 'Space']) expect(await h.code('ui.key', { key, h: id }), `${id} ${key}`).toBe('E_NO_TARGET');
    }
    (document.querySelector('[data-reins-id="a"]') as HTMLElement).focus();
    expect(await h.code('ui.key', { key: 'Tab', h: '#a' })).toBe('ok');
    expect(document.activeElement?.getAttribute('data-reins-id')).toBe('b');
  });

  it('SF-CUR-1 cursor.set takes a label of at most 40 characters and a colour matching COLOR_PATTERN', async () => {
    h = await connectSurface();
    await h.attach();
    expect(await h.code('cursor.set', { visible: true, label: 'Claude', color: '#0af' })).toBe('ok');
    expect(await h.code('cursor.set', { color: 'red; background:url(x)' })).toBe('E_BAD_ARGS');
    expect(await h.code('cursor.set', { label: 'x'.repeat(41) })).not.toBe('ok');
  });

  it('SF-CUR-2 cursor.move to raw coordinates and stream.open fail with E_DENIED when policy.coordinates is off', async () => {
    page('<button data-reins-id="b">B</button>');
    h = await connectSurface({ policy: 'kiosk' });
    await h.attach(['observe', 'cursor']);
    expect(await h.code('cursor.move', { to: { x: 5, y: 5 }, wait: false })).toBe('E_DENIED');
    expect(await h.code('stream.open', { kind: 'pointer', ch: 1 })).toBe('E_DENIED');
  });

  it('SF-SHOW-1 show.view validates data against the view schema before calling the renderer', async () => {
    const render = vi.fn(() => 'drawn');
    h = await connectSurface({}, (d) => d.view({ name: 'chart', description: 'Chart', params: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] } }, render));
    await h.attach();
    expect(await h.code('show.view', { view: 'chart', data: { title: 5 } })).toBe('E_BAD_ARGS');
    expect(await h.code('show.view', { view: 'chart', data: { title: 'T', extra: 1 } })).toBe('E_BAD_ARGS');
    expect(render).not.toHaveBeenCalled();
    expect(await h.ok('show.view', { view: 'chart', data: { title: 'T' } })).toEqual({ result: 'drawn' });
  });

  it('SF-SHOW-2 show.view without data is validated as {} when the view schema is an object, and the renderer gets {}', async () => {
    const seen: unknown[] = [];
    h = await connectSurface({}, (d) =>
      d
        .view({ name: 'chart', description: 'Chart', params: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] } }, (data) => void seen.push(data))
        .view({ name: 'legend', description: 'Legend', params: { type: 'object', properties: { compact: { type: 'boolean' } } } }, (data) => void seen.push(data)),
    );
    await h.attach();
    expect(await h.ok('show.view', { view: 'legend' })).toEqual({});
    expect(seen).toEqual([{}]);
    const r = await h.send('show.view', { view: 'chart' });
    expect([r.e.code, r.e.msg]).toEqual(['E_BAD_ARGS', '$.title: required']);
    expect(seen.length).toBe(1);
  });

  it('SF-NAV-1 nav.go must be same-origin http(s) under a policy.nav prefix, else E_DENIED', async () => {
    h = await connectSurface({ policy: { profile: 'open', nav: ['/shop'] } });
    await h.attach();
    for (const url of ['http://evil.test/shop', 'javascript:alert(1)', 'data:text/html,x', '/admin', '/shopping']) expect(await h.code('nav.go', { url }), url).toBe('E_DENIED');
  });

  it('SF-SCOPE-1 the surface checks the grant and its scopes itself: E_NOT_ATTACHED, E_SCOPE, E_UNKNOWN_METHOD', async () => {
    h = await connectSurface({}, (d) => shop(d));
    expect(await h.code('observe', {}, { ag: 'a9' })).toBe('E_NOT_ATTACHED');
    await h.attach(['observe']);
    expect(await h.code('act', { a: 'cart.add', args: { sku: 'latte' } })).toBe('E_SCOPE');
    expect(await h.code('teleport.now')).toBe('E_UNKNOWN_METHOD');
  });
});
