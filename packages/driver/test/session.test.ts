// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_LIMITS, linkPair } from '@reins/core';
import type { Link, Scope } from '@reins/core';
import { createDriver } from '../src/index.js';
import type { ConsentRequest } from '../src/index.js';
import { code, connectVerified, overlay, sleep } from './fake-hub.js';
import type { FakeHub } from './fake-hub.js';

let h: FakeHub | undefined;
afterEach(() => {
  h?.d.disconnect();
  h = undefined;
  document.body.replaceChildren();
});

describe('connection and manifest', () => {
  it('sends a validated manifest in hello and reaches ready', async () => {
    const statuses: string[] = [];
    h = await connectVerified({ policy: 'guarded' }, (d) => {
      d.on('status', (s) => statuses.push(s));
      d.action({ name: 'cart.add', description: 'Add an item', risk: 'safe', params: { type: 'object', properties: { sku: { type: 'string' } }, required: ['sku'] }, returns: 'cart' }, () => ({}));
      d.view({ name: 'chart', description: 'Bar chart' }, () => undefined);
      d.state('cart', () => ({ items: [] }), 'items and totals');
    });
    const hello = h.hello;
    expect(hello.role).toBe('surface');
    expect(hello.name).toBe('Test App');
    // The helper's hub proves the surface key, so the driver counts it as verified.
    expect(hello.auth?.kid).toBe('test-app');
    expect(h.d.hubVerified).toBe(true);
    const m = hello.surface!.manifest;
    expect(m.reins).toBe('0.2');
    expect(m.app).toEqual({ id: 'test-app', name: 'Test App', version: '1.0.0', description: 'A test app' });
    expect(m.actions).toEqual([{ name: 'cart.add', description: 'Add an item', risk: 'safe', params: { type: 'object', properties: { sku: { type: 'string' } }, required: ['sku'] }, returns: 'cart' }]);
    expect(m.views).toEqual([{ name: 'chart', description: 'Bar chart' }]);
    expect(m.state).toEqual([{ name: 'cart', description: 'items and totals' }]);
    expect(m.exposure).toBe('auto');
    expect(m.profile).toBe('guarded');
    expect(hello.surface!.url).toBe(location.href);
    expect(h.d.status).toBe('ready');
    expect(statuses).toEqual(['connecting', 'ready']);
    expect(h.d.manifest).toEqual(m);
    expect(() => h!.d.action({ name: 'late', description: '', risk: 'safe' }, () => 1)).toThrow();
  });

  it('signs hello with the surface key and kid = app id', async () => {
    const [hubLink, surfLink] = linkPair();
    const d = createDriver({ app: { id: 'kiosk-app', name: 'K' }, link: surfLink, key: 'secret-key' });
    const got = new Promise<any>((res) => (hubLink.onmessage = (x) => res(JSON.parse(x as string))));
    hubLink.send(JSON.stringify({ t: 'challenge', v: ['0.1'], nonce: 'n'.repeat(43), hub: { name: 'h', ver: '0' } }));
    void d.connect().catch(() => {});
    const hello = await got;
    expect(hello.auth.kid).toBe('kiosk-app');
    expect(typeof hello.auth.proof).toBe('string');
    d.disconnect();
    expect(d.status).toBe('idle');
  });

  it('rejects connect when the given link fails the handshake, and reports offline', async () => {
    const [hubLink, surfLink] = linkPair();
    const d = createDriver({ app: { id: 'x', name: 'X' }, link: surfLink });
    hubLink.send(JSON.stringify({ t: 'bye', code: 'E_ORIGIN', msg: 'no' }));
    expect(await code(d.connect())).toBe('E_ORIGIN');
    expect(d.status).toBe('offline');
    d.disconnect();
  });

  it('reports url changes with a broadcast evt nav', async () => {
    h = await connectVerified();
    history.pushState({}, '', '/next?x=1');
    window.dispatchEvent(new PopStateEvent('popstate'));
    await sleep(10);
    const nav = h.events.find((e) => e.topic === 'nav');
    expect(nav?.d).toEqual({ url: location.href, title: document.title });
    expect(nav?.ag).toBeUndefined();
  });
});

describe('reconnect and heartbeat', () => {
  /** A WebSocket stand-in whose far end is a linkPair link the test drives as the hub. */
  class FakeWS {
    static made: FakeWS[] = [];
    readyState = 0;
    bufferedAmount = 0;
    binaryType = 'blob';
    onopen: ((e: unknown) => void) | null = null;
    onmessage: ((e: { data: unknown }) => void) | null = null;
    onclose: ((e: unknown) => void) | null = null;
    onerror: ((e: unknown) => void) | null = null;
    hub: Link;
    #me: Link;
    constructor(
      readonly url: string,
      readonly proto: string,
    ) {
      FakeWS.made.push(this);
      [this.hub, this.#me] = linkPair();
      this.#me.onmessage = (d) => this.onmessage?.({ data: d });
      this.#me.onclose = () => {
        this.readyState = 3;
        this.onclose?.({});
      };
      setTimeout(() => {
        this.readyState = 1;
        this.onopen?.({});
      }, 0);
    }
    send(d: string | Uint8Array) {
      this.#me.send(d);
    }
    close() {
      this.#me.close();
    }
  }

  async function handshake(hub: Link, limits = DEFAULT_LIMITS): Promise<void> {
    const hello = new Promise<void>((res) => (hub.onmessage = (d) => JSON.parse(d as string).t === 'hello' && res()));
    hub.send(JSON.stringify({ t: 'challenge', v: ['0.1'], nonce: 'n'.repeat(43), hub: { name: 'h', ver: '0' } }));
    await hello;
    hub.onmessage = null;
    hub.send(JSON.stringify({ t: 'welcome', v: '0.1', session: 's1', role: 'surface', limits }));
  }

  it('opens its own socket with the reins.v1 subprotocol and reconnects with backoff after a drop', async () => {
    const saved = (window as any).WebSocket;
    (window as any).WebSocket = FakeWS;
    FakeWS.made = [];
    const d = createDriver({ app: { id: 'x', name: 'X' }, hub: 'ws://127.0.0.1:7346/' });
    try {
      const connected = d.connect();
      await sleep(5);
      expect(FakeWS.made.length).toBe(1);
      expect([FakeWS.made[0]!.url, FakeWS.made[0]!.proto]).toEqual(['ws://127.0.0.1:7346/', 'reins.v1']);
      await handshake(FakeWS.made[0]!.hub);
      await connected;
      expect(d.status).toBe('ready');
      FakeWS.made[0]!.hub.close();
      await sleep(20);
      expect(d.status).toBe('offline');
      expect(FakeWS.made.length).toBe(1);
      await sleep(900); // first retry after 0.5 s plus jitter
      expect(FakeWS.made.length).toBe(2);
      await handshake(FakeWS.made[1]!.hub);
      await sleep(20);
      expect(d.status).toBe('ready');
    } finally {
      d.disconnect();
      (window as any).WebSocket = saved;
    }
    await sleep(700);
    expect(FakeWS.made.length).toBe(2);
  });

  it('pings an idle hub and drops a silent one', async () => {
    const [hubLink, surfLink] = linkPair();
    const d = createDriver({ app: { id: 'x', name: 'X' }, link: surfLink });
    const connected = d.connect();
    await handshake(hubLink, { ...DEFAULT_LIMITS, heartbeatMs: 300 });
    await connected;
    const seen: string[] = [];
    hubLink.onmessage = (x) => seen.push(JSON.parse(x as string).t); // never answers
    await sleep(1200);
    expect(seen).toContain('ping');
    expect(d.status).toBe('offline');
    d.disconnect();
  });
});

describe('attach', () => {
  it('open: allows without asking and answers scopes and ttl', async () => {
    const consent = vi.fn(async () => true);
    h = await connectVerified({ policy: 'open', consent });
    const r = await h.attach(['nav', 'observe', 'act']);
    expect(r).toEqual({ scopes: ['observe', 'act', 'nav'], ttlMs: 8 * 3_600_000 });
    expect(consent).not.toHaveBeenCalled();
    expect(h.d.status).toBe('controlled');
  });

  it('open with c:1 from the hub asks the person', async () => {
    const consent = vi.fn(async () => true);
    h = await connectVerified({ policy: 'open', consent });
    await h.attach(['observe'], 'a1', 'Claude', 1);
    expect(consent).toHaveBeenCalledTimes(1);
  });

  it('guarded: asks, names agent, scopes and reason; refusal is E_CONSENT', async () => {
    const seen: ConsentRequest[] = [];
    let answer = false;
    h = await connectVerified({ policy: 'guarded', consent: async (r) => (seen.push(r), answer) });
    expect(await code(h.attach(['observe', 'ui']))).toBe('E_CONSENT');
    expect(seen[0]).toEqual({ kind: 'attach', agent: { id: 'a1', name: 'Claude' }, scopes: ['observe', 'ui'], reason: 'help with the order' });
    answer = true;
    // A refusal starts a 2 s cool-off for attach prompts.
    expect(await code(h.attach(['observe', 'ui']))).toBe('E_RATE');
    await sleep(2050);
    expect((await h.attach(['observe', 'ui'])).scopes).toEqual(['observe', 'ui']);
  });

  it('kiosk: caps scopes to the policy; nothing left is E_SCOPE', async () => {
    h = await connectVerified({ policy: 'kiosk' });
    expect((await h.attach(['observe', 'act', 'ui', 'nav', 'cursor'])).scopes).toEqual(['observe', 'act', 'cursor']);
    expect(await code(h.attach(['ui', 'nav'], 'a2'))).toBe('E_SCOPE');
  });

  it('policy attach deny is E_DENIED, also with c:1', async () => {
    h = await connectVerified({ policy: { profile: 'open', attach: 'deny' } });
    expect(await code(h.attach(['observe']))).toBe('E_DENIED');
    expect(await code(h.attach(['observe'], 'a1', 'x', 1))).toBe('E_DENIED');
  });

  it('a throwing or slow consent handler is a refusal', async () => {
    h = await connectVerified({ policy: { profile: 'guarded', consent: { timeoutMs: 50 } }, consent: () => new Promise(() => {}) });
    expect(await code(h.attach(['observe']))).toBe('E_CONSENT');
  });

  it('detach clears the session', async () => {
    h = await connectVerified();
    const detached: any[] = [];
    h.d.on('detach', (e) => detached.push(e));
    await h.attach();
    await h.req('observe');
    expect(await h.req('detach', { why: 'agent' })).toEqual({});
    expect(await code(h.req('observe'))).toBe('E_NOT_ATTACHED');
    expect(detached).toEqual([{ agent: { id: 'a1', name: 'Claude' }, why: 'agent' }]);
    expect(h.d.status).toBe('ready');
  });
});

describe('request checks, in order', () => {
  it('not attached, then scope, then paused, then params', async () => {
    h = await connectVerified();
    expect(await code(h.req('ui.click', { h: 42 }))).toBe('E_NOT_ATTACHED');
    expect(await code(h.req('observe', {}, { ag: undefined as unknown as string }))).toBe('E_NOT_ATTACHED');
    await h.attach(['observe'] as Scope[]);
    expect(await code(h.req('ui.click', { h: 42 }))).toBe('E_SCOPE');
    expect(await code(h.req('observe', {}, { ag: 'a9' }))).toBe('E_NOT_ATTACHED');
    h.d.pause();
    expect(await code(h.req('ui.click', { h: 42 }))).toBe('E_SCOPE');
    await h.attach();
    expect(await code(h.req('ui.click', { h: 42 }))).toBe('E_PAUSED');
    expect(await code(h.req('observe', { since: 'x' }))).toBe('E_BAD_ARGS');
    h.d.resume();
    expect(await code(h.req('ui.click', { h: 42 }))).toBe('E_BAD_ARGS');
    expect(await code(h.req('ui.click', {}))).toBe('E_BAD_ARGS');
    expect(await code(h.req('frobnicate', {}))).toBe('E_UNKNOWN_METHOD');
  });
});

describe('human control', () => {
  it('pause and resume broadcast user events and hold page commands', async () => {
    document.body.innerHTML = '<button>Go</button>';
    h = await connectVerified();
    await h.attach();
    h.d.pause();
    expect(h.d.status).toBe('paused');
    expect(await code(h.req('ui.click', { h: '#x' }))).toBe('E_PAUSED');
    expect(await code(h.req('cursor.set', { visible: true }))).toBe('E_PAUSED');
    const o = await h.req('observe');
    expect(o.paused).toBe(true);
    h.d.resume();
    await sleep(5);
    const users = h.events.filter((e) => e.topic === 'user');
    expect(users.map((e) => [e.d, e.ag])).toEqual([
      [{ kind: 'pause' }, undefined],
      [{ kind: 'resume' }, undefined],
    ]);
    expect(h.d.status).toBe('controlled');
  });

  it('stop revokes every grant with evt grant and drops sessions at once', async () => {
    h = await connectVerified();
    await h.attach(undefined, 'a1');
    await h.attach(undefined, 'a2', 'Other');
    h.d.stop();
    expect(h.d.status).toBe('ready');
    expect(await code(h.req('observe', {}, { ag: 'a1' }))).toBe('E_NOT_ATTACHED');
    expect(await code(h.req('observe', {}, { ag: 'a2' }))).toBe('E_NOT_ATTACHED');
    const grants = h.events.filter((e) => e.topic === 'grant');
    expect(grants.map((e) => [e.d, e.ag])).toEqual([
      [{ kind: 'revoked' }, 'a1'],
      [{ kind: 'revoked' }, 'a2'],
    ]);
  });

  it('shows the indicator naming the agent with Pause and Stop; untrusted clicks do nothing', async () => {
    h = await connectVerified({ policy: 'open' });
    const { root } = overlay();
    const pill = root.querySelector('.pill') as HTMLElement;
    expect(pill.hidden).toBe(true);
    await h.attach(undefined, 'a1', 'Claude <b>x</b>');
    expect(pill.hidden).toBe(false);
    expect(pill.textContent).toContain('AI connected: “Claude <b>x</b>” (a1)');
    expect(pill.querySelector('b')).toBeNull();
    // The controls are Pause and Stop; the indicator's own text is the button that opens the panel.
    const buttons = Array.from(pill.querySelectorAll('.ctrls button')).map((b) => b.textContent);
    expect(buttons).toEqual(['Pause', 'Stop']);
    (pill.querySelector('.ctrls button') as HTMLButtonElement).click();
    expect(h.d.status).toBe('controlled');
    h.d.pause();
    expect(pill.querySelector('.ctrls button')!.textContent).toBe('Resume');
  });

  it('kiosk shows Pause only', async () => {
    h = await connectVerified({ policy: 'kiosk' });
    await h.attach(['observe']);
    const buttons = Array.from(overlay().root.querySelectorAll('.pill button')).map((b) => b.textContent);
    expect(buttons).toEqual(['Pause']);
  });

  it('disconnect removes the overlay and stops everything', async () => {
    h = await connectVerified();
    await h.attach();
    expect(overlay().host).toBeTruthy();
    h.d.disconnect();
    expect(overlay().host).toBeUndefined();
    expect(h.d.status).toBe('idle');
    h = undefined;
  });
});

describe('built-in consent prompt', () => {
  it('ignores untrusted clicks and keys, and denies on timeout', async () => {
    // Without a waiting list (`waitMs: 0`) a prompt nobody answers is a refusal, as in 0.1.
    h = await connectVerified({ policy: { profile: 'guarded', consent: { timeoutMs: 3000, waitMs: 0 } } });
    const p = code(h.attach(['observe', 'act']));
    await sleep(20);
    const { root } = overlay();
    const card = root.querySelector('.card') as HTMLElement;
    expect(card).toBeTruthy();
    expect(card.textContent).toContain('“Claude” (a1) wants to control this page');
    expect(card.textContent).toContain('See what is on this page');
    expect(card.textContent).toContain('help with the order');
    const allow = Array.from(card.querySelectorAll('button')).find((b) => b.textContent === 'Allow')!;
    // Past the 500 ms arming delay, so only the trusted-event check can be what ignores them.
    // Wait for the armed state itself: a busy machine fires the arming timer late.
    for (let i = 0; i < 100 && allow.classList.contains('wait'); i++) await sleep(20);
    expect(allow.classList.contains('wait')).toBe(false);
    allow.click();
    allow.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    card.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await sleep(50);
    expect(root.querySelector('.card')).toBeTruthy();
    expect(await p).toBe('E_CONSENT');
    expect(root.querySelector('.card')).toBeNull();
  });

  it('arms Allow once its delay has run, even when the timer fires before the clock says so', async () => {
    h = await connectVerified({ policy: { profile: 'guarded', consent: { timeoutMs: 5000 } } });
    const p = code(h.attach(['observe']));
    await sleep(20);
    const allow = Array.from(overlay().root.querySelectorAll('.card button')).find((b) => b.textContent === 'Allow')!;
    expect(allow.classList.contains('wait')).toBe(true);
    // A timer may fire a moment before Date.now() reaches the time it was set for. Hold the
    // clock still, as the extreme case: the arming timer runs, the clock has not moved.
    const spy = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      await sleep(700);
      expect(allow.classList.contains('wait')).toBe(false);
      expect(allow.hasAttribute('aria-disabled')).toBe(false);
    } finally {
      spy.mockRestore();
    }
    h.d.disconnect();
    expect(await p).toBe('E_GONE');
  });

  it('queues prompts one at a time and refuses them when the agent detaches', async () => {
    h = await connectVerified({ policy: { profile: 'guarded', consent: { timeoutMs: 5000 } } });
    const p1 = code(h.attach(['observe'], 'a1'));
    const p2 = code(h.attach(['observe'], 'a2', 'Second'));
    await sleep(20);
    const { root } = overlay();
    expect(root.querySelectorAll('.card').length).toBe(1);
    expect(root.querySelector('.card')!.textContent).toContain('1 more waiting');
    // The hub abandons a1's attach: its prompt is refused and, after a short "Request
    // withdrawn" notice without an Allow button, the next one shows.
    await h.req('detach', { why: 'agent' }, { ag: 'a1' });
    expect(await p1).toBe('E_CONSENT');
    expect(root.querySelector('.card')!.textContent).toContain('Request withdrawn');
    await sleep(1600);
    expect(root.querySelector('.card')!.textContent).toContain('“Second” (a2) wants to control this page');
    h.d.disconnect();
    expect(await p2).toBe('E_GONE');
    expect(root.querySelector('.card')).toBeNull();
    h = undefined;
  });
});
