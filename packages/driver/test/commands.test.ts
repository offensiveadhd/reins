// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PTR_INITIAL_CREDIT, ReinsError, encodePointer } from '@reins/core';
import type { Observation } from '@reins/core';
import type { CommandContext, ConsentRequest, Driver } from '../src/index.js';
import { code, connectVerified, overlay, sleep, trusted } from './fake-hub.js';
import type { FakeHub } from './fake-hub.js';

let h: FakeHub | undefined;
afterEach(() => {
  h?.d.disconnect();
  h = undefined;
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const params = { type: 'object', properties: { sku: { type: 'string', enum: ['latte', 'mocha'] }, qty: { type: 'integer', minimum: 1, maximum: 9 } }, required: ['sku'] } as const;

function actions(d: Driver, calls: unknown[][]): void {
  d.action({ name: 'cart.add', description: 'Add an item', risk: 'safe', params: params as any }, (args, ctx) => {
    calls.push([args, ctx]);
    return { count: 1 };
  });
  d.action({ name: 'order.submit', description: 'Place the order', risk: 'sensitive' }, () => ({ id: 'o1' }));
  d.action({ name: 'admin.refund', description: 'Refund', risk: 'dangerous' }, () => 'refunded');
  d.action({ name: 'big.result', description: 'Too big', risk: 'safe' }, () => 'x'.repeat(40_000));
  d.action({ name: 'boom', description: 'Throws', risk: 'safe' }, () => {
    throw new Error('db password at /srv/secret');
  });
  d.action({ name: 'polite.fail', description: 'Throws ReinsError', risk: 'safe' }, () => {
    throw new ReinsError('E_DENIED', 'out of stock');
  });
}

describe('act', () => {
  it('validates args, runs the handler with agent and scopes, and returns result and rev', async () => {
    const calls: unknown[][] = [];
    h = await connectVerified({ policy: 'open' }, (d) => actions(d, calls));
    await h.attach(['observe', 'act']);
    const r = await h.req('act', { a: 'cart.add', args: { sku: 'latte', qty: 2 } });
    expect(r.result).toEqual({ count: 1 });
    expect(typeof r.rev).toBe('number');
    expect(calls[0]).toEqual([{ sku: 'latte', qty: 2 }, { agent: { id: 'a1', name: 'Claude' }, scopes: ['observe', 'act'], undo: expect.any(Function) } satisfies CommandContext]);
    const err = await h.req('act', { a: 'cart.add', args: { sku: 'tea' } }).catch((e) => e);
    expect(err.code).toBe('E_BAD_ARGS');
    expect(err.message).toContain('$.sku');
    expect(await code(h.req('act', { a: 'cart.add', args: { sku: 'latte', price: 0 } }))).toBe('E_BAD_ARGS');
    expect(await code(h.req('act', { a: 'cart.add', args: { qty: 1 } }))).toBe('E_BAD_ARGS');
    expect(await code(h.req('act', { a: 'nope' }))).toBe('E_BAD_ARGS');
    expect(await code(h.req('act', { a: 'order.submit', args: { x: 1 } }))).toBe('E_BAD_ARGS');
    expect(calls.length).toBe(1);
  });

  it('a call without args is validated as {}: it runs when nothing is required, and a required property fails by name', async () => {
    const calls: unknown[][] = [];
    h = await connectVerified({ policy: 'open' }, (d) => {
      actions(d, calls);
      d.action({ name: 'lab.reset', description: 'Reset the lab', risk: 'safe', params: { type: 'object', properties: { keep: { type: 'boolean' } } } }, (args) => {
        calls.push([args]);
        return 'reset';
      });
    });
    await h.attach(['act']);
    // What `h.act(name)` and the MCP adapter send when the model gave no arguments.
    expect((await h.req('act', { a: 'lab.reset' })).result).toBe('reset');
    expect(calls).toEqual([[{}]]);
    const err = await h.req('act', { a: 'cart.add' }).catch((e) => e);
    expect([err.code, err.message]).toEqual(['E_BAD_ARGS', '$.sku: required']);
    // Only a missing `args` is read as {}: a value of the wrong type is still refused.
    const wrong = await h.req('act', { a: 'lab.reset', args: null }).catch((e) => e);
    expect([wrong.code, wrong.message]).toEqual(['E_BAD_ARGS', '$: expected object, got null']);
    expect(calls.length).toBe(1);
  });

  it('decides by policy: allow, confirm (consent), deny; c:1 forces a prompt', async () => {
    const asked: ConsentRequest[] = [];
    let answer = true;
    h = await connectVerified({ policy: 'guarded', consent: async (r) => (r.kind === 'action' ? (asked.push(r), answer) : true) }, (d) => actions(d, []));
    await h.attach();
    await h.req('act', { a: 'cart.add', args: { sku: 'mocha' } });
    expect(asked.length).toBe(0);
    expect((await h.req('act', { a: 'order.submit' })).result).toEqual({ id: 'o1' });
    expect(asked[0]!.action!.name).toBe('order.submit');
    expect(asked[0]!.agent).toEqual({ id: 'a1', name: 'Claude' });
    answer = false;
    expect(await code(h.req('act', { a: 'order.submit' }))).toBe('E_CONSENT');
    expect(await code(h.req('act', { a: 'admin.refund' }))).toBe('E_DENIED');
    // The refusal starts a 2 s cool-off for this agent's prompts.
    expect(await code(h.req('act', { a: 'cart.add', args: { sku: 'latte' } }, { c: 1 }))).toBe('E_RATE');
    await sleep(2050);
    expect(await code(h.req('act', { a: 'cart.add', args: { sku: 'latte' } }, { c: 1 }))).toBe('E_CONSENT');
    expect(asked[asked.length - 1]!.args).toEqual({ sku: 'latte' });
  });

  it('remembers approvals for the session when the policy says so', async () => {
    const consent = vi.fn(async () => true);
    h = await connectVerified({ policy: 'open', consent }, (d) => actions(d, []));
    await h.attach();
    await h.req('act', { a: 'order.submit' });
    await h.req('act', { a: 'order.submit' });
    expect(consent).toHaveBeenCalledTimes(1);
    await h.req('act', { a: 'admin.refund' });
    expect(consent).toHaveBeenCalledTimes(2);
    await h.attach();
    await h.req('act', { a: 'order.submit' });
    expect(consent).toHaveBeenCalledTimes(3);
  });

  it('refuses oversize results and hides handler internals', async () => {
    h = await connectVerified({ policy: 'open' }, (d) => actions(d, []));
    await h.attach();
    expect(await code(h.req('act', { a: 'big.result' }))).toBe('E_TOO_LARGE');
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const err = await h.req('act', { a: 'boom' }).catch((e) => e);
    expect(err.code).toBe('E_INTERNAL');
    expect(err.message).not.toMatch(/password|secret|srv/);
    expect(spy).toHaveBeenCalled();
    const polite = await h.req('act', { a: 'polite.fail' }).catch((e) => e);
    expect([polite.code, polite.message]).toEqual(['E_DENIED', 'out of stock']);
  });
});

describe('ui commands', () => {
  it('click dispatches pointer, mouse and click events and answers the new rev', async () => {
    document.body.innerHTML = '<button data-reins-id="go">Go</button>';
    const got: string[] = [];
    const btn = document.querySelector('button')!;
    for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) btn.addEventListener(t, (e) => got.push(`${e.type}:${e.isTrusted === true}`));
    btn.addEventListener('click', () => btn.after(Object.assign(document.createElement('button'), { textContent: 'New' })));
    h = await connectVerified();
    await h.attach();
    const before = (await h.req<Observation>('observe')).rev;
    const r = await h.req('ui.click', { h: '#go' });
    expect(got).toEqual(['pointerdown:false', 'mousedown:false', 'pointerup:false', 'mouseup:false', 'click:false']);
    expect(r.rev).toBe(before + 1);
  });

  it('disabled targets are E_NO_TARGET', async () => {
    document.body.innerHTML = '<button disabled data-reins-id="off">Off</button><fieldset disabled><input aria-label="In" data-reins-id="in"></fieldset>';
    h = await connectVerified();
    await h.attach();
    expect(await code(h.req('ui.click', { h: '#off' }))).toBe('E_NO_TARGET');
    expect(await code(h.req('ui.type', { h: '#in', text: 'x' }))).toBe('E_NO_TARGET');
  });

  it('type sets the value through the native setter and fires input and change', async () => {
    document.body.innerHTML = '<form><input aria-label="Name" data-reins-id="name" value="Da"></form>';
    const input = document.querySelector('input')!;
    // A framework-style instance override (React tracks values like this): the driver must bypass it.
    const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!;
    let tracked = 'Da';
    Object.defineProperty(input, 'value', { configurable: true, get: () => proto.get!.call(input), set: (v) => ((tracked = v), proto.set!.call(input, v)) });
    const events: string[] = [];
    input.addEventListener('input', (e) => events.push(`input:${(e as InputEvent).data}`));
    input.addEventListener('change', () => events.push('change'));
    const submitted = vi.fn((e: Event) => e.preventDefault());
    document.querySelector('form')!.addEventListener('submit', submitted);
    input.addEventListener('keydown', (e) => events.push(`keydown:${e.key}`));
    h = await connectVerified();
    await h.attach();
    await h.req('ui.type', { h: '#name', text: 'na' });
    expect(input.value).toBe('Dana');
    expect(tracked).toBe('Da');
    expect(events).toEqual(['input:na', 'change']);
    await h.req('ui.type', { h: '#name', text: 'Ann', clear: true, enter: true });
    expect(input.value).toBe('Ann');
    expect(events.slice(2)).toEqual(['input:Ann', 'change', 'keydown:Enter']);
    expect(submitted).toHaveBeenCalled();
  });

  it('refuses typing into private fields unless policy.privateInput, and into non-text targets', async () => {
    document.body.innerHTML = '<input type="password" aria-label="Pw" data-reins-id="pw"><button data-reins-id="b">B</button>';
    h = await connectVerified({ policy: 'open' });
    await h.attach();
    expect(await code(h.req('ui.type', { h: '#pw', text: 'x' }))).toBe('E_DENIED');
    expect((document.querySelector('input') as HTMLInputElement).value).toBe('');
    expect(await code(h.req('ui.type', { h: '#b', text: 'x' }))).toBe('E_BAD_ARGS');
    h.d.disconnect();
    h = await connectVerified({ policy: { profile: 'open', privateInput: true } });
    await h.attach();
    await h.req('ui.type', { h: '#pw', text: 'x' });
    expect((document.querySelector('input') as HTMLInputElement).value).toBe('x');
  });

  it('select chooses by value or label', async () => {
    document.body.innerHTML = '<select aria-label="Size" data-reins-id="size"><option value="s">Small</option><option value="l">Large</option><option value="x" disabled>XL</option></select>';
    const sel = document.querySelector('select')!;
    const changes = vi.fn();
    sel.addEventListener('change', changes);
    h = await connectVerified();
    await h.attach();
    await h.req('ui.select', { h: '#size', value: 'l' });
    expect(sel.value).toBe('l');
    await h.req('ui.select', { h: '#size', value: 'Small' });
    expect(sel.value).toBe('s');
    expect(changes).toHaveBeenCalledTimes(2);
    expect(await code(h.req('ui.select', { h: '#size', value: 'XL' }))).toBe('E_BAD_ARGS');
    expect(await code(h.req('ui.select', { h: '#size', value: 'none' }))).toBe('E_BAD_ARGS');
  });

  it('key dispatches on the target or the focused element, and Tab moves focus', async () => {
    document.body.innerHTML = '<input aria-label="A" data-reins-id="a"><input aria-label="B" data-reins-id="b">';
    const [a, b] = Array.from(document.querySelectorAll('input'));
    const keys: string[] = [];
    a!.addEventListener('keydown', (e) => keys.push(`a:${e.key}`));
    b!.addEventListener('keydown', (e) => keys.push(`b:${e.key}`));
    h = await connectVerified();
    await h.attach();
    await h.req('ui.key', { key: 'Escape', h: '#a' });
    a!.focus();
    await h.req('ui.key', { key: 'Tab' });
    expect(document.activeElement).toBe(b);
    await h.req('ui.key', { key: 'Space' });
    expect(keys).toEqual(['a:Escape', 'a:Tab', 'b: ']);
    expect(await code(h.req('ui.key', { key: 'F5' }))).toBe('E_BAD_ARGS');
  });

  it('scroll scrolls the page and validates its params', async () => {
    document.body.innerHTML = '<div data-reins-id="d" tabindex="0">D</div>';
    const by = vi.spyOn(window, 'scrollBy').mockImplementation(() => {});
    const to = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    h = await connectVerified();
    await h.attach();
    await h.req('ui.scroll', { dy: 300 });
    expect(by).toHaveBeenCalledWith({ left: 0, top: 300 });
    await h.req('ui.scroll', { to: 'bottom' });
    expect(to).toHaveBeenCalled();
    await h.req('ui.scroll', { h: '#d', to: 'view' });
    expect(await code(h.req('ui.scroll', {}))).toBe('E_BAD_ARGS');
    expect(await code(h.req('ui.scroll', { to: 'view' }))).toBe('E_BAD_ARGS');
    expect(await code(h.req('ui.scroll', { to: 'sideways' }))).toBe('E_BAD_ARGS');
  });

  it('real input holds ui commands for yieldMs and emits one override per burst', async () => {
    document.body.innerHTML = '<button data-reins-id="go">Go</button>';
    h = await connectVerified({ policy: { profile: 'open', human: { yieldMs: 200 } } });
    await h.attach();
    await h.req('sub', { topics: ['user'] });
    await h.attach(['observe'], 'a2', 'Two');
    document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); // untrusted: ignored
    document.body.dispatchEvent(trusted(new PointerEvent('pointerdown', { bubbles: true })));
    document.body.dispatchEvent(trusted(new KeyboardEvent('keydown', { bubbles: true })));
    const t0 = Date.now();
    await h.req('ui.click', { h: '#go' });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(150);
    const overrides = h.events.filter((e) => e.topic === 'user');
    expect(overrides.map((e) => [e.d, e.ag])).toEqual([[{ kind: 'override' }, 'a1']]);
  });

  it('a person who keeps going for 5 s makes a waiting ui command fail with E_PAUSED', async () => {
    document.body.innerHTML = '<button data-reins-id="go">Go</button>';
    h = await connectVerified({ policy: { profile: 'open', human: { yieldMs: 300 } } });
    await h.attach();
    const iv = setInterval(() => document.body.dispatchEvent(trusted(new KeyboardEvent('keydown', { bubbles: true }))), 100);
    document.body.dispatchEvent(trusted(new KeyboardEvent('keydown', { bubbles: true })));
    try {
      expect(await code(h.req('ui.click', { h: '#go' }))).toBe('E_PAUSED');
    } finally {
      clearInterval(iv);
    }
  }, 10_000);
});

describe('cursor', () => {
  it('moves to targets and points, and refuses raw coordinates under kiosk', async () => {
    document.body.innerHTML = '<button data-reins-id="go">Go</button>';
    h = await connectVerified({ policy: 'open' });
    await h.attach();
    expect(await h.req('cursor.move', { to: { x: 100, y: 50 }, ms: 40 })).toEqual({ x: 100, y: 50 });
    expect(await h.req('cursor.move', { to: { x: 99999, y: -5 }, wait: false })).toEqual({ x: innerWidth, y: 0 });
    expect(await h.req('cursor.move', { to: '#go' })).toEqual({ x: 0, y: 0 });
    const { root } = overlay();
    expect(root.querySelector('.cursor')!.classList.contains('on')).toBe(true);
    expect(root.querySelector('.chip')!.textContent).toBe('Claude');
    expect(await code(h.req('cursor.move', { to: 5 }))).toBe('E_BAD_ARGS');
    h.d.disconnect();
    document.body.innerHTML = '<button data-reins-id="go">Go</button>';
    h = await connectVerified({ policy: 'kiosk' });
    await h.attach();
    expect(await code(h.req('cursor.move', { to: { x: 1, y: 1 } }))).toBe('E_DENIED');
    expect(await h.req('cursor.move', { to: '#go', ms: 10 })).toEqual({ x: 0, y: 0 });
  });

  it('cursor.set validates colour and label and applies them as text and through the CSSOM, never as a custom property', async () => {
    h = await connectVerified();
    await h.attach();
    expect(await h.req('cursor.set', { visible: true, label: '<img src=x onerror=alert(1)>', color: '#ff8800' })).toEqual({});
    const { host, root } = overlay();
    // On the cursor's own elements: the overlay reads no custom property, which a page could set or register.
    expect((root.querySelector('.chip') as HTMLElement).style.getPropertyValue('background')).toBe('#ff8800');
    expect((root.querySelector('.cursor path') as SVGElement).style.getPropertyValue('fill')).toBe('#ff8800');
    expect(host.style.getPropertyValue('--reins-cursor')).toBe('');
    expect(root.querySelector('.chip')!.textContent).toBe('<img src=x onerror=alert(1)>');
    expect(root.querySelector('img')).toBeNull();
    for (const color of ['red', 'url(x)', '#12345', '#ff8800;background:red', 'var(--x)']) expect(await code(h.req('cursor.set', { color }))).toBe('E_BAD_ARGS');
    expect(await code(h.req('cursor.set', { label: 'x'.repeat(41) }))).toBe('E_BAD_ARGS');
    await h.req('cursor.set', { visible: false });
    expect(root.querySelector('.cursor')!.classList.contains('on')).toBe(false);
  });

  it('glides a visible cursor to ui targets and shows a click ripple', async () => {
    document.body.innerHTML = '<button data-reins-id="go">Go</button>';
    h = await connectVerified();
    await h.attach();
    await h.req('cursor.set', { visible: true });
    const { root } = overlay();
    await h.req('ui.click', { h: '#go' });
    expect(root.querySelector('.ripple')).toBeTruthy();
    expect(root.querySelector<HTMLElement>('.cursor')!.style.getPropertyValue('transform')).toContain('translate3d(0.0px,0.0px,0)');
  });

  it('pointer frames move the cursor and return credit', async () => {
    h = await connectVerified();
    await h.attach();
    expect(await h.req('stream.open', { kind: 'pointer', ch: 3 })).toEqual({ credit: PTR_INITIAL_CREDIT });
    const { root } = overlay();
    expect(root.querySelector('.cursor')!.classList.contains('on')).toBe(true);
    const points = Array.from({ length: 200 }, (_, i) => ({ x: i / 200, y: 0.5, dt: 1 }));
    h.hub.sendBinary(encodePointer({ ch: 3, seq: 0, flags: 0, points: points.slice(0, 100) }));
    h.hub.sendBinary(encodePointer({ ch: 3, seq: 150, flags: 0, points: points.slice(100) })); // gap 100..149
    h.hub.sendBinary(encodePointer({ ch: 9, seq: 0, flags: 0, points })); // unknown channel: ignored
    await sleep(600);
    const credit = () => h!.flows.filter((f) => f.ch === 3).reduce((n, f) => n + f.credit, 0);
    // Credit comes back batched, once a quarter of the window has been played.
    expect(credit()).toBe(PTR_INITIAL_CREDIT / 4);
    expect(h.flows.every((f) => f.ch === 3 && f.credit >= PTR_INITIAL_CREDIT / 4)).toBe(true);
    const x = (199 / 200) * innerWidth;
    expect(root.querySelector<HTMLElement>('.cursor')!.style.getPropertyValue('transform')).toContain(`translate3d(${x.toFixed(1)}px,${(innerHeight / 2).toFixed(1)}px,0)`);
    h.hub.sendBinary(encodePointer({ ch: 3, seq: 200, flags: 2, points: points.slice(0, 56) }));
    await sleep(300);
    expect(credit()).toBe(256);
    expect(await h.req('stream.close', { ch: 3 })).toEqual({});
    expect(await code(h.req('stream.open', { kind: 'video', ch: 4 }))).toBe('E_BAD_ARGS');
  });

  it('act and act.preview do not wait for an animation frame, a ui command does', async () => {
    document.body.innerHTML = '<button data-reins-id="go">Go</button>';
    h = await connectVerified({ policy: 'open' }, (d) => d.action({ name: 'cart.add', description: 'Add an item', risk: 'safe' }, () => 1, { preview: () => ({ summary: 'Adds one' }) }));
    await h.attach(['observe', 'act', 'ui']);
    const raf = window.requestAnimationFrame;
    let asked = 0;
    window.requestAnimationFrame = (cb) => {
      asked++;
      return raf.call(window, cb);
    };
    try {
      await h.req('act', { a: 'cart.add' });
      await sleep(30);
      await h.req('act.preview', { a: 'cart.add' });
      await sleep(30);
      expect(asked).toBe(0);
      await h.req('ui.click', { h: '#go' });
      expect(asked).toBeGreaterThan(0);
    } finally {
      window.requestAnimationFrame = raf;
    }
  });

  it('nothing hangs without requestAnimationFrame or in a hidden tab', async () => {
    document.body.innerHTML = '<button data-reins-id="go">Go</button>';
    h = await connectVerified();
    await h.attach();
    await h.req('cursor.set', { visible: true });
    const raf = window.requestAnimationFrame;
    (window as any).requestAnimationFrame = undefined;
    try {
      const t0 = Date.now();
      await h.req('cursor.move', { to: { x: 500, y: 400 }, ms: 3000 });
      await h.req('ui.click', { h: '#go' });
      expect(Date.now() - t0).toBeLessThan(1000);
    } finally {
      window.requestAnimationFrame = raf;
    }
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    try {
      const t0 = Date.now();
      expect(await h.req('cursor.move', { to: { x: 10, y: 10 }, ms: 3000 })).toEqual({ x: 10, y: 10 });
      expect(Date.now() - t0).toBeLessThan(1000);
    } finally {
      delete (document as any).visibilityState;
    }
  });
});

describe('show', () => {
  it('toasts and highlights as text, and clears them', async () => {
    document.body.innerHTML = '<button data-reins-id="go">Go</button>';
    h = await connectVerified();
    await h.attach();
    await h.req('show.toast', { text: '<b>Hi</b>', kind: 'ok' });
    await h.req('show.highlight', { h: '#go', label: 'Here' });
    const { root } = overlay();
    expect(root.querySelector('.toast.ok .msg')!.textContent).toBe('<b>Hi</b>');
    // Every toast names the agent that sent it, so it cannot pass as the app's own message.
    expect(root.querySelector('.toast.ok .from')!.textContent).toBe('From AI agent Claude');
    expect(root.querySelector('.toast b')).toBeNull();
    expect(root.querySelector('.hl .tag')!.textContent).toBe('Here');
    expect(await code(h.req('show.toast', { text: 'x', kind: 'evil' }))).toBe('E_BAD_ARGS');
    await h.req('show.clear');
    expect(root.querySelector('.toast')).toBeNull();
    expect(root.querySelector('.hl')).toBeNull();
  });

  it('show.view validates data against the view schema and calls the renderer', async () => {
    const render = vi.fn((data: unknown, ctx: CommandContext) => ({ shown: (data as { title: string }).title, by: ctx.agent.name }));
    h = await connectVerified({}, (d) =>
      d.view({ name: 'chart', description: 'Chart', params: { type: 'object', properties: { title: { type: 'string' }, values: { type: 'array', items: { type: 'number' } } }, required: ['title'] } }, render),
    );
    await h.attach(['observe', 'show']);
    expect(await h.req('show.view', { view: 'chart', data: { title: 'Sales', values: [1, 2] } })).toEqual({ result: { shown: 'Sales', by: 'Claude' } });
    expect(render).toHaveBeenCalledTimes(1);
    expect(await code(h.req('show.view', { view: 'chart', data: { title: 1 } }))).toBe('E_BAD_ARGS');
    expect(await code(h.req('show.view', { view: 'chart', data: { title: 'x', script: 'alert(1)' } }))).toBe('E_BAD_ARGS');
    expect(await code(h.req('show.view', { view: 'nope' }))).toBe('E_BAD_ARGS');
    expect(render).toHaveBeenCalledTimes(1);
  });

  it('show.view without data is validated as {} when the view takes an object', async () => {
    const seen: unknown[] = [];
    h = await connectVerified({}, (d) =>
      d
        .view({ name: 'chart', description: 'Chart', params: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] } }, (data) => void seen.push(data))
        .view({ name: 'legend', description: 'Legend', params: { type: 'object', properties: { compact: { type: 'boolean' } } } }, (data) => void seen.push(data))
        .view({ name: 'ticker', description: 'Ticker', params: { type: 'array', items: { type: 'number' } } }, (data) => void seen.push(data)),
    );
    await h.attach(['show']);
    expect(await h.req('show.view', { view: 'legend' })).toEqual({});
    expect(seen).toEqual([{}]);
    const err = await h.req('show.view', { view: 'chart' }).catch((e) => e);
    expect([err.code, err.message]).toEqual(['E_BAD_ARGS', '$.title: required']);
    // A view whose data is not an object has no empty form to fall back on.
    const arr = await h.req('show.view', { view: 'ticker' }).catch((e) => e);
    expect([arr.code, arr.message]).toEqual(['E_BAD_ARGS', '$: expected array, got undefined']);
    expect(seen.length).toBe(1);
  });
});

describe('nav.go', () => {
  it('refuses other origins, schemes and paths outside policy.nav', async () => {
    h = await connectVerified({ policy: { profile: 'open', nav: ['/shop'] } });
    await h.attach();
    for (const url of ['https://evil.example/shop', 'javascript:alert(1)', '/admin', '/shopping', '//evil.example/shop', '/shop/%2e%2e/admin', 'data:text/html,x']) {
      expect(await code(h.req('nav.go', { url }))).toBe('E_DENIED');
    }
  });

  it('navigates to an allowed target after answering; Pause in that window cancels it', async () => {
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {});
    h = await connectVerified({ policy: { profile: 'open', nav: ['/shop'] } });
    await h.attach();
    expect(await code(h.req('nav.go', { url: '/shop/cart' }))).toBe('ok');
    await sleep(80);
    expect(assign).toHaveBeenCalledTimes(1);
    expect(String(assign.mock.calls[0]![0])).toBe(new URL('/shop/cart', location.href).href);
    expect(await code(h.req('nav.go', { url: '/shop/x' }))).toBe('ok');
    h.d.pause();
    await sleep(80);
    expect(assign).toHaveBeenCalledTimes(1);
    h.d.resume();
    await sleep(80);
    expect(assign).toHaveBeenCalledTimes(1); // a cancelled navigation does not come back on resume
  });

  it('kiosk has no nav scope', async () => {
    h = await connectVerified({ policy: 'kiosk' });
    await h.attach(['observe', 'nav']);
    expect(await code(h.req('nav.go', { url: '/' }))).toBe('E_SCOPE');
  });
});

describe('state', () => {
  it('state.get returns values; notify sends merge patches to subscribers only', async () => {
    let cart: Record<string, unknown> = { items: ['latte'], total: 4.5, note: 'hi' };
    h = await connectVerified({}, (d) => d.state('cart', () => cart, 'the cart').state('user', () => ({ name: 'T' })));
    await h.attach(['observe']);
    await h.attach(['observe'], 'a2', 'Two');
    expect(await h.req('state.get', { name: 'cart' })).toEqual({ state: { cart } });
    expect(await h.req('state.get', {})).toEqual({ state: { cart, user: { name: 'T' } } });
    expect(await code(h.req('state.get', { name: 'nope' }))).toBe('E_BAD_ARGS');
    await h.req('sub', { topics: ['state'] });
    await h.req('sub', { topics: ['state'] }, { ag: 'a2' });
    cart = { items: ['latte', 'mocha'], total: 9.4 };
    h.d.notify('cart');
    h.d.notify('cart'); // unchanged: nothing sent
    await sleep(5);
    const ev = h.events.filter((e) => e.topic === 'state');
    expect(ev.map((e) => [e.ag, e.d])).toEqual([
      ['a1', { name: 'cart', patch: { items: ['latte', 'mocha'], total: 9.4, note: null } }],
      ['a2', { name: 'cart', patch: { items: ['latte', 'mocha'], total: 9.4 } }],
    ]);
  });

  it('a field that holds null is not sent again while the state is unchanged', async () => {
    let bench: Record<string, unknown> = { lab: null, runs: 1 };
    h = await connectVerified({}, (d) => d.state('bench', () => bench));
    await h.attach(['observe']);
    await h.attach(['observe'], 'a2', 'Two');
    // a1 has read the state; a2 learns it from its first event.
    await h.req('state.get', { name: 'bench' });
    await h.req('sub', { topics: ['state'] });
    await h.req('sub', { topics: ['state'] }, { ag: 'a2' });
    h.d.notify('bench');
    await sleep(5);
    expect(h.events.filter((e) => e.topic === 'state').map((e) => [e.ag, e.d])).toEqual([['a2', { name: 'bench', patch: { lab: null, runs: 1 } }]]);
    h.events.length = 0;
    h.d.notify('bench');
    h.d.notify();
    await sleep(5);
    expect(h.events.filter((e) => e.topic === 'state')).toEqual([]);
    bench = { lab: null, runs: 2 };
    h.d.notify('bench');
    await sleep(5);
    expect(h.events.filter((e) => e.topic === 'state').map((e) => [e.ag, e.d])).toEqual([
      ['a1', { name: 'bench', patch: { runs: 2 } }],
      ['a2', { name: 'bench', patch: { runs: 2 } }],
    ]);
  });
});
