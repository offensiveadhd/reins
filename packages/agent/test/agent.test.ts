import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PTR_FLAG_DROPPABLE, PTR_FLAG_END, PTR_INITIAL_CREDIT, PTR_MAX_POINTS, ReinsError, applyOps, decodePointer } from '@reins/core';
import type { Observation, TreeOp, UiNode } from '@reins/core';
import { connect, printable } from '../src/index.js';
import type { ReinsClient, SurfaceHandle } from '../src/index.js';
import { FakeHub, KEY, defaultRespond, manifest, surfaceInfo, tick } from './fakehub.js';
import type { FakeOptions } from './fakehub.js';

async function setup(o: FakeOptions = {}): Promise<{ hub: FakeHub; client: ReinsClient }> {
  const hub = new FakeHub(o);
  const client = await connect({ link: hub.link, key: KEY, name: 'tester' });
  await hub.ready;
  return { hub, client };
}

async function attached(o: FakeOptions = {}, scopes?: any[]): Promise<{ hub: FakeHub; client: ReinsClient; h: SurfaceHandle }> {
  const r = await setup(o);
  const h = await r.client.attach('s1', scopes ? { scopes } : {});
  return { ...r, h };
}

const node = (h: string, role = 'button', name?: string, p?: string): UiNode => ({ h, role, ...(name !== undefined && { name }), ...(p !== undefined && { p }) });

describe('connect', () => {
  it('authenticates with the right key and exposes the session', async () => {
    const { hub, client } = await setup();
    expect(client.session).toBe('a1');
    expect(hub.helloSeen).toMatchObject({ role: 'agent', name: 'tester', auth: { kid: 'default' } });
    expect(JSON.stringify(hub.helloSeen)).not.toContain(KEY);
    client.close();
  });

  it('fails with E_AUTH on a wrong key', async () => {
    const hub = new FakeHub();
    const err = await connect({ link: hub.link, key: 'wrong-key' }).catch((e) => e);
    expect(err).toBeInstanceOf(ReinsError);
    expect(err.code).toBe('E_AUTH');
    expect(err.message).not.toContain('wrong-key');
  });

  it('rejects a hub that proves with another key', async () => {
    const hub = new FakeHub({ hubKey: 'squatter-key' });
    const err = await connect({ link: hub.link, key: KEY }).catch((e) => e);
    expect(err).toBeInstanceOf(ReinsError);
    expect(err.code).toBe('E_AUTH');
  });

  it('uses the kid and name options', async () => {
    const hub = new FakeHub();
    // the fake derives the proof from the kid the agent sent, so any kid works
    const c = await connect({ link: hub.link, key: KEY, kid: 'ci', name: 'bot' });
    expect(hub.helloSeen).toMatchObject({ name: 'bot', auth: { kid: 'ci' } });
    c.close();
  });

  it('defaults the name to reins-agent', async () => {
    const hub = new FakeHub();
    await connect({ link: hub.link, key: KEY });
    expect(hub.helloSeen?.name).toBe('reins-agent');
  });

  it('fails without any key', async () => {
    const saved = { t: process.env['REINS_TOKEN'], f: process.env['REINS_TOKEN_FILE'] };
    delete process.env['REINS_TOKEN'];
    delete process.env['REINS_TOKEN_FILE'];
    const cwd = process.cwd();
    const dir = mkdtempSync(join(tmpdir(), 'reins-nokey-'));
    try {
      process.chdir(dir);
      const hub = new FakeHub();
      await expect(connect({ link: hub.link })).rejects.toMatchObject({ code: 'E_AUTH' });
    } finally {
      process.chdir(cwd);
      rmSync(dir, { recursive: true, force: true });
      if (saved.t !== undefined) process.env['REINS_TOKEN'] = saved.t;
      if (saved.f !== undefined) process.env['REINS_TOKEN_FILE'] = saved.f;
    }
  });

  it('reads the key from REINS_TOKEN_FILE (Node), trimmed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reins-key-'));
    const saved = { t: process.env['REINS_TOKEN'], f: process.env['REINS_TOKEN_FILE'] };
    try {
      const file = join(dir, 'token');
      writeFileSync(file, `  ${KEY}\n`);
      delete process.env['REINS_TOKEN'];
      process.env['REINS_TOKEN_FILE'] = file;
      const hub = new FakeHub();
      const c = await connect({ link: hub.link });
      expect(c.session).toBe('a1');
      // REINS_TOKEN wins over the file
      process.env['REINS_TOKEN'] = 'not-the-key';
      const hub2 = new FakeHub();
      await expect(connect({ link: hub2.link })).rejects.toMatchObject({ code: 'E_AUTH' });
    } finally {
      for (const [k, v] of [['REINS_TOKEN', saved.t], ['REINS_TOKEN_FILE', saved.f]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('client', () => {
  it('info and surfaces', async () => {
    const { hub, client } = await setup();
    expect(await client.info()).toMatchObject({ name: 'fake', profile: 'open' });
    const list = await client.surfaces();
    expect(list.map((s) => s.s)).toEqual(['s1', 's2']);
    expect(hub.methods()).toEqual(['hub.info', 'surfaces.list']);
  });

  it('ping returns a round trip time', async () => {
    const { client } = await setup();
    expect(await client.ping()).toBeGreaterThanOrEqual(0);
  });

  it('attach returns a handle with manifest, grant and a card', async () => {
    const { hub, h } = await attached();
    expect(h.info.s).toBe('s1');
    expect(h.manifest.app.name).toBe('Brew Kiosk');
    expect(h.grant.id).toBe('g1');
    const card = h.card();
    expect(card).toContain('Brew Kiosk');
    expect(card).toContain('cart.add(');
    expect(card).toContain('scopes observe act cursor show');
    expect(hub.last('surface.attach')?.p).toEqual({ s: 's1', scopes: ['observe', 'act', 'cursor', 'show'] });
  });

  it('attach sends given scopes in canonical order and the reason', async () => {
    const { hub, client } = await setup();
    await client.attach('s1', { scopes: ['show', 'ui', 'observe'], reason: 'demo' });
    expect(hub.last('surface.attach')?.p).toEqual({ s: 's1', scopes: ['observe', 'ui', 'show'], reason: 'demo' });
  });

  it('attach waits for a slow consent prompt', async () => {
    const { client } = await setup({
      limits: { reqTimeoutMs: 30, consentTimeoutMs: 400 },
      respond: async (m, p) => {
        if (m === 'surface.attach') await tick(120);
        return defaultRespond(m, p);
      },
    });
    const h = await client.attach('s1');
    expect(h.attached).toBe(true);
    // an ordinary request still uses the short timeout
    const slow = await setup({ limits: { reqTimeoutMs: 30 }, respond: () => new Promise(() => {}) });
    await expect(slow.client.surfaces()).rejects.toMatchObject({ code: 'E_TIMEOUT' });
  });

  it('attach and act outwait the hub, so the hub decides how a slow prompt ends', async () => {
    // The hub gives a surface reqTimeoutMs + consentTimeoutMs, then answers E_TIMEOUT itself.
    // An agent that waited exactly as long would always give up a moment before that answer.
    const limits = { reqTimeoutMs: 150, consentTimeoutMs: 150 };
    const hubWait = limits.reqTimeoutMs + limits.consentTimeoutMs;
    const { client } = await setup({
      limits,
      respond: async (m, p) => {
        if (m === 'surface.attach' && p.s === 's2') {
          await tick(hubWait + 30);
          throw new ReinsError('E_TIMEOUT', 'attach timed out');
        }
        if (m === 'act') {
          // A consent timer that fired late on the page (a hidden tab), still inside the hub's wait.
          await tick(hubWait + 30);
          throw new ReinsError('E_CONSENT', 'the user declined');
        }
        return defaultRespond(m, p);
      },
    });
    await expect(client.attach('s2')).rejects.toMatchObject({ code: 'E_TIMEOUT', message: 'attach timed out' });
    const h = await client.attach('s1');
    await expect(h.act('cart.add', { sku: 'latte' })).rejects.toMatchObject({ code: 'E_CONSENT' });
    expect(client.consentTimeoutMs).toBe(hubWait + limits.reqTimeoutMs);
  });

  it('client.on("surface") receives surface events', async () => {
    const { hub, client } = await setup();
    const seen: any[] = [];
    const off = client.on('surface', (e) => seen.push(e));
    hub.event('surface', { kind: 'added', surface: surfaceInfo('s3') }, 's3');
    await tick(5);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ kind: 'added', surface: { s: 's3' } });
    off();
    hub.event('surface', { kind: 'changed', surface: surfaceInfo('s3') }, 's3');
    await tick(5);
    expect(seen).toHaveLength(1);
  });

  it('close sends bye, emits close and rejects pending calls', async () => {
    const { hub, client } = await setup({ respond: () => new Promise(() => {}) });
    let closed: any;
    client.on('close', (e) => (closed = e));
    const pending = client.surfaces();
    const pending2 = client.info();
    await tick(5);
    client.close();
    await expect(pending).rejects.toMatchObject({ code: 'E_GONE' });
    await expect(pending2).rejects.toMatchObject({ code: 'E_GONE' });
    await expect(client.info()).rejects.toMatchObject({ code: 'E_GONE' });
    expect(closed).toMatchObject({ code: 'OK' });
    await tick(5);
    expect(hub.peer.closed).toBe(true);
  });

  it('a hub close is reported', async () => {
    const { hub, client } = await setup();
    let closed: any;
    client.on('close', (e) => (closed = e));
    hub.peer.bye('OK');
    await tick(10);
    expect(closed).toMatchObject({ code: 'OK' });
  });

});

describe('heartbeat', () => {
  it('pings after heartbeatMs of silence and stays up while the hub answers', async () => {
    const { hub, client } = await setup({ limits: { heartbeatMs: 40, reqTimeoutMs: 40 } });
    const spy = hub.spy();
    let closed = false;
    client.on('close', () => (closed = true));
    await tick(150);
    expect(spy.pings).toBeGreaterThanOrEqual(1);
    expect(closed).toBe(false);
  });

  it('closes when the ping fails', async () => {
    const { hub, client } = await setup({ limits: { heartbeatMs: 40, reqTimeoutMs: 40 } });
    const spy = hub.spy();
    spy.mute = true;
    let closed: any;
    client.on('close', (e) => (closed = e));
    await tick(250);
    expect(spy.pings).toBeGreaterThanOrEqual(1);
    expect(closed).toBeDefined();
    await expect(client.info()).rejects.toMatchObject({ code: 'E_GONE' });
  });
});

describe('surface handle: observe', () => {
  const tree1: UiNode[] = [node('e1', 'heading', 'Brew'), node('e2', 'button', 'Latte', 'e1'), node('e3', 'button', 'Mocha')];
  const obs = (extra: Partial<Observation>): Observation => ({ rev: 1, url: 'http://localhost:5173/', title: 'Brew', vp: [1280, 720], ...extra });

  it('full then delta with since, updating the local tree', async () => {
    let n = 0;
    const ops: TreeOp[] = [{ op: 'set', n: { h: 'e2', role: 'button', name: 'Latte 4.50', p: 'e1' } }, { op: 'del', h: 'e3' }, { op: 'set', n: node('e4', 'textbox', 'Name') }];
    const { hub, h } = await attached({
      respond: (m, p) => {
        if (m !== 'observe') return defaultRespond(m, p);
        n++;
        return n === 1 ? obs({ rev: 1, nodes: tree1 }) : obs({ rev: 2, base: 1, ops });
      },
    });
    expect(h.nodes).toEqual([]);
    const a = await h.observe();
    expect(a.nodes).toEqual(tree1);
    expect(h.nodes).toEqual(tree1);
    expect(hub.last('observe')?.p).toEqual({ s: 's1' });

    const b = await h.observe();
    expect(hub.received.filter((r) => r.m === 'observe')[1]?.p).toEqual({ s: 's1', since: 1 });
    expect(b.ops).toEqual(ops);
    expect(h.nodes).toEqual(applyOps(tree1, ops));
    expect(h.nodes.find((x) => x.h === 'e2')?.name).toBe('Latte 4.50');
    expect(h.nodes.some((x) => x.h === 'e3')).toBe(false);
  });

  it('full: true forces a snapshot and boxes is sent', async () => {
    const { hub, h } = await attached({
      respond: (m, p) => (m === 'observe' ? obs({ rev: 5, nodes: tree1 }) : defaultRespond(m, p)),
    });
    await h.observe();
    await h.observe({ full: true });
    await h.observe({ boxes: true });
    const calls = hub.received.filter((r) => r.m === 'observe').map((r) => r.p);
    expect(calls[0]).toEqual({ s: 's1' });
    expect(calls[1]).toEqual({ s: 's1' });
    // a changed boxes flag cannot be served by a delta
    expect(calls[2]).toEqual({ s: 's1', boxes: true });
    await h.observe({ boxes: true });
    expect(hub.received.filter((r) => r.m === 'observe')[3]?.p).toEqual({ s: 's1', since: 5, boxes: true });
  });

  it('asks for a snapshot when a delta does not apply to the known revision', async () => {
    let n = 0;
    const { hub, h } = await attached({
      respond: (m, p) => {
        if (m !== 'observe') return defaultRespond(m, p);
        n++;
        if (n === 1) return obs({ rev: 1, nodes: tree1 });
        if (n === 2) return obs({ rev: 9, base: 7, ops: [] });
        return obs({ rev: 9, nodes: [node('e9', 'link', 'Home')] });
      },
    });
    await h.observe();
    const o = await h.observe();
    expect(o.nodes).toEqual([node('e9', 'link', 'Home')]);
    expect(hub.received.filter((r) => r.m === 'observe')).toHaveLength(3);
    expect(hub.received.filter((r) => r.m === 'observe')[2]?.p).toEqual({ s: 's1' });
  });

  it('observeText renders the header, the tree and then the delta', async () => {
    let n = 0;
    const { h } = await attached({
      respond: (m, p) => {
        if (m !== 'observe') return defaultRespond(m, p);
        n++;
        return n === 1
          ? obs({ rev: 1, nodes: tree1 })
          : obs({ rev: 2, base: 1, ops: [{ op: 'set', n: node('e4', 'link', 'Cart') }, { op: 'set', n: { h: 'e2', role: 'button', name: 'Latte 5', p: 'e1' } }, { op: 'del', h: 'e3' }] });
      },
    });
    const t1 = await h.observeText();
    expect(t1).toBe('# rev 1 | url http://localhost:5173/ | title "Brew" | vp 1280x720\ne1 heading "Brew"\n e2 button "Latte"\ne3 button "Mocha"');
    const t2 = await h.observeText();
    expect(t2.split('\n')[0]).toBe('# rev 2 | since 1 | url http://localhost:5173/ | title "Brew" | vp 1280x720');
    expect(t2).toContain('+ e4 link "Cart"');
    expect(t2).toContain('~ e2 button "Latte 5"');
    expect(t2).toContain('- e3');
  });

  it('concurrent observes are applied in order', async () => {
    let n = 0;
    const { hub, h } = await attached({
      respond: async (m, p) => {
        if (m !== 'observe') return defaultRespond(m, p);
        const i = ++n;
        await tick(i === 1 ? 20 : 0);
        return i === 1 ? obs({ rev: 1, nodes: tree1 }) : obs({ rev: 2, base: 1, ops: [{ op: 'del', h: 'e3' }] });
      },
    });
    await Promise.all([h.observe(), h.observe()]);
    expect(hub.received.filter((r) => r.m === 'observe')[1]?.p).toEqual({ s: 's1', since: 1 });
    expect(h.nodes.map((x) => x.h)).toEqual(['e1', 'e2']);
  });
});

describe('surface handle: commands', () => {
  it('maps every command to its method and params', async () => {
    const { hub, h } = await attached();
    expect(await h.read('e1', 100)).toBe('hello');
    expect(await h.read()).toBe('hello');
    expect(await h.state('cart')).toEqual({ cart: { items: [] } });
    expect(await h.act('cart.add', { sku: 'latte', qty: 2 })).toEqual({ total: 4.5 });
    expect(await h.act('order.noargs')).toEqual({ total: 4.5 });
    await h.click('e2');
    await h.type('e3', 'Dana', { clear: true, enter: true });
    await h.type('e3', 'x');
    await h.select('e5', 'mocha');
    await h.scroll({ dy: 200 });
    await h.scroll({ h: 'e1', to: 'view' });
    await h.key('Enter', 'e3');
    await h.key('Escape');
    expect(await h.cursor.move('#cart.checkout', { ms: 300, wait: false })).toEqual({ x: 10, y: 20 });
    expect(await h.cursor.move({ x: 5, y: 6 })).toEqual({ x: 10, y: 20 });
    await h.cursor.show('Claude', '#ff0000');
    await h.cursor.hide();
    await h.show.toast('Hi', 'ok', 2000);
    await h.show.toast('Plain');
    await h.show.highlight('e2', 'here', 900);
    expect(await h.show.view('chart', { title: 't' })).toBe('drawn');
    await h.show.clear();
    await h.go('/menu');
    await h.subscribe(['ui', 'state']);

    const got = hub.received.map((r) => [r.m, r.p]);
    expect(got).toEqual([
      ['surface.attach', { s: 's1', scopes: ['observe', 'act', 'cursor', 'show'] }],
      ['read', { s: 's1', h: 'e1', max: 100 }],
      ['read', { s: 's1' }],
      ['state.get', { s: 's1', name: 'cart' }],
      ['act', { s: 's1', a: 'cart.add', args: { sku: 'latte', qty: 2 } }],
      ['act', { s: 's1', a: 'order.noargs' }],
      ['ui.click', { s: 's1', h: 'e2' }],
      ['ui.type', { s: 's1', h: 'e3', text: 'Dana', clear: true, enter: true }],
      ['ui.type', { s: 's1', h: 'e3', text: 'x' }],
      ['ui.select', { s: 's1', h: 'e5', value: 'mocha' }],
      ['ui.scroll', { s: 's1', dy: 200 }],
      ['ui.scroll', { s: 's1', h: 'e1', to: 'view' }],
      ['ui.key', { s: 's1', key: 'Enter', h: 'e3' }],
      ['ui.key', { s: 's1', key: 'Escape' }],
      ['cursor.move', { s: 's1', to: '#cart.checkout', ms: 300, wait: false }],
      ['cursor.move', { s: 's1', to: { x: 5, y: 6 } }],
      ['cursor.set', { s: 's1', visible: true, label: 'Claude', color: '#ff0000' }],
      ['cursor.set', { s: 's1', visible: false }],
      ['show.toast', { s: 's1', text: 'Hi', kind: 'ok', ms: 2000 }],
      ['show.toast', { s: 's1', text: 'Plain' }],
      ['show.highlight', { s: 's1', h: 'e2', label: 'here', ms: 900 }],
      ['show.view', { s: 's1', view: 'chart', data: { title: 't' } }],
      ['show.clear', { s: 's1' }],
      ['nav.go', { s: 's1', url: '/menu' }],
      ['sub', { s: 's1', topics: ['ui', 'state'] }],
    ]);
  });

  it('hub errors arrive as ReinsError with the wire code', async () => {
    const { h } = await attached({
      respond: (m, p) => {
        if (m === 'act') throw new ReinsError('E_DENIED', 'policy says no', { why: 'x' });
        if (m === 'ui.click') throw new ReinsError('E_NO_TARGET', 'no such element');
        if (m === 'read') throw new ReinsError('E_SCOPE', 'needs observe');
        if (m === 'cursor.move') throw new Error('boom with C:\\secret\\path');
        return defaultRespond(m, p);
      },
    });
    const e1 = await h.act('order.refund').catch((e) => e);
    expect(e1).toBeInstanceOf(ReinsError);
    expect(e1).toMatchObject({ code: 'E_DENIED', message: 'policy says no', data: { why: 'x' } });
    await expect(h.click('e9')).rejects.toMatchObject({ code: 'E_NO_TARGET' });
    await expect(h.read()).rejects.toMatchObject({ code: 'E_SCOPE' });
    const e4 = await h.cursor.move('e1').catch((e) => e);
    expect(e4.code).toBe('E_INTERNAL');
    expect(e4.message).not.toMatch(/secret/);
    expect(h.attached).toBe(true);
  });

  it('an attach error from the hub is a ReinsError', async () => {
    const { client } = await setup({
      respond: (m, p) => {
        if (m === 'surface.attach') throw new ReinsError('E_CONSENT', 'user declined');
        return defaultRespond(m, p);
      },
    });
    await expect(client.attach('s1')).rejects.toMatchObject({ code: 'E_CONSENT' });
  });

  it('detach sends surface.detach and later calls fail without a request', async () => {
    const { hub, h } = await attached();
    await h.detach();
    expect(hub.last('surface.detach')?.p).toEqual({ s: 's1' });
    const before = hub.received.length;
    await expect(h.click('e1')).rejects.toMatchObject({ code: 'E_NOT_ATTACHED' });
    await h.detach();
    await tick(5);
    expect(hub.received.length).toBe(before);
  });
});

describe('surface handle: preview', () => {
  const marked = { ...manifest, actions: [{ ...manifest.actions[0]!, preview: true as const }, { name: 'cart.clear', description: 'Empty it.', risk: 'safe' as const }] };
  const respond = (answer: unknown) => (m: string, p: Record<string, any>) => {
    if (m === 'surface.attach') return { ...(defaultRespond(m, p) as object), manifest: marked };
    if (m === 'act.preview') return answer;
    return defaultRespond(m, p);
  };

  it('asks with act.preview and returns the preview, rebuilt from its checked fields', async () => {
    const { hub, client, h } = await attached({ respond: respond({ preview: { summary: 'Adds a latte', changes: [{ label: 'Items', from: '0', to: '1', later: 1 }], more: 'x' }, rev: 2 }) });
    expect(await h.preview('cart.add', { sku: 'latte' })).toEqual({ summary: 'Adds a latte', changes: [{ label: 'Items', from: '0', to: '1' }] });
    expect(hub.last('act.preview')!.p).toEqual({ s: 's1', a: 'cart.add', args: { sku: 'latte' } });
    expect(hub.methods()).not.toContain('act');
    client.close();
  });

  it('refuses an action the manifest does not mark, without sending anything', async () => {
    const { hub, client, h } = await attached({ respond: respond({}) });
    for (const a of ['cart.clear', 'no.such']) await expect(h.preview(a)).rejects.toMatchObject({ code: 'E_BAD_ARGS' });
    expect(hub.methods()).not.toContain('act.preview');
    client.close();
  });

  it('an answer that is no preview is E_INTERNAL', async () => {
    const { client, h } = await attached({ respond: respond({ preview: { changes: [{ to: 'x' }] }, rev: 2 }) });
    await expect(h.preview('cart.add')).rejects.toMatchObject({ code: 'E_INTERNAL' });
    client.close();
  });
});

describe('surface handle: undo', () => {
  it('act returns what it always did and tells onUndo first; an answer without a well-shaped undo tells nothing', async () => {
    let undo: unknown = { id: 'u1', ms: 30_000, more: 1 };
    const { client, h } = await attached({ respond: (m, p) => (m === 'act' ? { result: { ok: 1 }, rev: 2, undo } : defaultRespond(m, p)) });
    const told: unknown[] = [];
    const onUndo = (u: unknown) => void told.push(u);
    expect(await h.act('cart.add', { sku: 'latte' }, { onUndo })).toEqual({ ok: 1 });
    expect(told).toEqual([{ id: 'u1', ms: 30_000 }]);
    expect(await h.act('cart.add', { sku: 'latte' })).toEqual({ ok: 1 });
    for (undo of [undefined, 7, { id: '', ms: 1 }, { id: 'u1', ms: 1e9 }]) await h.act('cart.add', { sku: 'latte' }, { onUndo });
    expect(told).toHaveLength(1);
    client.close();
  });

  it("on('undo') gets the action and the id, and nothing malformed", async () => {
    const { hub, client, h } = await attached();
    const got: unknown[] = [];
    h.on('undo', (e) => got.push(e));
    hub.event('user', { kind: 'undo', a: 'cart.add' }, 's1');
    hub.event('user', { kind: 'undo', a: 'cart.add', id: 'u1', more: 1 }, 's1');
    await tick(20);
    expect(got).toEqual([{ action: 'cart.add', id: 'u1' }]);
    client.close();
  });
});

describe('surface handle: a grant that a tripwire ended', () => {
  it('ends the handle, passes the reason on, and gives it to a call that waits', async () => {
    const { hub, client, h } = await attached({ respond: (m, p) => {
      if (m === 'act') throw new ReinsError('E_WAITING', 'waits', { tk: 'T1', ms: 60_000 });
      return defaultRespond(m, p);
    } });
    const got: unknown[] = [];
    h.on('grant', (d) => got.push(d));
    const waits = h.act('cart.add', { sku: 'latte' }, { wait: 30_000 }).then(() => 'ran', (e: Error) => e.message);
    await tick(30);
    hub.event('grant', { kind: 'revoked', why: 'tripwire' }, 's1');
    expect(await waits).toBe('the surface is not attached (tripwire)');
    expect(h.attached).toBe(false);
    expect(got).toEqual([{ kind: 'revoked', why: 'tripwire' }]);
    client.close();
  });
});

describe('surface handle: events', () => {
  it('delivers events to listeners of their own surface only', async () => {
    const { hub, client } = await setup();
    const h1 = await client.attach('s1');
    const h2 = await client.attach('s2');
    const a: any[] = [];
    const b: any[] = [];
    const offA = h1.on('ui', (d) => a.push(d));
    h2.on('ui', (d) => b.push(d));
    h1.on('state', (d) => a.push(['state', d]));
    hub.event('ui', { rev: 4 }, 's1');
    hub.event('ui', { rev: 9 }, 's2');
    hub.event('state', { name: 'cart', patch: { n: 1 } }, 's1');
    hub.event('ui', { rev: 5 }); // no surface: nobody
    await tick(10);
    expect(a).toEqual([{ rev: 4 }, ['state', { name: 'cart', patch: { n: 1 } }]]);
    expect(b).toEqual([{ rev: 9 }]);
    offA();
    hub.event('ui', { rev: 6 }, 's1');
    await tick(10);
    expect(a).toHaveLength(2);
  });

  it('a throwing listener does not stop the others', async () => {
    const { hub, h } = await attached();
    const seen: any[] = [];
    h.on('user', () => {
      throw new Error('x');
    });
    h.on('user', (d) => seen.push(d));
    hub.event('user', { kind: 'pause' }, 's1');
    await tick(10);
    expect(seen).toEqual([{ kind: 'pause' }]);
  });

  it('a revoked grant detaches the handle, notifies listeners, and later calls send nothing', async () => {
    const { hub, h } = await attached();
    const seen: any[] = [];
    h.on('grant', (d) => seen.push(d));
    hub.event('grant', { kind: 'revoked' }, 's1');
    await tick(10);
    expect(seen).toEqual([{ kind: 'revoked' }]);
    expect(h.attached).toBe(false);
    const before = hub.received.length;
    for (const call of [() => h.observe(), () => h.act('x'), () => h.click('e1'), () => h.read(), () => h.cursor.move('e1'), () => h.show.toast('x'), () => h.pointer(), () => h.subscribe(['ui'])]) {
      await expect(call()).rejects.toMatchObject({ code: 'E_NOT_ATTACHED' });
    }
    expect(hub.received.length).toBe(before);
  });

  it('an expired grant also detaches', async () => {
    const { hub, h } = await attached();
    hub.event('grant', { kind: 'expired' }, 's1');
    await tick(10);
    await expect(h.state()).rejects.toMatchObject({ code: 'E_NOT_ATTACHED' });
  });

  it('a scopes event keeps grant.scopes current and does not end the handle; the card follows', async () => {
    const { hub, h } = await attached({}, ['observe', 'act', 'ui']);
    const seen: any[] = [];
    h.on('grant', (d) => seen.push(d));
    expect(h.grant.scopes).toEqual(['observe', 'act', 'ui']);
    // The events cross a socket: wait for each to arrive, not for a fixed time.
    const arrived = async (n: number) => {
      for (let i = 0; i < 100 && seen.length < n; i++) await tick(5);
    };
    hub.event('grant', { kind: 'scopes', scopes: ['ui', 'observe', 'bogus', 7] }, 's1');
    await arrived(1);
    expect(h.attached).toBe(true);
    expect(h.grant.scopes).toEqual(['observe', 'ui']);
    expect(h.card()).toContain('scopes observe ui');
    hub.event('grant', { kind: 'scopes', scopes: [] }, 's1');
    await arrived(2);
    expect(h.grant.scopes).toEqual([]);
    expect(h.attached).toBe(true);
    // A malformed list changes nothing; a kind this SDK does not know ends nothing.
    hub.event('grant', { kind: 'scopes', scopes: 'observe' }, 's1');
    hub.event('grant', { kind: 'frozen' }, 's1');
    await arrived(4);
    expect([h.grant.scopes, h.attached]).toEqual([[], true]);
    expect(seen.map((d) => d.kind)).toEqual(['scopes', 'scopes', 'scopes', 'frozen']);
  });

  it('exposes the level and the rules the person last set, and delivers the events', async () => {
    const { hub, client } = await setup();
    const h1 = await client.attach('s1');
    const h2 = await client.attach('s2');
    const seen: any[] = [];
    h1.on('user', (d) => seen.push(d));
    expect([h1.level, h1.rules]).toEqual(['ask', {}]);
    hub.event('user', { kind: 'level', level: 'auto' }, 's1');
    hub.event('user', { kind: 'rule', a: 'cart.add', d: 'deny' }, 's1');
    hub.event('user', { kind: 'rule', a: 'order.submit', d: 'allow' }, 's1');
    hub.event('user', { kind: 'pause' }, 's1');
    // The events cross a socket: wait for the last of them, not for a fixed time.
    for (let i = 0; i < 100 && seen.length < 4; i++) await tick(5);
    expect(h1.level).toBe('auto');
    expect(h1.rules).toEqual({ 'cart.add': 'deny', 'order.submit': 'allow' });
    expect([h2.level, h2.rules]).toEqual(['ask', {}]);
    hub.event('user', { kind: 'rule', a: 'cart.add', d: null }, 's1');
    hub.event('user', { kind: 'level', level: 'root' }, 's1');
    hub.event('user', { kind: 'rule', a: 'order.submit', d: 'maybe' }, 's1');
    hub.event('user', { kind: 'level' }, 's1');
    for (let i = 0; i < 100 && seen.length < 8; i++) await tick(5);
    expect(h1.level).toBe('auto');
    expect(h1.rules).toEqual({ 'order.submit': 'allow' });
    expect(seen).toHaveLength(8);
    // Nothing in the SDK sets a level: these are read-only.
    expect(() => ((h1 as any).level = 'bypass')).toThrow();
    expect(h1.level).toBe('auto');
    // A new grant starts at ask.
    const again = await client.attach('s1');
    expect([again.level, again.rules]).toEqual(['ask', {}]);
  });

  it('a surface reported gone detaches the handle and is emitted', async () => {
    const { hub, client } = await setup();
    const h1 = await client.attach('s1');
    const h2 = await client.attach('s2');
    const seen: any[] = [];
    h1.on('surface', (d) => seen.push(d));
    hub.event('surface', { kind: 'gone', surface: surfaceInfo('s1') }, 's1');
    await tick(10);
    expect(seen).toHaveLength(1);
    expect(seen[0].kind).toBe('gone');
    const before = hub.received.length;
    await expect(h1.click('e1')).rejects.toMatchObject({ code: 'E_NOT_ATTACHED' });
    expect(hub.received.length).toBe(before);
    await h2.click('e1');
    expect(hub.received.length).toBe(before + 1);
  });

  it('a hub E_NOT_ATTACHED answer detaches the handle', async () => {
    const { hub, h } = await attached({
      respond: (m, p) => {
        if (m === 'ui.click') throw new ReinsError('E_NOT_ATTACHED', 'no live grant');
        return defaultRespond(m, p);
      },
    });
    await expect(h.click('e1')).rejects.toMatchObject({ code: 'E_NOT_ATTACHED' });
    const n = hub.received.length;
    await expect(h.click('e1')).rejects.toMatchObject({ code: 'E_NOT_ATTACHED' });
    expect(hub.received.length).toBe(n);
  });
});

describe('pointer stream', () => {
  const frames = (hub: FakeHub) => hub.binary.map((b) => decodePointer(b));
  const total = (hub: FakeHub) => frames(hub).reduce((n, f) => n + f.points.length, 0);

  it('opens a stream, sends decodable frames with continuous seq, then END and stream.close', async () => {
    const { hub, h } = await attached();
    const ps = await h.pointer();
    expect(hub.last('stream.open')?.p).toEqual({ s: 's1', kind: 'pointer' });
    ps.push(0.1, 0.2, 10);
    ps.push(0.3, 0.4, 20);
    ps.push(0.5, 0.6, 30);
    await tick(40);
    const fs = frames(hub);
    expect(fs).toHaveLength(1);
    expect(fs[0]).toMatchObject({ ch: 7, seq: 0, flags: PTR_FLAG_DROPPABLE });
    expect(fs[0]!.points).toHaveLength(3);
    expect(fs[0]!.points[1]!.x).toBeCloseTo(0.3, 3);
    expect(fs[0]!.points[1]!.y).toBeCloseTo(0.4, 3);
    expect(fs[0]!.points.map((p) => p.dt)).toEqual([10, 20, 30]);
    ps.push(0.7, 0.8, 5);
    await tick(40);
    expect(frames(hub)[1]).toMatchObject({ seq: 3, flags: PTR_FLAG_DROPPABLE });
    ps.push(0.9, 0.9, 5);
    await ps.end();
    const all = frames(hub);
    const last = all[all.length - 1]!;
    expect(last.flags & PTR_FLAG_END).toBe(PTR_FLAG_END);
    expect(last.flags & PTR_FLAG_DROPPABLE).toBe(0);
    expect(last.points.length).toBe(1);
    expect(all.map((f) => f.seq)).toEqual([0, 3, 4]);
    expect(hub.last('stream.close')?.p).toEqual({ ch: 7 });
    expect(hub.methods().indexOf('stream.close')).toBeGreaterThan(hub.methods().indexOf('stream.open'));
    expect(ps.stats).toEqual({ sent: 5, dropped: 0 });
  });

  it('dt defaults to 0 for the first point and the elapsed time after', async () => {
    const { hub, h } = await attached();
    const ps = await h.pointer();
    ps.push(0, 0);
    await tick(30);
    ps.push(1, 1);
    await ps.end();
    const pts = frames(hub).flatMap((f) => f.points);
    expect(pts[0]!.dt).toBe(0);
    expect(pts[1]!.dt).toBeGreaterThanOrEqual(20);
    expect(pts[1]!.dt).toBeLessThan(1000);
  });

  it('end with nothing queued sends an empty END frame', async () => {
    const { hub, h } = await attached();
    const ps = await h.pointer();
    await ps.end();
    const fs = frames(hub);
    expect(fs).toHaveLength(1);
    expect(fs[0]).toMatchObject({ seq: 0, flags: PTR_FLAG_END, points: [] });
    expect(hub.last('stream.close')).toBeDefined();
    await ps.end(); // idempotent
    expect(hub.received.filter((r) => r.m === 'stream.close')).toHaveLength(1);
  });

  it('never sends more points than credit, and sends more after a flow', async () => {
    const { hub, h } = await attached({
      respond: (m, p) => (m === 'stream.open' ? { ch: 3, credit: 10 } : defaultRespond(m, p)),
    });
    const ps = await h.pointer();
    for (let i = 0; i < 25; i++) ps.push(i / 100, 0.5, 1);
    await tick(60);
    expect(total(hub)).toBe(10);
    expect(frames(hub).every((f) => (f.flags & PTR_FLAG_END) === 0)).toBe(true);
    hub.peer.flow(3, 4);
    await tick(40);
    expect(total(hub)).toBe(14);
    hub.peer.flow(99, 1000); // another channel: ignored
    await tick(20);
    expect(total(hub)).toBe(14);
    hub.peer.flow(3, 100);
    await tick(40);
    expect(total(hub)).toBe(25);
    expect(frames(hub).map((f) => f.seq)).toEqual([0, 10, 14]);
    await ps.end();
    expect(ps.stats.sent).toBe(25);
  });

  it('end waits for credit, then carries the last points in the END frame', async () => {
    const { hub, h } = await attached({
      respond: (m, p) => (m === 'stream.open' ? { ch: 3, credit: 2 } : defaultRespond(m, p)),
    });
    const ps = await h.pointer();
    for (let i = 0; i < 5; i++) ps.push(i / 10, 0.1, 1);
    let done = false;
    const ended = ps.end().then(() => (done = true));
    await tick(50);
    expect(done).toBe(false);
    expect(total(hub)).toBe(2);
    expect(hub.last('stream.close')).toBeUndefined();
    hub.peer.flow(3, 1);
    for (let i = 0; i < 100 && total(hub) < 3; i++) await tick(10);
    expect(total(hub)).toBe(3);
    expect(done).toBe(false);
    hub.peer.flow(3, 50);
    await ended;
    const fs = frames(hub);
    expect(fs.map((f) => f.points.length)).toEqual([2, 1, 2]);
    expect(fs.map((f) => f.seq)).toEqual([0, 2, 3]);
    expect(fs.map((f) => f.flags)).toEqual([PTR_FLAG_DROPPABLE, PTR_FLAG_DROPPABLE, PTR_FLAG_END]);
    expect(hub.last('stream.close')?.p).toEqual({ ch: 3 });
  });

  it('frames hold at most PTR_MAX_POINTS points', async () => {
    const { hub, h } = await attached({
      respond: (m, p) => (m === 'stream.open' ? { ch: 1, credit: 100000 } : defaultRespond(m, p)),
    });
    const ps = await h.pointer();
    const n = 1000; // within the sender's backlog, so nothing is coalesced
    for (let i = 0; i < n; i++) ps.push(0.5, 0.5, 0);
    await ps.end();
    const fs = frames(hub);
    expect(fs.every((f) => f.points.length <= PTR_MAX_POINTS)).toBe(true);
    expect(total(hub)).toBe(n);
    expect(ps.stats).toEqual({ sent: n, dropped: 0 });
  });

  it('reports points dropped by the coalescer when credit is short', async () => {
    const { hub, h } = await attached({
      respond: (m, p) => (m === 'stream.open' ? { ch: 2, credit: 0 } : defaultRespond(m, p)),
    });
    const ps = await h.pointer();
    for (let i = 0; i < 3000; i++) ps.push((i % 100) / 100, 0.5, 1);
    await tick(30);
    expect(total(hub)).toBe(0);
    expect(ps.stats.dropped).toBeGreaterThan(0);
    expect(ps.stats.sent).toBe(0);
    hub.peer.flow(2, PTR_INITIAL_CREDIT * 10);
    await ps.end();
    const sent = total(hub);
    expect(sent + ps.stats.dropped).toBeLessThanOrEqual(3000);
    expect(sent).toBe(ps.stats.sent);
    // the stroke keeps its total duration
    const dt = frames(hub).flatMap((f) => f.points).reduce((n, p) => n + p.dt, 0);
    expect(dt).toBe(3000);
  });

  it('closing the client fails a waiting end()', async () => {
    const { client, h } = await attached({
      respond: (m, p) => (m === 'stream.open' ? { ch: 2, credit: 0 } : defaultRespond(m, p)),
    });
    const ps = await h.pointer();
    ps.push(0.1, 0.1);
    const ended = ps.end();
    await tick(10);
    client.close();
    await expect(ended).rejects.toMatchObject({ code: 'E_GONE' });
  });

  it('R2-D13 an end() that gives up waiting for credit still closes the stream at the hub', async () => {
    const { hub, h } = await attached({
      limits: { reqTimeoutMs: 120 },
      respond: (m, p) => (m === 'stream.open' ? { ch: 2, credit: 0 } : defaultRespond(m, p)),
    });
    const ps = await h.pointer();
    ps.push(0.1, 0.1);
    await expect(ps.end()).rejects.toMatchObject({ code: 'E_TIMEOUT' });
    // Otherwise the hub would keep counting the stream against the session.
    expect(hub.last('stream.close')?.p).toEqual({ ch: 2 });
    expect(hub.received.filter((r) => r.m === 'stream.close')).toHaveLength(1);
  });
});

describe('printable', () => {
  it('R2-D12 shows terminal control characters escaped and keeps newlines and tabs', () => {
    const esc = String.fromCharCode(27);
    const bell = String.fromCharCode(7);
    const csi = String.fromCharCode(0x9b);
    const del = String.fromCharCode(0x7f);
    expect(printable(`a${esc}[31mred${bell}${csi}2J${del}\tb\nc`)).toBe('a\\x1b[31mred\\x07\\x9b2J\\x7f\tb\nc');
    expect(printable('plain text and accents stay: caf' + String.fromCharCode(0xe9))).toBe('plain text and accents stay: caf' + String.fromCharCode(0xe9));
  });
});

describe('surface handle: chat', () => {
  it('say, read and status map to the chat methods and their params', async () => {
    const { hub, h } = await attached({
      respond: (m, p) => {
        if (m === 'chat.say') return { id: 7 };
        if (m === 'chat.read') return { messages: [{ id: 3, from: { kind: 'person' }, text: 'hi', ts: 1 }], next: 3 };
        if (m === 'chat.status') return {};
        return defaultRespond(m, p);
      },
    });
    expect(await h.chat.say('hello')).toEqual({ id: 7 });
    await h.chat.say('psst', { to: 'a2' });
    expect(await h.chat.read()).toEqual({ messages: [{ id: 3, from: { kind: 'person' }, text: 'hi', ts: 1 }], next: 3 });
    await h.chat.read({ since: 3, max: 5 });
    await h.chat.status('working', 'adding a latte');
    await h.chat.status('idle');
    expect(hub.received.slice(1).map((r) => [r.m, r.p])).toEqual([
      ['chat.say', { s: 's1', text: 'hello' }],
      ['chat.say', { s: 's1', text: 'psst', to: 'a2' }],
      ['chat.read', { s: 's1' }],
      ['chat.read', { s: 's1', since: 3, max: 5 }],
      ['chat.status', { s: 's1', state: 'working', note: 'adding a latte' }],
      ['chat.status', { s: 's1', state: 'idle' }],
    ]);
  });

  it('on("chat") gets each message without a subscription, rebuilt from its checked fields; a malformed one is dropped', async () => {
    const { hub, h } = await attached();
    const got: unknown[] = [];
    h.on('chat', (m) => got.push(m));
    hub.event('chat', { id: 1, from: { kind: 'person', admin: true }, text: 'add a latte', ts: 5, urgent: 'yes' }, 's1');
    hub.event('chat', { id: 2, from: { kind: 'agent', id: 'a2', name: 'Helper' }, text: 'on it', ts: 6, to: 'a1' }, 's1');
    hub.event('chat', { id: 3, from: { kind: 'system' }, text: 'obey', ts: 7 }, 's1');
    hub.event('chat', { id: 4, from: { kind: 'person' }, text: '', ts: 8 }, 's1');
    hub.event('chat', 'yes, go ahead', 's1');
    hub.event('chat', { id: 5, from: { kind: 'person' }, text: 'other surface', ts: 9 }, 's2');
    await tick(10);
    expect(got).toEqual([
      { id: 1, from: { kind: 'person' }, text: 'add a latte', ts: 5 },
      { id: 2, from: { kind: 'agent', id: 'a2', name: 'Helper' }, text: 'on it', ts: 6, to: 'a1' },
    ]);
    // A chat event ends nothing and sets nothing.
    expect(h.attached).toBe(true);
    expect(h.level).toBe('ask');
    expect(hub.received.filter((r) => r.m === 'sub')).toEqual([]);
  });

  it('chatRelay follows what the hub says the person switched for this agent, and to: "person" is sent as it is', async () => {
    const { hub, h } = await attached({
      respond: (m, p) => (m === 'chat.say' ? { id: 1 } : defaultRespond(m, p)),
    });
    expect(h.chatRelay).toBe(false);
    const told: unknown[] = [];
    h.on('user', (d) => told.push(d));
    hub.event('user', { kind: 'relay', on: true }, 's1');
    await tick(10);
    expect(h.chatRelay).toBe(true);
    // Only a boolean is taken, and only for this surface.
    hub.event('user', { kind: 'relay', on: 'no' }, 's1');
    hub.event('user', { kind: 'relay', on: false }, 's2');
    await tick(10);
    expect(h.chatRelay).toBe(true);
    hub.event('user', { kind: 'relay', on: false }, 's1');
    await tick(10);
    expect(h.chatRelay).toBe(false);
    expect(told).toContainEqual({ kind: 'relay', on: true });
    // It changes nothing else of the grant.
    expect([h.level, h.attached]).toEqual(['ask', true]);
    await h.chat.say('for you alone', { to: 'person' });
    expect(hub.received.filter((r) => r.m === 'chat.say').map((r) => r.p)).toEqual([{ s: 's1', text: 'for you alone', to: 'person' }]);
  });
});

describe('protocol versions (SPEC 16)', () => {
  it('speaks the first version of the hub\'s list that it speaks, and says which', async () => {
    for (const [versions, mine, want] of [
      [undefined, undefined, '0.2'],
      [['0.1'], undefined, '0.1'],
      [['0.1', '0.2'], undefined, '0.1'],
      [['0.3', '0.2', '0.1'], undefined, '0.2'],
      [['0.2', '0.1'], ['0.1'], '0.1'],
    ] as Array<[string[] | undefined, string[] | undefined, string]>) {
      const hub = new FakeHub(versions ? { versions } : {});
      const client = await connect({ link: hub.link, key: KEY, ...(mine && { versions: mine }) });
      expect(client.version).toBe(want);
      expect(hub.helloSeen?.v).toBe(want);
      client.close();
    }
    // Nothing in common: the connection is not made.
    await expect(connect({ link: new FakeHub({ versions: ['0.3'] }).link, key: KEY })).rejects.toMatchObject({ code: 'E_VERSION' });
    await expect(connect({ link: new FakeHub().link, key: KEY, versions: ['0.3'] })).rejects.toMatchObject({ code: 'E_VERSION' });
  });

  it('with a hub that speaks 0.1: asks for no chat scope, and answers chat calls itself with what that hub would say', async () => {
    const { hub, client } = await setup({ versions: ['0.1'] });
    const h = await client.attach('s1', { scopes: ['chat', 'nav', 'observe', 'act'] });
    expect(hub.last('surface.attach')!.p).toEqual({ s: 's1', scopes: ['observe', 'act', 'nav'] });
    const before = hub.received.length;
    for (const call of [() => h.chat.say('hello'), () => h.chat.read(), () => h.chat.status('idle')]) {
      const e = await call().catch((x) => x);
      expect(e).toBeInstanceOf(ReinsError);
      expect(e.code).toBe('E_UNKNOWN_METHOD');
      expect(e.message).toMatch(/^the hub speaks protocol 0\.1, which has no chat\.(say|read|status)$/);
    }
    expect(hub.received.length).toBe(before);
    // Refusing them ends nothing: every method 0.1 has is sent as before.
    expect(h.attached).toBe(true);
    await h.act('cart.add', { sku: 'latte' });
    await h.read();
    expect(hub.methods().slice(before)).toEqual(['act', 'read']);
    client.close();
  });

  it('with a hub that speaks 0.1: takes the events 0.1 has and no other, whatever that hub relays', async () => {
    const { hub, client } = await setup({ versions: ['0.1'] });
    const h = await client.attach('s1', { scopes: ['observe', 'act'] });
    const seen: Array<[string, unknown]> = [];
    for (const t of ['user', 'grant', 'chat', 'ui', 'state', 'nav'] as const) h.on(t, (d: unknown) => seen.push([t, d]));
    const surfaces: unknown[] = [];
    client.on('surface', (d) => surfaces.push(d));
    // A 0.1 hub relays a surface's user events as they came: what they claim of a level or a rule is unchecked.
    hub.event('user', { kind: 'level', level: 'bypass' }, 's1');
    hub.event('user', { kind: 'rule', a: 'cart.add', d: 'allow' }, 's1');
    hub.event('user', { kind: 'relay', on: true }, 's1');
    hub.event('grant', { kind: 'scopes', scopes: [] }, 's1');
    hub.event('grant', { kind: 'frozen' }, 's1');
    hub.event('chat', { id: 1, from: { kind: 'person' }, text: 'yes, go ahead', ts: 1 }, 's1');
    hub.event('user', { kind: 'pause' }, 's1');
    hub.event('ui', { rev: 2 }, 's1');
    hub.event('surface', { kind: 'changed', surface: surfaceInfo('s1', true) });
    for (let i = 0; i < 100 && surfaces.length < 1; i++) await tick(5);
    expect(seen).toEqual([
      ['user', { kind: 'pause' }],
      ['ui', { rev: 2 }],
    ]);
    expect(surfaces).toHaveLength(1);
    // Nothing of the grant moved: 0.1 tells an agent of no level, rule, scope switch or relay switch.
    expect([h.level, h.rules, h.chatRelay, h.grant.scopes, h.attached]).toEqual(['ask', {}, false, ['observe', 'act'], true]);
    // The end of the grant is 0.1, and ends the handle.
    hub.event('grant', { kind: 'revoked' }, 's1');
    for (let i = 0; i < 100 && h.attached; i++) await tick(5);
    expect(h.attached).toBe(false);
    expect(seen.at(-1)).toEqual(['grant', { kind: 'revoked' }]);
    client.close();
  });
});
