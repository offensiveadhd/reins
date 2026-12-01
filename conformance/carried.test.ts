// SPEC section 3, "Carried socket": a browser extension on the hub's list opens the socket
// for a tab and states the tab's origin. Black-box against a hub on port 0, with raw sockets
// that send the `Origin` header a browser would.
import { afterEach, describe, expect, it } from 'vitest';
import { carriedAdmitted, carriedOrigin, carrierOrigin, carryUrl, isCarrierOrigin } from '@reins/core';
import { startHub } from '@reins/hub';
import { RawConn, UpgradeRefused, handshake, randomToken } from './lib/wire.js';
import { AGENT_KEY, ORIGIN, startTestHub, testManifest, until } from './lib/hub.js';
import type { TestHub } from './lib/hub.js';

const EXT = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const OTHER_EXT = 'chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba';
const SITE = 'https://shop.example';

let t: TestHub | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

const start = (surfaces: Record<string, unknown> = {}): Promise<TestHub> => startTestHub({ surfaces: { origins: [ORIGIN], carriers: [EXT], ...surfaces } });
const tabManifest = (): Record<string, unknown> => testManifest({ app: { id: 'browser-tab', name: 'shop.example', version: '0' }, actions: [], views: [], state: [], profile: 'guarded' });
const hello = (url: string) => ({ manifest: tabManifest(), url, title: 'Shop' });

/** Open a socket at `target` (the hub's URL with another path and query) as a browser would from `origin`. */
async function dial(hub: TestHub, target: string, origin: string | undefined): Promise<RawConn | number> {
  try {
    return await RawConn.open(`${hub.url.replace(/\/$/, '')}${target}`, origin !== undefined ? { origin } : {});
  } catch (e) {
    if (e instanceof UpgradeRefused) return e.status;
    throw e;
  }
}

/** A carried surface hello: `welcome`, the bye code, or the HTTP status of a refused upgrade. */
async function carried(hub: TestHub, pageOrigin: string, url: string, opts: { carrier?: string; key?: string } = {}): Promise<{ answer: string; conn?: RawConn; session?: string }> {
  const c = await dial(hub, `/tab?origin=${encodeURIComponent(pageOrigin)}`, opts.carrier ?? EXT);
  if (typeof c === 'number') return { answer: `http ${c}` };
  const hs = await handshake(c, { role: 'surface', surface: hello(url), ...(opts.key !== undefined && { key: opts.key, kid: 'browser-tab' }) });
  if (!hs.welcome) return { answer: String((hs.answer as { code?: string }).code) };
  c.live(() => ({}));
  return { answer: 'welcome', conn: c, session: hs.welcome.session as string };
}

describe('SPEC 3: carried socket', () => {
  it("CS-1 a carried request is refused unless its Origin is one of the hub's carriers, written out", async () => {
    t = await start();
    const target = `/tab?origin=${encodeURIComponent(SITE)}`;
    // No Origin, a page, another extension, an origin the surface allowlist admits, and near misses of the carrier.
    for (const origin of [undefined, SITE, OTHER_EXT, ORIGIN, `${EXT}/`, EXT.toUpperCase(), `${EXT}:443`, 'null']) {
      expect(await dial(t, target, origin), String(origin)).toBe(403);
    }
    const ok = await dial(t, target, EXT);
    expect(typeof ok).toBe('object');
    // A carrier's own origin opens no ordinary socket: it is on no allowlist.
    expect(await dial(t, '/', EXT)).toBe(403);
    // A hub with no carriers takes no carried request, from an origin its allowlist admits either.
    await t.close();
    t = await startTestHub();
    expect(await dial(t, target, EXT)).toBe(403);
    expect(await dial(t, target, ORIGIN)).toBe(403);
    // And one that closed its socket to surfaces has none, whatever its configuration lists.
    await t.close();
    t = await startTestHub({ surfaces: { origins: [ORIGIN], carriers: [EXT] }, surfaceSockets: false });
    expect(await dial(t, target, EXT)).toBe(403);
  });

  it('CS-1 a carried request that states no origin, two, or one that is not well formed is refused', async () => {
    t = await start();
    const bad = ['/tab', '/tab?', '/tab?origin=', `/tab?origin=${encodeURIComponent(SITE)}&origin=${encodeURIComponent(ORIGIN)}`, `/tab?origin=${encodeURIComponent(SITE)}&x=1`, `/tab?origin=${encodeURIComponent(`${SITE}/`)}`, `/tab?origin=${encodeURIComponent(`${SITE}/path`)}`, '/tab?origin=shop.example', '/tab?origin=*', `/tab?origin=${encodeURIComponent('https://*.example')}`, `/tab?origin=${encodeURIComponent('HTTPS://SHOP.EXAMPLE')}`];
    for (const target of bad) expect(await dial(t, target, EXT), target).toBe(403);
    // What the helpers of the reference implementation make of the same.
    for (const target of bad) expect(carriedOrigin(target), target).toBe(null);
    expect(carriedOrigin('/')).toBe(undefined);
    expect(carriedOrigin('/other?origin=https%3A%2F%2Fshop.example')).toBe(undefined);
    expect(carriedOrigin(new URL(carryUrl('ws://127.0.0.1:7346/', SITE)).pathname + new URL(carryUrl('ws://127.0.0.1:7346/', SITE)).search)).toBe(SITE);
    for (const o of ['file://', 'null', 'app://notes', 'http://127.0.0.1:5173']) expect(carriedOrigin(`/tab?origin=${encodeURIComponent(o)}`), o).toBe(o);
  });

  it("CS-1 a list of carriers that holds a pattern or anything but an extension's origin is a configuration error", async () => {
    for (const entry of ['*', 'chrome-extension://*', 'chrome-extension://abc:*', SITE, 'null', 'file://', 'app://notes', `${EXT}/`, 'abcdefghijklmnopabcdefghijklmnop', 7]) {
      await expect(startHub({ port: 0, agents: [{ kid: 'default', key: AGENT_KEY }], surfaces: { origins: [], carriers: [entry as string] } }), String(entry)).rejects.toThrow(/carriers/);
      expect(isCarrierOrigin(entry), String(entry)).toBe(false);
    }
    await expect(startHub({ port: 0, agents: [], surfaces: { origins: [], carriers: 'chrome-extension://abc' as unknown as string[] } })).rejects.toThrow(/carriers/);
    // What a person writes for --allow-extension: an id, or the origin.
    expect(carrierOrigin('abcdefghijklmnopabcdefghijklmnop')).toBe(EXT);
    expect(carrierOrigin(EXT)).toBe(EXT);
    expect(carrierOrigin('moz-extension://0a1b2c3d-0000-4000-8000-000000000000')).toBe('moz-extension://0a1b2c3d-0000-4000-8000-000000000000');
    for (const bad of ['*', 'abcdefghijklmnopabcdefghijklmnoq', 'abc', SITE, 'chrome-extension://*']) expect(carrierOrigin(bad), bad).toBe(null);
  });

  it('CS-2 a carried surface is listed under the origin its carrier stated, and its URL has to have that origin', async () => {
    t = await start();
    const s = await carried(t, SITE, `${SITE}/cart?x=1`);
    expect(s.answer).toBe('welcome');
    const agent = await t.agent();
    const list = (await agent.ok('surfaces.list', {})) as { surfaces: { s: string; origin: string; app: { id: string } }[] };
    expect(list.surfaces.map((x) => [x.s, x.origin, x.app.id])).toEqual([[s.session, SITE, 'browser-tab']]);
    // The page a carried socket speaks for is the one whose origin was stated, and no other.
    expect((await carried(t, SITE, `${ORIGIN}/menu`)).answer).toBe('E_ORIGIN');
    expect((await carried(t, SITE, 'https://bank.example/')).answer).toBe('E_ORIGIN');
    expect((await carried(t, SITE, `${EXT}/popup.html`)).answer).toBe('E_ORIGIN');
  });

  it('CS-2 a hello with role agent on a carried socket is answered bye E_ORIGIN', async () => {
    t = await start();
    const c = await dial(t, `/tab?origin=${encodeURIComponent(SITE)}`, EXT);
    if (typeof c === 'number') throw new Error(`upgrade refused with ${c}`);
    // The right secret, and still no agent: a carried socket takes the surface role only.
    const hs = await handshake(c, { role: 'agent', key: AGENT_KEY });
    expect(hs.welcome).toBeUndefined();
    expect((hs.answer as { code?: string }).code).toBe('E_ORIGIN');
  });

  it('CS-3 a carried page of the web is admitted though no allowlist entry names it; file://, null and an app origin only when one does', async () => {
    t = await start({ origins: [] });
    expect((await carried(t, SITE, `${SITE}/`)).answer).toBe('welcome');
    expect((await carried(t, 'http://intranet.test:8080', 'http://intranet.test:8080/x')).answer).toBe('welcome');
    for (const [origin, url] of [
      ['file://', 'file:///C:/Users/me/page.html'],
      ['null', 'data:text/html,hi'],
      ['app://notes', 'app://notes/index.html'],
      ['ftp://files.example', 'ftp://files.example/x'],
      [OTHER_EXT, `${OTHER_EXT}/page.html`],
    ] as const) {
      expect((await carried(t, origin, url)).answer, origin).toBe('E_ORIGIN');
      expect(carriedAdmitted(origin, []), origin).toBe(false);
    }
    expect(carriedAdmitted(SITE, [])).toBe(true);
    await t.close();
    // Named, they are admitted as they are on an ordinary socket.
    t = await start({ origins: ['file://', 'app://notes'] });
    expect((await carried(t, 'file://', 'file:///C:/Users/me/page.html')).answer).toBe('welcome');
    expect((await carried(t, 'app://notes', 'app://notes/index.html')).answer).toBe('welcome');
    expect((await carried(t, 'null', 'data:text/html,hi')).answer).toBe('E_ORIGIN');
    // On an ordinary socket the allowlist is what it was: a page of the web that it does not name is refused.
    expect(await dial(t, '/', SITE)).toBe(403);
  });

  it('CS-4 a carried surface is unverified without a surface key and verified with one; the audit record names the carrier', async () => {
    const key = randomToken();
    t = await start({ keys: {} });
    const plain = await carried(t, SITE, `${SITE}/`);
    expect(plain.answer).toBe('welcome');
    const agent = await t.agent();
    const verified = async (): Promise<Record<string, boolean>> =>
      Object.fromEntries(((await agent.ok('surfaces.list', {})) as { surfaces: { s: string; verified: boolean }[] }).surfaces.map((x) => [x.s, x.verified]));
    expect(await verified()).toEqual({ [plain.session!]: false });
    const hub = t;
    await until(() => hub.audit.records.some((r) => r.kind === 'connect' && r.role === 'surface' && r.outcome === 'ok'), 'the connect record');
    const rec = hub.audit.records.find((r) => r.kind === 'connect' && r.role === 'surface' && r.outcome === 'ok')!;
    expect([rec.origin, (rec as { via?: string }).via]).toEqual([SITE, EXT]);
    // An ordinary surface has no `via`.
    await hub.surface();
    await until(() => hub.audit.records.filter((r) => r.kind === 'connect' && r.role === 'surface' && r.outcome === 'ok').length === 2, 'the second connect record');
    expect('via' in hub.audit.records.filter((r) => r.kind === 'connect' && r.role === 'surface' && r.outcome === 'ok')[1]!).toBe(false);
    await t.close();

    // With a key for the app id every carried tab has to prove it, and one that does is verified.
    t = await start({ origins: [], keys: { 'browser-tab': key }, requireKey: true });
    expect((await carried(t, SITE, `${SITE}/`)).answer).toBe('E_AUTH');
    const keyed = await carried(t, SITE, `${SITE}/`, { key });
    expect(keyed.answer).toBe('welcome');
    const agent2 = await t.agent();
    const list = (await agent2.ok('surfaces.list', {})) as { surfaces: { s: string; verified: boolean }[] };
    expect(list.surfaces.map((x) => [x.s, x.verified])).toEqual([[keyed.session, true]]);
  });
});
