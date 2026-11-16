import { afterEach, describe, expect, it } from 'vitest';
import { request } from 'node:http';
import { WebSocket } from 'ws';
import { Peer, clientConnect, clientHandshake, randomToken, wsLink } from '@reins/core';
import type { AttachResult, EvtFrame, Link, SurfaceInfo, WebSocketLike } from '@reins/core';
import { startHub } from '../src/index.js';
import type { Hub } from '../src/server.js';
import { manifest, rejectsWith, until } from './helpers.js';

const KEY = randomToken(32);
const APP_ORIGIN = 'http://localhost:5173';

let hub: Hub | undefined;
afterEach(async () => {
  await hub?.close();
  hub = undefined;
});

async function start(): Promise<Hub> {
  hub = await startHub({ port: 0, agents: [{ kid: 'default', key: KEY }], surfaces: { origins: [APP_ORIGIN] }, policy: 'open' });
  return hub;
}

function dial(url: string, origin?: string): Promise<Link> {
  const ws = new WebSocket(url, 'reins.v1', origin ? { origin } : {});
  return wsLink(ws as unknown as WebSocketLike);
}

/** Status of a raw upgrade request: 101 when accepted. */
function upgradeStatus(port: number, headers: Record<string, string>): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port,
      path: '/',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': Buffer.from(randomToken(16)).toString('base64').slice(0, 22) + '==',
        ...headers,
      },
    });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve({ status: res.statusCode ?? 0, body: '' });
    });
    req.on('response', (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('startHub', () => {
  it('refuses a non-loopback host', async () => {
    await expect(startHub({ host: '0.0.0.0', port: 0, agents: [], surfaces: { origins: [] } })).rejects.toThrow(/loopback/);
    await expect(startHub({ host: '192.168.1.10', port: 0, agents: [], surfaces: { origins: [] } })).rejects.toThrow(/loopback/);
  });

  it('listens on a real port with port 0', async () => {
    const h = await start();
    expect(h.port).toBeGreaterThan(0);
    expect(h.url).toBe(`ws://127.0.0.1:${h.port}/`);
  });

  it('runs a full agent-attaches-to-surface round trip over real sockets', async () => {
    const h = await start();
    const sLink = await dial(h.url, APP_ORIGIN);
    const sw = await clientHandshake(sLink, { role: 'surface', name: 'page', surface: { manifest: manifest(), url: `${APP_ORIGIN}/`, title: 'Brew' } });
    expect(sw.session).toBe('s1');
    const seen: { m: string; p: Record<string, unknown>; ag?: string }[] = [];
    const surface = new Peer(sLink, {
      request: (m, p, f) => {
        seen.push({ m, p, ag: f.ag });
        if (m === 'attach') return { scopes: p.scopes, ttlMs: 60_000 };
        if (m === 'act') return { result: { total: 4.5 }, rev: 2 };
        return {};
      },
    });

    const aLink = await dial(h.url);
    const { welcome: aw, link: aSealed, sealed } = await clientConnect(aLink, { role: 'agent', name: 'bot', key: KEY });
    expect(aw.session).toBe('a1');
    expect(sealed).toBe(true);
    const events: EvtFrame[] = [];
    const agent = new Peer(aSealed, { event: (e) => events.push(e) });
    const list = await agent.request<{ surfaces: SurfaceInfo[] }>('surfaces.list');
    expect(list.surfaces.map((x) => x.s)).toEqual(['s1']);
    const att = await agent.request<AttachResult>('surface.attach', { s: 's1', scopes: ['observe', 'act'] });
    expect(att.grant.scopes).toEqual(['observe', 'act']);
    const r = await agent.request('act', { s: 's1', a: 'cart.add', args: { sku: 'latte' } });
    expect(r).toEqual({ result: { total: 4.5 }, rev: 2 });
    expect(seen.find((x) => x.m === 'act')).toEqual({ m: 'act', p: { a: 'cart.add', args: { sku: 'latte' } }, ag: 'a1' });
    surface.event('ui', { rev: 2 });
    await until(() => events.some((e) => e.topic === 'ui'));
    expect(events.find((e) => e.topic === 'ui')).toMatchObject({ s: 's1', d: { rev: 2 } });

    let closedWith: string | undefined;
    const agent2Link = await dial(h.url);
    const second = await clientConnect(agent2Link, { role: 'agent', name: 'bot2', key: KEY });
    new Peer(second.link, { close: (c) => (closedWith = c) });
    await h.close();
    await until(() => closedWith !== undefined);
    expect(closedWith).toBe('OK');
    agent.bye();
    surface.bye();
  });

  it('refuses a wrong agent key over a real socket', async () => {
    const h = await start();
    const link = await dial(h.url);
    await rejectsWith(clientConnect(link, { role: 'agent', name: 'bot', key: randomToken(32) }), 'E_AUTH');
  });

  it('refuses an upgrade without the reins.v1 subprotocol', async () => {
    const h = await start();
    expect((await upgradeStatus(h.port, { Host: `127.0.0.1:${h.port}` })).status).toBe(400);
    expect((await upgradeStatus(h.port, { Host: `127.0.0.1:${h.port}`, 'Sec-WebSocket-Protocol': 'other' })).status).toBe(400);
    const ws = new WebSocket(h.url);
    await rejectsWith(wsLink(ws as unknown as WebSocketLike), 'E_GONE');
  });

  it('refuses a bad Host header', async () => {
    const h = await start();
    const ok = await upgradeStatus(h.port, { Host: `localhost:${h.port}`, 'Sec-WebSocket-Protocol': 'reins.v1' });
    expect(ok.status).toBe(101);
    for (const host of [`evil.example:${h.port}`, '127.0.0.1', `127.0.0.1:${h.port + 1}`, `rebind.127.0.0.1.nip.io:${h.port}`]) {
      expect((await upgradeStatus(h.port, { Host: host, 'Sec-WebSocket-Protocol': 'reins.v1' })).status).toBe(403);
    }
  });

  it('refuses a disallowed surface origin', async () => {
    const h = await start();
    const r = await upgradeStatus(h.port, { Host: `127.0.0.1:${h.port}`, 'Sec-WebSocket-Protocol': 'reins.v1', Origin: 'https://evil.example' });
    expect(r.status).toBe(403);
    await rejectsWith(dial(h.url, 'https://evil.example'), 'E_GONE');
  });

  it('answers plain HTTP with a bare status', async () => {
    const h = await start();
    const r = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      request({ host: '127.0.0.1', port: h.port, path: '/' }, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      })
        .on('error', reject)
        .end();
    });
    expect(r.status).toBe(426);
    expect(r.body).toBe('');
  });
});
