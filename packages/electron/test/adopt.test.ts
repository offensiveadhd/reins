// @vitest-environment happy-dom
// The page side of an adopted app (page.ts) with the real driver, against the injector
// (adopt.ts) and a real broker or hub. The browser between them is the stand-in from the
// conformance suite: it runs what the injector evaluates in this happy-dom window.
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket as NodeSocket } from 'ws';
import { randomToken, wsLink } from '@reins/core';
import type { Link, WebSocketLike } from '@reins/core';
import { connect } from '@reins/agent';
import type { ReinsClient } from '@reins/agent';
import { Broker, startHub } from '@reins/hub';
import type { Hub } from '@reins/hub';
import { FakeBrowser } from '../../../conformance/lib/electron.js';
import { BINDING, Cdp, DELIVER, adopt, pageScript } from '../src/adopt.js';
import type { Adoption } from '../src/adopt.js';
import { start } from '../src/page.js';
import { linkPair } from '@reins/core';

const g = globalThis as unknown as Record<string | symbol, any>;
const RealWebSocket = g['WebSocket'];
const closers: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c();
  delete g[Symbol.for('reins.adopt.started')];
  delete g[BINDING];
  delete g[DELIVER];
  delete g['ReinsAdopt'];
  g['WebSocket'] = RealWebSocket;
  document.body.innerHTML = '';
});

const until = async (cond: () => boolean | Promise<boolean>, what: string, ms = 5000): Promise<void> => {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for ${what}`);
};

/** A browser with one page, whose page is this window: the injector's script runs here. */
function browserWithThisPage(url: string, origin: string) {
  (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(url);
  document.title = 'Notes';
  document.body.innerHTML = '<h1>Notes</h1><button data-reins-id="note.add">Add</button>';
  const browser = new FakeBrowser([{ targetId: 'T1', type: 'page', url, title: 'Notes' }]);
  let session = '';
  let context = 0;
  // The page's document, with the driver's world in it.
  const load = (): void => {
    session = [...browser.sessions.keys()][0]!;
    context = browser.world(session, origin);
    g[BINDING] = (payload: string) => browser.bindingCalled(session, context, BINDING, JSON.parse(payload));
  };
  browser.run = (expression) => {
    if (context === 0) load();
    (0, eval)(expression);
  };
  g['ReinsAdopt'] = { start };
  return { browser, unload: () => browser.event('Runtime.executionContextDestroyed', { executionContextId: context }, session) };
}

async function agentOn(url: string | undefined, link: Link | undefined, key: string): Promise<ReinsClient> {
  const client = await connect({ ...(url !== undefined ? { url } : { link: link! }), key, name: 'Test agent' });
  closers.push(() => client.close());
  return client;
}

describe('an adopted page and the injector', () => {
  it('link mode: the driver reaches a broker in the injector through the debugging connection, guarded and without actions', async () => {
    const key = randomToken(32);
    const broker = new Broker({ agents: [{ kid: 'default', key }], surfaces: { origins: ['app://notes'] }, policy: 'guarded' });
    closers.push(() => broker.close());
    const { browser, unload } = browserWithThisPage('app://notes/index.html', 'app://notes');
    const cdp = new Cdp(browser.transport);
    const log: string[] = [];
    const seen: string[] = [];
    const adoption: Adoption = await adopt({
      cdp,
      pageSource: '',
      app: { id: 'notes-app', name: 'Notes app', version: '0' },
      connect: {
        link: (link, page) => {
          seen.push(page.origin);
          broker.accept(link, { origin: page.origin });
          return true;
        },
      },
      log: (l) => log.push(l),
    });
    closers.push(() => {
      adoption.close();
      cdp.close();
    });

    await until(() => broker.info().surfaces === 1, 'the surface');
    expect(seen).toEqual(['app://notes']);
    expect(adoption.pages()).toEqual([{ origin: 'app://notes', url: 'app://notes/index.html', title: 'Notes' }]);
    await until(() => log.some((l) => l.endsWith(': ready')), 'the page to say ready');

    const [a, b] = linkPair();
    broker.accept(b);
    const client = await agentOn(undefined, a, key);
    const [s] = await client.surfaces();
    expect(s).toMatchObject({ origin: 'app://notes', profile: 'guarded', app: { id: 'notes-app', name: 'Notes app' } });

    // The document goes away: its link ends, and the hub loses the surface.
    unload();
    await until(() => broker.info().surfaces === 0, 'the surface to go');
    expect(adoption.pages()).toEqual([]);
  });

  it('link mode: a page whose origin is not admitted is left alone, and says why once', async () => {
    const { browser } = browserWithThisPage('https://elsewhere.example/', 'https://elsewhere.example');
    const cdp = new Cdp(browser.transport);
    const log: string[] = [];
    let asked = 0;
    const adoption = await adopt({
      cdp,
      pageSource: '',
      app: { id: 'notes-app', name: 'Notes app' },
      connect: {
        link: () => {
          asked++;
          return false;
        },
      },
      log: (l) => log.push(l),
    });
    closers.push(() => {
      adoption.close();
      cdp.close();
    });
    await until(() => log.some((l) => l.includes('not adopted: origin https://elsewhere.example is not admitted')), 'the page to give up');
    await new Promise((r) => setTimeout(r, 700));
    expect(asked).toBe(1);
  });

  it('hub mode, bridge: the injector opens the hub socket with the page origin and carries the frames; the page calls the hub unverified', async () => {
    const key = randomToken(32);
    const hub: Hub = await startHub({ port: 0, agents: [{ kid: 'default', key }], surfaces: { origins: ['app://notes'] }, policy: 'guarded' });
    closers.push(() => hub.close());
    const { browser } = browserWithThisPage('app://notes/index.html', 'app://notes');
    const cdp = new Cdp(browser.transport);
    const log: string[] = [];
    const adoption = await adopt({ cdp, pageSource: '', app: { id: 'notes-app', name: 'Notes app' }, connect: { hub: hub.url, transport: 'bridge' }, log: (l) => log.push(l) });
    closers.push(() => {
      adoption.close();
      cdp.close();
    });

    await until(() => hub.broker.info().surfaces === 1, 'the surface at the hub');
    expect(log.some((l) => l.includes('connected through the debugging connection'))).toBe(true);
    // In this one realm the page's replacement socket is everybody's, so the agent brings its own.
    const client = await agentOn(undefined, await wsLink(new NodeSocket(hub.url, 'reins.v1') as unknown as WebSocketLike), key);
    const [s] = await client.surfaces();
    // No surface key: nothing proved, and the listing says so.
    expect(s).toMatchObject({ origin: 'app://notes', verified: false, profile: 'guarded' });
  });

  it('the configuration a page gets carries the levels and scopes its adopter chose: none and all by default', async () => {
    const configOf = async (options: { levels?: ('auto' | 'bypass')[]; scopes?: ('observe' | 'chat')[] }) => {
      const browser = new FakeBrowser([{ targetId: 'T1', type: 'page', url: 'app://notes/index.html', title: 'Notes' }]);
      const cdp = new Cdp(browser.transport);
      const adoption = await adopt({ cdp, pageSource: 'BUNDLE', app: { id: 'notes-app', name: 'Notes app' }, connect: { link: () => true }, ...options });
      const source = browser.calls.find((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument')!.params.source as string;
      adoption.close();
      cdp.close();
      return JSON.parse(source.slice(source.indexOf('start(') + 6, -2)) as { levels?: string[]; scopes?: string[] };
    };
    const plain = await configOf({});
    expect(plain.levels).toEqual([]);
    expect(plain.scopes).toBeUndefined();
    expect(await configOf({ levels: ['auto'], scopes: ['observe', 'chat'] })).toMatchObject({ levels: ['auto'], scopes: ['observe', 'chat'] });
  });

  it('the script for a new document is the bundle followed by one call with the configuration', () => {
    const text = pageScript('var ReinsAdopt = {};', { binding: BINDING, deliver: DELIVER, app: { id: 'a', name: 'A' }, mode: 'link' });
    expect(text.startsWith('var ReinsAdopt = {};\n;ReinsAdopt.start({')).toBe(true);
    expect(JSON.parse(text.slice(text.indexOf('start(') + 6, -2))).toEqual({ binding: BINDING, deliver: DELIVER, app: { id: 'a', name: 'A' }, mode: 'link' });
  });

  it('passes on how many requests ask or wait in a page, as numbers, and says zero when the page goes away', async () => {
    const browser = new FakeBrowser([{ targetId: 'T1', type: 'page', url: 'app://notes/index.html', title: 'Notes' }]);
    const cdp = new Cdp(browser.transport);
    const seen: { origin: string; asking: number; waiting: number; front: boolean }[] = [];
    const adoption = await adopt({
      cdp,
      pageSource: '/* the bundle */',
      app: { id: 'notes-app', name: 'Notes app' },
      connect: { link: () => true },
      attention: (page, n) => seen.push({ origin: page.origin, ...n }),
    });
    closers.push(() => {
      adoption.close();
      cdp.close();
    });
    const session = browser.calls.find((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument')!.sessionId!;
    const world = browser.world(session, 'app://notes');
    // Before the document said hello it is no page of this adoption: nothing is passed on.
    browser.bindingCalled(session, world, BINDING, { op: 'attention', asking: 1, waiting: 0, front: false });
    browser.bindingCalled(session, world, BINDING, { op: 'hello', href: 'app://notes/index.html', title: 'Notes' });
    browser.bindingCalled(session, world, BINDING, { op: 'attention', asking: 1, waiting: 0, front: false });
    browser.bindingCalled(session, world, BINDING, { op: 'attention', asking: 0, waiting: 2, front: true });
    // What is not a count is none, and a text is never passed on.
    browser.bindingCalled(session, world, BINDING, { op: 'attention', asking: 'an agent wrote this', waiting: -4, front: 'yes' });
    // A call from a world this adoption did not make is not the driver's.
    const other = browser.world(session, 'app://notes', 'some-other-world');
    browser.bindingCalled(session, other, BINDING, { op: 'attention', asking: 9, waiting: 9, front: false });
    await new Promise((r) => setTimeout(r, 30));
    expect(seen).toEqual([
      { origin: 'app://notes', asking: 1, waiting: 0, front: false },
      { origin: 'app://notes', asking: 0, waiting: 2, front: true },
      { origin: 'app://notes', asking: 0, waiting: 0, front: false },
    ]);
    // The document goes away with a request still waiting in it.
    browser.bindingCalled(session, world, BINDING, { op: 'attention', asking: 0, waiting: 1, front: false });
    browser.event('Runtime.executionContextDestroyed', { executionContextId: world }, session);
    await new Promise((r) => setTimeout(r, 30));
    expect(seen.slice(3)).toEqual([
      { origin: 'app://notes', asking: 0, waiting: 1, front: false },
      { origin: 'app://notes', asking: 0, waiting: 0, front: false },
    ]);
  });
});
