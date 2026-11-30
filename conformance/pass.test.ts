// SPEC section 3, "A page with a pass": a page that offers a pass as a second subprotocol
// of its socket. Black-box against a hub on port 0, with raw sockets that send the `Origin`
// header a browser would and offer what a page's driver offers.
import { afterEach, describe, expect, it } from 'vitest';
import { PASS_PATTERN, PASS_SUBPROTOCOL_PREFIX } from '@reins/core';
import { mintPass, startHub } from '@reins/hub';
import { RawConn, UpgradeRefused, handshake, randomToken } from './lib/wire.js';
import { AGENT_KEY, ORIGIN, startTestHub, testManifest, until } from './lib/hub.js';
import type { TestHub } from './lib/hub.js';

const KEY = randomToken();
const SITE = 'https://shop.example';
const OTHER = 'https://bank.example';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

let t: TestHub | undefined;
/** The hub's clock, which the tests move. */
let clock = 0;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

/** A hub that takes passes and names no origin at all, unless told otherwise. */
function start(over: Record<string, unknown> = {}): Promise<TestHub> {
  clock = Date.now();
  return startTestHub({ surfaces: { origins: [] }, pasteKey: KEY, now: () => clock, ...over });
}
const pass = (key = KEY, ttlMs?: number): string => mintPass(key, { now: clock, ...(ttlMs !== undefined && { ttlMs }) });
const tabManifest = (): Record<string, unknown> => testManifest({ app: { id: 'browser-tab', name: 'shop.example', version: '0' }, actions: [], views: [], state: [], profile: 'guarded' });

/** Open a socket as a page of `origin` would, offering `p` as its pass. The HTTP status when the upgrade is refused. */
async function dial(hub: TestHub, origin: string | undefined, p: string | undefined): Promise<RawConn | number> {
  try {
    return await RawConn.open(hub.url, { ...(origin !== undefined && { origin }), protocols: p !== undefined ? ['reins.v1', `${PASS_SUBPROTOCOL_PREFIX}${p}`] : ['reins.v1'] });
  } catch (e) {
    if (e instanceof UpgradeRefused) return e.status;
    throw e;
  }
}

/** A surface hello from a page of `origin` with pass `p`: `welcome`, the bye code, or the HTTP status of a refused upgrade. */
async function pasted(hub: TestHub, origin: string, url: string, p: string | undefined, key?: string): Promise<{ answer: string; conn?: RawConn; session?: string }> {
  const c = await dial(hub, origin, p);
  if (typeof c === 'number') return { answer: `http ${c}` };
  const hs = await handshake(c, { role: 'surface', surface: { manifest: tabManifest(), url, title: 'Shop' }, ...(key !== undefined && { key, kid: 'browser-tab' }) });
  if (!hs.welcome) return { answer: String((hs.answer as { code?: string }).code) };
  c.live(() => ({}));
  return { answer: 'welcome', conn: c, session: hs.welcome.session as string };
}

describe('SPEC 3: a page with a pass', () => {
  it("PS-2 a pass that was not signed with the hub's key, or that claims to last longer than ten minutes, admits nothing", async () => {
    t = await start();
    const good = pass();
    const [v, end, nonce, mac] = good.split('.') as [string, string, string, string];
    const flip = (s: string): string => `${s.slice(0, -1)}${s.endsWith('A') ? 'B' : 'A'}`;
    const bad = [
      pass(randomToken()), // made under another key
      `${v}.${end}.${nonce}.${flip(mac)}`,
      `${v}.${end}.${flip(nonce)}.${mac}`,
      `${v}.${(parseInt(end, 36) + 1).toString(36)}.${nonce}.${mac}`,
      `p2.${end}.${nonce}.${mac}`,
      'not-a-pass',
    ];
    for (const p of bad) expect(await dial(t, SITE, p), p).toBe(403);
    // No pass, on a hub that names no origin: nothing to admit the page by.
    expect(await dial(t, SITE, undefined)).toBe(403);
    // None of that used the good one up.
    const ok = await dial(t, SITE, good);
    expect(typeof ok).toBe('object');
    // The hub selects reins.v1, never the subprotocol that carried the pass.
    expect((ok as RawConn).ws.protocol).toBe('reins.v1');
    // A hub that takes no passes is not moved by one, and neither is one whose socket takes no surfaces.
    await t.close();
    t = await startTestHub({ surfaces: { origins: [] } });
    expect(await dial(t, SITE, pass())).toBe(403);
    await t.close();
    t = await start({ surfaceSockets: false });
    expect(await dial(t, SITE, pass())).toBe(403);
    // A key that is no key is a configuration error, never "no passes".
    for (const k of ['', 'short', 7]) await expect(startHub({ port: 0, agents: [{ kid: 'default', key: AGENT_KEY }], surfaces: { origins: [] }, pasteKey: k as string })).rejects.toThrow(/32 characters/);
  });

  it('PS-3 a pass is good for a first use within ten minutes, then for the origin that used it and no other, for twelve hours', async () => {
    t = await start();
    // Too late for a first use.
    const stale = pass();
    clock += 10 * MINUTE + 1000;
    expect(await dial(t, SITE, stale)).toBe(403);

    const p = pass();
    clock += 9 * MINUTE;
    expect((await pasted(t, SITE, `${SITE}/cart`, p)).answer).toBe('welcome');
    // Another site presents the same pass: the page's own script handed it on, or it was pasted twice.
    expect(await dial(t, OTHER, p)).toBe(403);
    expect(await dial(t, 'http://shop.example', p)).toBe(403);
    // A program that is no browser sends no Origin. Its socket is an ordinary one, as it was
    // before there were passes: the pass is not taken, and a surface on it has no origin to be admitted by.
    const bare = await dial(t, undefined, p);
    if (typeof bare === 'number') throw new Error(`upgrade refused with ${bare}`);
    const hs = await handshake(bare, { role: 'surface', surface: { manifest: tabManifest(), url: `${SITE}/cart`, title: 'Shop' } });
    expect((hs.answer as { code?: string }).code).toBe('E_ORIGIN');
    // The page that used it dials again, hours after the pass's own end.
    clock += 11 * HOUR;
    expect((await pasted(t, SITE, `${SITE}/checkout`, p)).answer).toBe('welcome');
    // Twelve hours after the first use it is over, for that origin too.
    clock += HOUR + MINUTE;
    expect(await dial(t, SITE, p)).toBe(403);
    expect(await dial(t, OTHER, p)).toBe(403);
    // A hub that starts anew knows no pass: the page is pasted again.
    const before = pass();
    expect((await pasted(t, SITE, `${SITE}/`, before)).answer).toBe('welcome');
    await t.close();
    t = await start();
    clock += 11 * MINUTE;
    expect(await dial(t, SITE, before)).toBe(403);
  });

  it('PS-4 a pass admits a page of the web that no allowlist entry names; file://, null and an app origin only when one does', async () => {
    t = await start();
    expect((await pasted(t, SITE, `${SITE}/`, pass())).answer).toBe('welcome');
    expect((await pasted(t, 'http://intranet.test:8080', 'http://intranet.test:8080/x', pass())).answer).toBe('welcome');
    for (const [origin, url] of [
      ['file://', 'file:///C:/Users/me/page.html'],
      ['null', 'data:text/html,hi'],
      ['app://notes', 'app://notes/index.html'],
    ] as const) {
      expect((await pasted(t, origin, url, pass())).answer, origin).toBe('E_ORIGIN');
    }
    // The page a pass speaks for is the one whose origin the browser stated.
    expect((await pasted(t, SITE, `${OTHER}/`, pass())).answer).toBe('E_ORIGIN');
    await t.close();

    // Named, such an origin is admitted, with a pass or without, as it always was.
    t = await start({ surfaces: { origins: ['file://', ORIGIN] } });
    expect((await pasted(t, 'file://', 'file:///C:/Users/me/page.html', pass())).answer).toBe('welcome');
    expect((await pasted(t, 'file://', 'file:///C:/Users/me/page.html', undefined)).answer).toBe('welcome');
    // A pass the hub does not take changes nothing: a page the allowlist names is admitted as one that offered none.
    const ordinary = await pasted(t, ORIGIN, `${ORIGIN}/menu`, pass(randomToken()));
    expect(ordinary.answer).toBe('welcome');
    const hub = t;
    await until(() => hub.audit.records.filter((r) => r.kind === 'connect' && r.outcome === 'ok').length === 3, 'three connect records');
    expect(hub.audit.records.filter((r) => r.kind === 'connect' && r.outcome === 'ok').map((r) => (r as { via?: string }).via)).toEqual(['pass', undefined, undefined]);
  });

  it('PS-5 a connection admitted by a pass takes the surface role only, and its surface is verified only by a surface key', async () => {
    t = await start();
    // The agent's own secret, over a socket that came in on a pass: still no agent.
    const c = await dial(t, SITE, pass());
    if (typeof c === 'number') throw new Error(`upgrade refused with ${c}`);
    const hs = await handshake(c, { role: 'agent', key: AGENT_KEY });
    expect(hs.welcome).toBeUndefined();
    expect((hs.answer as { code?: string }).code).toBe('E_ORIGIN');

    const plain = await pasted(t, SITE, `${SITE}/`, pass());
    expect(plain.answer).toBe('welcome');
    const agent = await t.agent();
    const list = (await agent.ok('surfaces.list', {})) as { surfaces: { s: string; origin: string; verified: boolean; app: { id: string } }[] };
    expect(list.surfaces.map((x) => [x.s, x.origin, x.verified, x.app.id])).toEqual([[plain.session, SITE, false, 'browser-tab']]);
    await t.close();

    // With a key for the app id every such page has to prove it, pass or no pass, and one that does is verified.
    const surfaceKey = randomToken();
    t = await start({ surfaces: { origins: [], keys: { 'browser-tab': surfaceKey }, requireKey: true } });
    expect((await pasted(t, SITE, `${SITE}/`, pass())).answer).toBe('E_AUTH');
    const keyed = await pasted(t, SITE, `${SITE}/`, pass(), surfaceKey);
    expect(keyed.answer).toBe('welcome');
    const agent2 = await t.agent();
    const list2 = (await agent2.ok('surfaces.list', {})) as { surfaces: { s: string; verified: boolean }[] };
    expect(list2.surfaces.map((x) => [x.s, x.verified])).toEqual([[keyed.session, true]]);
  });

  it('PS-6 the audit log says that a pass admitted the page, and holds nothing of the pass', async () => {
    t = await start();
    const p = pass();
    expect(PASS_PATTERN.test(p)).toBe(true);
    expect((await pasted(t, SITE, `${SITE}/`, p)).answer).toBe('welcome');
    // A refusal on the same pass, and a hello that fails after the pass was taken.
    expect(await dial(t, OTHER, p)).toBe(403);
    expect((await pasted(t, SITE, `${OTHER}/`, p)).answer).toBe('E_ORIGIN');
    const hub = t;
    await until(() => hub.audit.records.some((r) => r.kind === 'connect' && r.outcome === 'E_ORIGIN'), 'the refused hello on record');
    const connects = hub.audit.records.filter((r) => r.kind === 'connect');
    expect(connects.map((r) => [r.outcome, r.origin, (r as { via?: string }).via])).toEqual([
      ['ok', SITE, 'pass'],
      ['E_ORIGIN', SITE, 'pass'],
    ]);
    const log = JSON.stringify(hub.audit.records);
    for (const piece of [p, ...p.split('.').slice(2)]) expect(log.includes(piece), piece).toBe(false);
  });
});
