// SPEC section 3 (loopback WebSocket transport) and rule 14.1, black-box against a hub on port 0.
import { afterEach, describe, expect, it } from 'vitest';
import { startHub } from '@reins/hub';
import { RawConn, UpgradeRefused, handshake, httpGet, upgradeStatus } from './lib/wire.js';
import { ORIGIN, startTestHub, testManifest } from './lib/hub.js';
import type { TestHub } from './lib/hub.js';

let t: TestHub | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

async function refusedStatus(p: Promise<RawConn>): Promise<number> {
  try {
    const c = await p;
    c.terminate();
    return 101;
  } catch (e) {
    if (e instanceof UpgradeRefused) return e.status;
    throw e;
  }
}

describe('SPEC 3: loopback WebSocket transport', () => {
  it('TR-1 the hub refuses to bind a non-loopback address', async () => {
    for (const host of ['0.0.0.0', '::', '192.0.2.10', 'example.com']) {
      await expect(startHub({ host, port: 0, agents: [], surfaces: { origins: [] } }), host).rejects.toThrow();
    }
  });

  it('TR-1 the hub binds 127.0.0.1 by default and listens on the port it reports', async () => {
    t = await startTestHub();
    expect(t.url).toBe(`ws://127.0.0.1:${t.port}/`);
    const c = await t.open();
    expect((await c.nextFrame()).t).toBe('challenge');
  });

  it('S14.1 an upgrade with a Host header other than loopback with the hub port is refused (DNS rebinding)', async () => {
    t = await startTestHub();
    const p = t.port;
    for (const host of [`evil.test:${p}`, `127.0.0.1:${p + 1 > 65535 ? p - 1 : p + 1}`, `localhost.evil.test:${p}`, '127.0.0.1']) {
      expect(await upgradeStatus(p, { Host: host, 'Sec-WebSocket-Protocol': 'reins.v1' }), host).not.toBe(101);
    }
    for (const host of [`127.0.0.1:${p}`, `localhost:${p}`, `[::1]:${p}`]) {
      expect(await upgradeStatus(p, { Host: host, 'Sec-WebSocket-Protocol': 'reins.v1' }), host).toBe(101);
    }
  });

  it('S14.1 an upgrade whose Origin no configured role accepts is refused', async () => {
    t = await startTestHub();
    expect(await refusedStatus(RawConn.open(t.url, { origin: 'http://evil.test' }))).not.toBe(101);
    expect(await refusedStatus(RawConn.open(t.url, { origin: ORIGIN }))).toBe(101);
  });

  it('TR-4 the hub requires the reins.v1 subprotocol', async () => {
    t = await startTestHub();
    expect(await refusedStatus(RawConn.open(t.url, { protocols: [] }))).not.toBe(101);
    expect(await refusedStatus(RawConn.open(t.url, { protocols: ['reins.v2'] }))).not.toBe(101);
    const c = await t.open({ protocols: ['other', 'reins.v1'] });
    expect(c.ws.protocol).toBe('reins.v1');
  });

  it('TR-5 the hub disables per-message compression', async () => {
    t = await startTestHub();
    const c = await t.open({ perMessageDeflate: true });
    expect(c.ws.extensions).toBe('');
  });

  it('TR-6 a plain HTTP request gets a bare status and no body', async () => {
    t = await startTestHub();
    const r = await httpGet(t.port, { Host: `127.0.0.1:${t.port}` });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.body).toBe('');
  });

  it('TR-2 the hub serves loopback clients (the non-loopback refusal itself needs a second interface; see README)', async () => {
    t = await startTestHub();
    const c = await t.open({ origin: ORIGIN });
    const hs = await handshake(c, { role: 'surface', surface: { manifest: testManifest(), url: `${ORIGIN}/`, title: 'x' } });
    expect(hs.answer.t).toBe('welcome');
  });
});
