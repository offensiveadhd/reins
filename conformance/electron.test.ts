// SPEC section 3 ("Electron port", agents-only sockets) and section 15 (`@reins/electron`,
// `reins-electron`). Electron itself is played by the stand-ins in lib/electron.ts; the hub
// is the real one on port 0, and the surface speaks through `clientConnect`.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { LEVELS, ReinsError, capLevels, clientConnect, resolvePolicy } from '@reins/core';
import type { Link } from '@reins/core';
import { Broker } from '@reins/hub/broker';
import { reinsMain } from '@reins/electron';
import { BINDING, Cdp, WORLD_PREFIX, adopt, debugEndpoint, pagePolicy } from '@reins/electron/adopt';
import { portBrowser } from '../packages/electron/src/cdp.js';
import { UsageError, parseArgs, runElectron, urlMatcher } from '../packages/electron/src/run.js';
import { runWatcher } from '../packages/electron/src/watcher.js';
import { FakeChild, FakeDebugPort, freePort } from './lib/debug-port.js';
import { NEEDS_ISOLATION, exposeReins } from '@reins/electron/bridge';
import { electronLink } from '@reins/electron/renderer';
import { FakeBrowser, FakeBrowserWindow, FakeChannelMain, FakeContents, FakeFrame, FakeIpcMain, FakeRenderer } from './lib/electron.js';
import { UpgradeRefused, handshake } from './lib/wire.js';
import { AGENT_KEY, startTestHub, testManifest, until } from './lib/hub.js';
import type { TestHub } from './lib/hub.js';

let t: TestHub | undefined;
const closers: (() => void)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0)) c();
  await t?.close();
  t = undefined;
});

const tick = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** An app: ipcMain, a main process that hands every link to `accepted`, and a way to open windows. */
function app() {
  const ipcMain = new FakeIpcMain();
  const accepted: { link: Link; origin: string }[] = [];
  const refused: string[] = [];
  const main = reinsMain({
    ipcMain,
    MessageChannelMain: FakeChannelMain,
    accept: (link, meta) => accepted.push({ link, origin: meta.origin }),
    onRefused: (reason) => refused.push(reason),
  });
  closers.push(() => main.close());
  /** A window showing `url`, with the preload run in its top frame. */
  const open = (url: string, origin: string | undefined, type = 'window') => {
    const frame = new FakeFrame(url, origin);
    const contents = new FakeContents(frame, type);
    const renderer = new FakeRenderer(contents, frame, ipcMain);
    exposeReins(renderer.electron, renderer.window as never);
    /** The `BrowserWindow` around these contents, for an app that registers the window. */
    const window = new FakeBrowserWindow(contents);
    return { frame, contents, renderer, window, link: (ms = 300) => electronLink({ window: renderer.window as never, timeoutMs: ms }) };
  };
  return { ipcMain, main, accepted, refused, open };
}

const refusal = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'a link';
  } catch (e) {
    return e instanceof ReinsError ? e.code : String(e);
  }
};

describe('SPEC 3: a window of an Electron app as a surface', () => {
  it("EL-1 the link's origin is the one Electron reports for the frame, whatever the page sends", async () => {
    const a = app();
    const win = a.open('app://notes/index.html', 'app://notes');
    a.main.allow(win.contents);
    // A page that asks by hand and claims to be somewhere else: the claim is not looked at.
    a.ipcMain.emit('reins', { sender: win.contents, senderFrame: win.frame }, { token: 'forged-token-1234', origin: 'app://bank', url: 'https://bank.example/' });
    await tick();
    expect(a.accepted.map((x) => x.origin)).toEqual(['app://notes']);

    // And through the real path, to a broker that admits only the app's own origin.
    const broker = new Broker({ agents: [], surfaces: { origins: ['app://notes'] }, policy: 'open' });
    closers.push(() => broker.close());
    const b = app();
    const real = reinsMain({ ipcMain: b.ipcMain, MessageChannelMain: FakeChannelMain, accept: (link, meta) => broker.accept(link, meta) });
    closers.push(() => real.close());
    b.main.close();
    const page = b.open('app://notes/index.html', 'app://notes');
    real.allow(page.contents);
    const conn = await clientConnect(await page.link(1000), { role: 'surface', name: 'Notes', surface: { manifest: testManifest({ app: { id: 'notes', name: 'Notes' } }) as never, url: 'app://notes/index.html', title: 'Notes' } });
    expect(conn.welcome.role).toBe('surface');
    expect(broker.info().surfaces).toBe(1);

    // A frame without `origin` (Electron before 18): the origin of its URL, by section 5.
    const c = app();
    const old = c.open('file:///C:/app/index.html', undefined);
    c.main.allow(old.contents, { url: 'file:///C:/app/index.html' });
    await old.link();
    expect(c.accepted[0]!.origin).toBe('file://');
  });

  it('EL-2 a port goes only to the top-level frame of a window the app registered', async () => {
    const a = app();
    const known = a.open('app://notes/index.html', 'app://notes');
    const stranger = a.open('app://notes/other.html', 'app://notes');
    const revoke = a.main.allow(known.contents);

    expect(await refusal(stranger.link())).toBe('E_DENIED');
    expect(a.accepted).toHaveLength(0);

    // A frame inside the registered window asks through the same channel.
    const inner = new FakeFrame('app://notes/frame.html', 'app://notes', known.frame);
    a.ipcMain.emit('reins', { sender: known.contents, senderFrame: inner }, { token: 'inner-frame-token' });
    await tick();
    expect(a.accepted).toHaveLength(0);
    expect(inner.posted.every(([, , ports]) => ports.length === 0)).toBe(true);

    // A frame that navigated away before its request was read has no `senderFrame` left.
    a.ipcMain.emit('reins', { sender: known.contents, senderFrame: null }, { token: 'gone-frame-token' });
    await tick();
    expect(a.accepted).toHaveLength(0);

    const link = await known.link();
    expect(a.accepted).toHaveLength(1);
    expect(link.open).toBe(true);

    // One window, one surface: asking again ends the link the window had.
    await known.link();
    await tick();
    expect(a.accepted).toHaveLength(2);
    expect(a.accepted[0]!.link.open).toBe(false);

    // The registration can be taken back, and goes with the window.
    revoke();
    await tick();
    expect(a.accepted[1]!.link.open).toBe(false);
    expect(await refusal(known.link())).toBe('E_DENIED');
    const second = a.open('app://notes/index.html', 'app://notes');
    a.main.allow(second.contents);
    await second.link();
    second.contents.destroy();
    await tick();
    expect(a.accepted[2]!.link.open).toBe(false);
  });

  it('EL-3 a <webview> guest gets a port only when the app registered it as embedded, and a page nobody sees gets none', async () => {
    const a = app();
    const guest = a.open('https://example.com/', 'https://example.com', 'webview');
    a.main.allow(guest.contents);
    expect(await refusal(guest.link())).toBe('E_DENIED');
    expect(a.refused.at(-1)).toMatch(/webview/);

    const trusted = a.open('app://notes/guest.html', 'app://notes', 'webview');
    a.main.allow(trusted.contents, { embedded: true });
    await trusted.link();
    expect(a.accepted.map((x) => x.origin)).toEqual(['app://notes']);

    for (const type of ['offscreen', 'backgroundPage', 'remote']) {
      const hidden = a.open('app://notes/index.html', 'app://notes', type);
      a.main.allow(hidden.contents, { embedded: true });
      expect(await refusal(hidden.link()), type).toBe('E_DENIED');
    }
    expect(a.accepted).toHaveLength(1);
  });

  it('EL-7 the page takes a port only from a message its own window posted for its own request, and the link ends with the document', async () => {
    const a = app();
    const win = a.open('app://notes/index.html', 'app://notes');
    a.main.allow(win.contents);

    // Somebody else posts a look-alike first: a frame in the page, or a window that has a handle on this one.
    const fake = { postMessage() {}, onmessage: null, start() {}, close() {} };
    let token = '';
    const bridge = win.renderer.window['reinsElectron'] as { connect(t: string): void };
    win.renderer.window['reinsElectron'] = {
      connect(tk: string) {
        token = tk;
        win.renderer.window.deliver({ reins: 'port', token: tk }, [fake], {});
        win.renderer.window.deliver({ reins: 'port', token: 'another-request-0000' }, [fake], win.renderer.window);
        bridge.connect(tk);
      },
    };
    const link = await win.link();
    expect(token).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(a.accepted).toHaveLength(1);

    // Frames cross as they are, text and binary, and the page's document going away closes the main-process end.
    const got: (string | Uint8Array)[] = [];
    a.accepted[0]!.link.onmessage = (d) => got.push(d);
    link.send('{"t":"ping","ts":1}');
    link.send(new Uint8Array([1, 2, 3]));
    await tick();
    expect(got).toEqual(['{"t":"ping","ts":1}', new Uint8Array([1, 2, 3])]);
    // The page was told its own origin as the target, never `*`, where a target origin can name it.
    expect(win.renderer.window.posted.map(([, target]) => target)).toEqual(['app://notes']);

    const mainEnd = a.accepted[0]!.link;
    (win.frame.posted.at(-1)![2][0] as { becomes: { close(): void } }).becomes.close();
    await tick();
    expect(mainEnd.open).toBe(false);

    // Without the preload there is nothing to ask.
    const bare = a.open('app://notes/index.html', 'app://notes');
    delete bare.renderer.window['reinsElectron'];
    expect(await refusal(bare.link())).toBe('E_GONE');
  });
});

describe('SPEC 3: which page of a window is linked, and when', () => {
  it('EL-9 a window is linked only while it shows the page it was registered for, and a window that shows a file has to be registered with its URL', async () => {
    const a = app();
    const home = 'file:///C:/Program%20Files/Notes/index.html';

    // A file window without a URL: every local file has the origin file://, so the window alone says nothing.
    const bare = a.open(home, 'file://');
    a.main.allow(bare.window);
    expect(await refusal(bare.link())).toBe('E_DENIED');
    expect(a.refused.at(-1)).toMatch(/registered without a URL/);
    expect(a.accepted).toHaveLength(0);

    // Registered with its URL: linked, also at another fragment of the same file.
    const win = a.open(home, 'file://');
    a.main.allow(win.window, { url: home });
    await win.link();
    win.frame.url = `${home}#/settings`;
    await win.link();
    expect(a.accepted.map((x) => x.origin)).toEqual(['file://', 'file://']);

    // Another file got into the same window (a link, a dropped file): same origin, same preload, no link.
    for (const other of ['file:///C:/Users/me/Downloads/invoice.html', `${home}.bak`, 'file:///C:/Program%20Files/Notes/other.html?x=index.html', `${home}?mode=admin`]) {
      win.frame.url = other;
      expect(await refusal(win.link()), other).toBe('E_DENIED');
    }
    expect(a.accepted).toHaveLength(2);
    expect(a.refused.at(-1)).toMatch(/another page than the one it was registered for/);

    // What the page says about itself does not count: the URL is the frame's, as Electron reports it.
    a.ipcMain.emit('reins', { sender: win.contents, senderFrame: win.frame }, { token: 'claims-the-right-url', url: home, href: home });
    await tick();
    expect(a.accepted).toHaveLength(2);

    // Several URLs, or a function: the app decides, at connect time.
    const two = a.open('app://notes/editor.html', 'app://notes');
    a.main.allow(two.window, { url: ['app://notes/index.html', 'app://notes/editor.html'] });
    await two.link();
    two.frame.url = 'app://notes/admin.html';
    expect(await refusal(two.link())).toBe('E_DENIED');
    const fn = a.open('app://notes/doc/7', 'app://notes');
    a.main.allow(fn.window, {
      url: (u) => {
        if (u.endsWith('/9')) throw new Error('a predicate that fails counts as no');
        return u.startsWith('app://notes/doc/');
      },
    });
    await fn.link();
    for (const u of ['app://notes/settings', 'app://notes/doc/9']) {
      fn.frame.url = u;
      expect(await refusal(fn.link()), u).toBe('E_DENIED');
    }
    expect(a.accepted).toHaveLength(4);

    // An opaque page is in the same position as a file.
    const opaque = a.open('plain://notes/index.html', 'null');
    a.main.allow(opaque.window);
    expect(await refusal(opaque.link())).toBe('E_DENIED');
  });

  it('EL-10 a window that is not shown gets its link when it is shown; a frame without a parent that is not the page\'s top frame gets none; without context isolation the preload refuses and the page is told why', async () => {
    const a = app();
    // Created hidden, as an app does that shows its window once it has painted.
    const win = a.open('app://notes/index.html', 'app://notes');
    win.window.visible = false;
    a.main.allow(win.window);
    const asking = win.link(1000);
    await tick(100);
    expect(a.accepted).toHaveLength(0);
    expect(a.refused.at(-1)).toMatch(/not shown/);
    win.window.show();
    await asking;
    expect(a.accepted).toHaveLength(1);

    // Never shown: nothing is given, and the page hears that nothing answered.
    const hidden = a.open('app://notes/worker.html', 'app://notes');
    hidden.window.visible = false;
    a.main.allow(hidden.window);
    expect(await refusal(hidden.link(200))).toBe('E_TIMEOUT');
    expect(a.accepted).toHaveLength(1);
    // Unless the app said this window may be a surface unseen.
    const unseen = a.open('app://notes/worker.html', 'app://notes');
    unseen.window.visible = false;
    a.main.allow(unseen.window, { hidden: true });
    await unseen.link();
    expect(a.accepted).toHaveLength(2);

    // A view registered by its contents, not by a window: the same is asked of the window that holds it.
    const view = a.open('app://notes/side.html', 'app://notes');
    view.window.visible = false;
    a.main.allow(view.contents);
    const fromView = view.link(1000);
    await tick(100);
    expect(a.accepted).toHaveLength(2);
    expect(a.refused.at(-1)).toMatch(/not shown/);
    view.window.show();
    await fromView;
    expect(a.accepted).toHaveLength(3);
    // A view that is in no window is seen by nobody: no link, unless the app registered it to be driven unseen.
    const loose = a.open('app://notes/side.html', 'app://notes');
    loose.contents.owner = null;
    a.main.allow(loose.contents);
    expect(await refusal(loose.link(200))).toBe('E_DENIED');
    expect(a.refused.at(-1)).toMatch(/in no window/);
    expect(a.accepted).toHaveLength(3);
    a.main.allow(loose.contents, { hidden: true });
    await loose.link();
    expect(a.accepted).toHaveLength(4);

    // The root of a fenced frame has no parent either. It is not the frame the window shows.
    const top = a.open('app://notes/index.html', 'app://notes');
    a.main.allow(top.window);
    const fenced = new FakeFrame('app://notes/ad.html', 'app://notes', null);
    a.ipcMain.emit('reins', { sender: top.contents, senderFrame: fenced }, { token: 'fenced-frame-token' });
    await tick();
    expect(a.accepted).toHaveLength(4);
    expect(fenced.posted.every(([, , ports]) => ports.length === 0)).toBe(true);
    expect(a.refused.at(-1)).toMatch(/a frame inside the page/);

    // contextIsolation off: Electron has no bridge to offer. The preload says so, to the main process and to the page.
    const frame = new FakeFrame('app://notes/index.html', 'app://notes');
    const contents = new FakeContents(frame);
    const renderer = new FakeRenderer(contents, frame, a.ipcMain);
    let exposed = 0;
    const electron = { ...renderer.electron, contextIsolated: false, contextBridge: { exposeInMainWorld: () => void exposed++ } };
    expect(() => exposeReins(electron, renderer.window as never)).toThrow(NEEDS_ISOLATION);
    expect(exposed).toBe(0);
    a.main.allow(contents);
    const told = electronLink({ window: renderer.window as never, timeoutMs: 200 }).then(
      () => 'a link',
      (e: ReinsError) => `${e.code}: ${e.message}`,
    );
    expect(await told).toBe(`E_DENIED: ${NEEDS_ISOLATION}`);
    expect(a.accepted).toHaveLength(4);
  });
});

describe('SPEC 3: a hub that takes agents only on its socket', () => {
  it('EL-4 with surfaceSockets false a surface is refused on the socket with E_ORIGIN and admitted in-process', async () => {
    t = await startTestHub({
      surfaceSockets: false,
      agents: [{ kid: 'default', key: AGENT_KEY, origins: ['app://notes'] }],
      surfaces: { origins: ['app://notes'] },
    });
    const hello = { manifest: testManifest(), url: 'app://notes/index.html', title: 'Notes' };

    // An allowlisted surface origin is no reason to pass the upgrade any more.
    await expect(
      startTestHub({ surfaceSockets: false, surfaces: { origins: ['http://localhost:5173'] } }).then(async (other) => {
        try {
          return await other.open({ origin: 'http://localhost:5173' });
        } finally {
          await other.close();
        }
      }),
    ).rejects.toBeInstanceOf(UpgradeRefused);

    // An origin the upgrade lets through (it is on an agent credential), and no origin at all.
    for (const origin of ['app://notes', undefined]) {
      const c = await t.open(origin !== undefined ? { origin } : {});
      expect((await handshake(c, { role: 'surface', surface: hello })).answer, String(origin)).toMatchObject({ t: 'bye', code: 'E_ORIGIN' });
    }
    expect(t.hub.broker.info().surfaces).toBe(0);

    // Agents are served as before, and the same page is admitted over a link the app built.
    const agent = await t.agent({ origin: 'app://notes' });
    const a = app();
    a.main.close();
    const real = reinsMain({ ipcMain: a.ipcMain, MessageChannelMain: FakeChannelMain, accept: (link, meta) => t!.hub.broker.accept(link, meta) });
    closers.push(() => real.close());
    const win = a.open('app://notes/index.html', 'app://notes');
    real.allow(win.contents);
    await clientConnect(await win.link(1000), { role: 'surface', name: 'Notes', surface: hello as never });
    await until(() => t!.hub.broker.info().surfaces === 1, 'the in-process surface');
    expect((await agent.ok('surfaces.list')).surfaces.map((s: { origin: string }) => s.origin)).toEqual(['app://notes']);
  });
});

describe('SPEC 3: a link the embedding code built', () => {
  it('EL-14 a surface whose link the embedding code built and vouches for is listed as verified; one linked without that, or over a socket, is not', async () => {
    t = await startTestHub({ surfaceSockets: false, surfaces: { origins: ['app://notes', 'app://other'] } });
    const hello = (id: string, url: string) => ({ role: 'surface' as const, name: id, surface: { manifest: testManifest({ app: { id, name: id } }) as never, url, title: id } });

    // The Electron main process: reinsMain hands the broker a link it made to a window it registered, and says so.
    const a = app();
    a.main.close();
    const metas: object[] = [];
    const real = reinsMain({
      ipcMain: a.ipcMain,
      MessageChannelMain: FakeChannelMain,
      accept: (link, meta) => {
        metas.push(meta);
        t!.hub.broker.accept(link, meta);
      },
    });
    closers.push(() => real.close());
    const win = a.open('app://notes/index.html', 'app://notes');
    real.allow(win.window, { url: 'app://notes/index.html' });
    await clientConnect(await win.link(1000), hello('notes', 'app://notes/index.html'));
    expect(metas).toEqual([{ origin: 'app://notes', vouched: true }]);

    // The same kind of link, built by code that does not vouch for it.
    const [mine, theirs] = (await import('@reins/core')).linkPair();
    t.hub.broker.accept(theirs, { origin: 'app://other' });
    await clientConnect(mine, hello('other', 'app://other/index.html'));

    const agent = await t.agent();
    const listed = (await agent.ok('surfaces.list')).surfaces as { app: { id: string }; verified: boolean }[];
    expect(listed.map((s) => [s.app.id, s.verified])).toEqual([
      ['notes', true],
      ['other', false],
    ]);
  });

  it('EL-14 nothing a surface writes on a socket makes it verified: only a key does', async () => {
    t = await startTestHub({ surfaces: { origins: ['app://notes'] } });
    const c = await t.open({ origin: 'app://notes' });
    const hs = await handshake(c, {
      role: 'surface',
      surface: { manifest: testManifest(), url: 'app://notes/index.html', title: 'Notes' },
      edit: (h) => Object.assign(h, { vouched: true, verified: true, meta: { vouched: true } }),
    });
    expect(hs.welcome).toBeTruthy();
    c.live();
    const agent = await t.agent();
    expect((await agent.ok('surfaces.list')).surfaces.map((s: { verified: boolean }) => s.verified)).toEqual([false]);
  });
});

describe('SPEC 15: reins-electron', () => {
  it('EL-5 a debugging port that is not on a loopback address is refused before any connection', () => {
    for (const ok of ['9222', '127.0.0.1:9222', 'localhost:9222', '[::1]:9222', 'http://127.0.0.1:9222', 'ws://127.0.0.1:9222/devtools/browser/abc', '127.8.9.1:9222']) {
      expect(() => debugEndpoint(ok), ok).not.toThrow();
    }
    expect(debugEndpoint('9222')).toEqual({ host: '127.0.0.1', port: 9222 });
    expect(debugEndpoint('ws://localhost:9222/devtools/browser/abc').ws).toBe('ws://localhost:9222/devtools/browser/abc');
    for (const bad of ['192.168.1.10:9222', 'example.com:9222', 'ws://10.0.0.5:9222/devtools/browser/abc', 'http://[2001:db8::1]:9222', '0.0.0.0:9222', '127.0.0.1.example.com:9222', 'localhost.example.com:9222']) {
      expect(() => debugEndpoint(bad), bad).toThrow(/loopback/);
    }
    for (const bad of ['', '0', '70000', 'https://127.0.0.1:9222', '127.0.0.1']) expect(() => debugEndpoint(bad), bad).toThrow();
  });

  it('EL-11 when the command stops, every driver it loaded is told to stop for good, also one that has a socket of its own; the script is taken out of documents to come', async () => {
    const browser = new FakeBrowser([{ targetId: 'T1', type: 'page', url: 'app://notes/index.html', title: 'Notes' }]);
    const cdp = new Cdp(browser.transport);
    const told: { context: number | undefined; message: any }[] = [];
    browser.run = (expression, context) => {
      const m = /\?\.\((.*)\)$/s.exec(expression);
      if (m) told.push({ context, message: JSON.parse(m[1]!) });
    };
    // A hub elsewhere, reached by the page's own socket: the injector carries nothing for it and holds no channel.
    const adoption = await adopt({ cdp, pageSource: '/* the bundle */', app: { id: 'notes', name: 'Notes' }, connect: { hub: 'ws://127.0.0.1:7346', transport: 'ws' } });
    closers.push(() => cdp.close());
    const session = browser.calls.find((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument')!.sessionId!;
    const one = browser.world(session, 'app://notes');
    const two = browser.world(session, 'app://notes');
    browser.bindingCalled(session, one, BINDING, { op: 'hello', href: 'app://notes/index.html', title: 'Notes' });
    await tick();
    told.length = 0;

    await adoption.stop();
    // Both worlds heard it, the one that never said hello included.
    const stops = told.filter((x) => x.message.op === 'stop');
    expect(stops.map((x) => x.context).sort()).toEqual(expect.arrayContaining([one, two]));
    expect(stops[0]!.message.why).toMatch(/has stopped/);
    // Documents the app loads from now on get no script and no function.
    const of = (method: string) => browser.calls.filter((c) => c.method === method);
    expect(of('Page.removeScriptToEvaluateOnNewDocument').map((c) => c.params)).toEqual([{ identifier: 'script-1' }]);
    expect(of('Runtime.removeBinding').map((c) => c.params)).toEqual([{ name: BINDING }]);
    // And nothing more is carried: a call that arrives afterwards opens nothing.
    told.length = 0;
    browser.bindingCalled(session, one, BINDING, { op: 'open', ch: 5, kind: 'relay' });
    await tick();
    expect(told).toEqual([]);
  });

  it('EL-12 the injector goes by the document, not the tab: --match is asked for every document, a closed link is replaced, and what it logs is an origin', async () => {
    const browser = new FakeBrowser([{ targetId: 'T1', type: 'page', url: 'http://127.0.0.1:9120/?token=secret-in-the-query', title: 'Hermes' }]);
    const cdp = new Cdp(browser.transport);
    const links: { link: Link; url: string }[] = [];
    const log: string[] = [];
    const stopped: (number | undefined)[] = [];
    browser.run = (expression, context) => {
      if (expression.includes('"op":"stop"')) stopped.push(context);
    };
    const adoption = await adopt({
      cdp,
      pageSource: '/* the bundle */',
      app: { id: 'hermes-webapp', name: 'Hermes' },
      connect: { link: (link, page) => (links.push({ link, url: page.url }), true) },
      match: (target) => target.type === 'page' && target.url.includes('127.0.0.1:9120'),
      log: (l) => log.push(l),
    });
    closers.push(() => {
      adoption.close();
      cdp.close();
    });
    const session = browser.calls.find((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument')!.sessionId!;
    const first = browser.world(session, 'http://127.0.0.1:9120');
    browser.bindingCalled(session, first, BINDING, { op: 'hello', href: 'http://127.0.0.1:9120/?token=secret-in-the-query', title: 'Hermes' });
    browser.bindingCalled(session, first, BINDING, { op: 'open', ch: 1, kind: 'link' });
    await tick();
    expect(links).toHaveLength(1);

    // The broker ends the link (a missed heartbeat, a limit). The document asks again and is given another.
    links[0]!.link.close();
    await tick();
    browser.bindingCalled(session, first, BINDING, { op: 'open', ch: 2, kind: 'link' });
    await tick();
    expect(links).toHaveLength(2);
    expect(adoption.pages()).toHaveLength(1);

    // The person types another address into the same tab: a new document in the same target. It is not adopted, and is told to stop.
    browser.event('Target.targetInfoChanged', { targetInfo: { targetId: 'T1', type: 'page', url: 'https://bank.example/account?id=42', title: 'Bank' } });
    const second = browser.world(session, 'https://bank.example');
    browser.bindingCalled(session, second, BINDING, { op: 'hello', href: 'https://bank.example/account?id=42', title: 'Bank' });
    browser.bindingCalled(session, second, BINDING, { op: 'open', ch: 1, kind: 'link' });
    await tick();
    expect(links).toHaveLength(2);
    expect(stopped).toContain(second);

    // Lines for the person name origins. A path or a query, where secrets travel, is in none of them.
    expect(log.some((l) => l.includes('http://127.0.0.1:9120'))).toBe(true);
    expect(log.some((l) => l.includes('https://bank.example'))).toBe(true);
    for (const l of log) expect(l).not.toMatch(/secret-in-the-query|account|id=42|\?/);
  });

  it('EL-13 a hub the pages are to join is on a loopback address, or it is not dialled', async () => {
    const browser = new FakeBrowser([]);
    const cdp = new Cdp(browser.transport);
    closers.push(() => cdp.close());
    const join = (hub: string) => adopt({ cdp, pageSource: '', app: { id: 'notes', name: 'Notes' }, connect: { hub, transport: 'bridge' } });
    for (const hub of ['ws://hub.example:7346', 'ws://192.168.1.10:7346', 'ws://127.0.0.1.example.com:7346', 'ws://user:pw@127.0.0.1:7346', 'wss://127.0.0.1:7346', 'http://127.0.0.1:7346', 'not a url']) {
      await expect(join(hub), hub).rejects.toThrow(/loopback|ws:\/\/|credentials/);
    }
    expect(browser.calls).toEqual([]);
    for (const hub of ['ws://127.0.0.1:7346', 'ws://localhost:7346/', 'ws://[::1]:7346']) (await join(hub)).close();
  });

  it('EL-8 an adopted page runs under the guarded profile and offers the person no level that loosens, unless whoever adopted it listed levels', async () => {
    // What the page's driver is created with, and what that puts on offer (section 12): the
    // two levels that only tighten, also in front of a hub that offers every level.
    const plain = resolvePolicy(pagePolicy());
    expect(plain.profile).toBe('guarded');
    expect(plain.attach).toBe('confirm');
    expect(plain.human.panel).toBe(true);
    expect(capLevels(plain.human.levels, [...LEVELS])).toEqual(['strict', 'ask']);
    // Listed levels are offered only as far as the hub offers them too; scopes only narrow.
    const chosen = resolvePolicy(pagePolicy({ levels: ['auto'], scopes: ['observe', 'chat'] }));
    expect(capLevels(chosen.human.levels, [...LEVELS])).toEqual(['strict', 'ask', 'auto']);
    expect(capLevels(chosen.human.levels, [])).toEqual(['strict', 'ask']);
    expect(chosen.scopes).toEqual(['observe', 'chat']);

    // And that is what reaches the page: the configuration in the script of every new document.
    for (const [options, levels] of [
      [{}, []],
      [{ levels: ['auto', 'bypass'] as ('auto' | 'bypass')[] }, ['auto', 'bypass']],
    ] as const) {
      const browser = new FakeBrowser([{ targetId: 'T1', type: 'page', url: 'app://notes/index.html', title: 'Notes' }]);
      const cdp = new Cdp(browser.transport);
      const adoption = await adopt({ cdp, pageSource: '/* the bundle */', app: { id: 'notes', name: 'Notes' }, connect: { link: () => true }, ...options });
      const source = browser.calls.find((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument')!.params.source as string;
      expect(JSON.parse(source.slice(source.indexOf('start(') + 6, -2)).levels).toEqual(levels);
      adoption.close();
      cdp.close();
    }
  });

  it("EL-6 the driver's script and the function that carries its frames are put in a world of their own, in every new document", async () => {
    const browser = new FakeBrowser([{ targetId: 'T1', type: 'page', url: 'app://notes/index.html', title: 'Notes' }]);
    const cdp = new Cdp(browser.transport);
    const links: { link: Link; origin: string }[] = [];
    const adoption = await adopt({
      cdp,
      pageSource: '/* the bundle */',
      app: { id: 'notes', name: 'Notes' },
      connect: {
        link: (link, page) => {
          links.push({ link, origin: page.origin });
          return page.origin === 'app://notes';
        },
      },
    });
    closers.push(() => {
      adoption.close();
      cdp.close();
    });
    const of = (method: string) => browser.calls.filter((c) => c.method === method);

    // The function exists in the driver's world only: the page's own scripts never see it.
    const world = of('Runtime.addBinding')[0]!.params.executionContextName as string;
    expect(of('Runtime.addBinding').map((c) => c.params)).toEqual([{ name: BINDING, executionContextName: world }]);
    // Named afresh for each adoption: a script of the app cannot make a world of that name and be handed the function.
    expect(world.startsWith(WORLD_PREFIX)).toBe(true);
    expect(world.slice(WORLD_PREFIX.length)).toMatch(/^[A-Za-z0-9_-]{16}$/);
    // The script runs in that world, in each document the page loads from now on, and in the one it shows now.
    const script = of('Page.addScriptToEvaluateOnNewDocument');
    expect(script).toHaveLength(1);
    expect(script[0]!.params.worldName).toBe(world);
    expect(script[0]!.params.source).toContain('"mode":"link"');
    expect(of('Page.createIsolatedWorld')[0]!.params.worldName).toBe(world);
    const session = script[0]!.sessionId!;

    // A window that opens later is prepared the same way; a DevTools window is left alone.
    browser.attach({ targetId: 'T2', type: 'page', url: 'app://notes/second.html', title: 'Second' });
    browser.attach({ targetId: 'T3', type: 'page', url: 'devtools://devtools/bundled/inspector.html', title: 'DevTools' });
    browser.attach({ targetId: 'T4', type: 'webview', url: 'https://example.com/', title: 'Guest' });
    await tick();
    expect(of('Runtime.addBinding')).toHaveLength(2);
    expect(of('Page.addScriptToEvaluateOnNewDocument')).toHaveLength(2);

    // A page's link goes to the broker under the origin the debugging connection reports for its world.
    const ctx = browser.world(session, 'app://notes');
    browser.bindingCalled(session, ctx, BINDING, { op: 'hello', href: 'app://notes/index.html', title: 'Notes' });
    browser.bindingCalled(session, ctx, BINDING, { op: 'open', ch: 1, kind: 'link' });
    await tick();
    expect(links.map((l) => l.origin)).toEqual(['app://notes']);
    expect(adoption.pages()).toEqual([{ origin: 'app://notes', url: 'app://notes/index.html', title: 'Notes' }]);

    // A call under any other name, or from a world that never said hello, opens nothing.
    const other = browser.world(session, 'https://evil.example', 'page');
    browser.bindingCalled(session, other, '__somethingElse', { op: 'open', ch: 2, kind: 'link' });
    browser.bindingCalled(session, other, BINDING, { op: 'open', ch: 3, kind: 'link' });
    // Nor does a call from a context the injector never saw as a world of its own, whatever
    // it says about itself: a world called "reins", the page's main world, a made-up id.
    const old = browser.world(session, 'app://notes', 'reins');
    for (const context of [other, old, 4242]) {
      browser.bindingCalled(session, context, BINDING, { op: 'hello', href: 'app://notes/index.html', title: 'Notes' });
      browser.bindingCalled(session, context, BINDING, { op: 'open', ch: 9, kind: 'link' });
    }
    await tick();
    expect(links).toHaveLength(1);
    expect(adoption.pages()).toHaveLength(1);

    // The document goes: its link ends with it.
    browser.event('Runtime.executionContextDestroyed', { executionContextId: ctx }, session);
    await tick();
    expect(links[0]!.link.open).toBe(false);
    expect(adoption.pages()).toEqual([]);
  });
});

describe('SPEC 3 and 15: reins-electron and a debugging port', () => {
  const folders: string[] = [];
  afterEach(() => {
    for (const d of folders.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  /** What the command needs on disk: a bundle to load, and a place for its token. */
  const files = () => {
    const dir = mkdtempSync(join(tmpdir(), 'reins-el-port-'));
    folders.push(dir);
    writeFileSync(join(dir, 'bundle.js'), 'var ReinsAdopt = { start() {} };');
    return { bundle: join(dir, 'bundle.js'), token: join(dir, 'token') };
  };
  /** Run the command with a port, on an executable that is played by `child`. `started` is what that executable does once it runs. */
  const command = async (port: number, child: FakeChild, started: () => void = () => {}, extra: string[] = []) => {
    const { bundle, token } = files();
    const out: string[] = [];
    const err: string[] = [];
    let stop: () => void = () => {};
    const stopSignal = new Promise<void>((r) => (stop = r));
    let spawned = 0;
    const done = runElectron(['--debug-port', String(port), '--port', String(await freePort()), '--token-file', token, '--no-announce', '--bundle', bundle, ...extra, '--', 'app.exe'], {
      out: (text) => out.push(text.trim()),
      err: (text) => err.push(text.trim()),
      spawn: () => {
        spawned++;
        setTimeout(started, 30);
        return child as never;
      },
      stopSignal,
      closeWaitMs: 600,
      env: {},
    });
    return { done, out, err, stop, spawned: () => spawned };
  };

  it('EL-16 a page adopted through a debugging port gets no surface key, and its configuration says that its hub is not to be taken as verified', async () => {
    const configOf = async (exclusive: boolean | undefined) => {
      const browser = new FakeBrowser([{ targetId: 'T1', type: 'page', url: 'app://notes/index.html', title: 'Notes' }]);
      const cdp = new Cdp(browser.transport);
      const adoption = await adopt({ cdp, pageSource: 'BUNDLE', app: { id: 'notes', name: 'Notes' }, connect: { link: () => true }, ...(exclusive !== undefined && { exclusive }) });
      const source = browser.calls.find((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument')!.params.source as string;
      adoption.close();
      cdp.close();
      return JSON.parse(source.slice(source.indexOf('start(') + 6, -2)) as { verified?: boolean };
    };
    // A pipe is the command's alone: nothing is said, and the page takes the link as its hub's own.
    expect((await configOf(undefined)).verified).toBeUndefined();
    expect((await configOf(true)).verified).toBeUndefined();
    // A port is everybody's.
    expect((await configOf(false)).verified).toBe(false);

    // A key in such a page could be read back through the port: it is not put there, by the library or by the command.
    const browser = new FakeBrowser([{ targetId: 'T1', type: 'page', url: 'app://notes/index.html', title: 'Notes' }]);
    const cdp = new Cdp(browser.transport);
    closers.push(() => cdp.close());
    await expect(adopt({ cdp, pageSource: 'BUNDLE', app: { id: 'notes', name: 'Notes' }, connect: { hub: 'ws://127.0.0.1:7346', key: 'k'.repeat(43) }, exclusive: false })).rejects.toThrow(/debugging port/);
    expect(browser.calls.some((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument')).toBe(false);
    for (const port of [['--attach', '9222'], ['--debug-port', '9222', '--', 'app']]) {
      expect(() => parseArgs(['--hub', 'ws://127.0.0.1:7346', '--surface-key-file', 'key.txt', ...port]), port.join(' ')).toThrow(UsageError);
    }
  });

  it('EL-17 with --debug-port the app is the browser behind the port: a starter that leaves does not end the command, and the command closes that browser over the port when it stops', async () => {
    const port = await freePort();
    const child = new FakeChild();
    // The executable is a starter: it starts the real app, which opens the port, and is gone at once.
    let app!: FakeDebugPort;
    const run = await command(port, child, () => {
      void FakeDebugPort.start({ port }).then((a) => {
        app = a;
        closers.push(() => void a.stop());
        child.exit(0);
      });
    });
    await until(() => run.out.some((l) => /adopting; the app ends when this command ends/.test(l)), 'the command to adopt', 10_000);
    await until(() => run.out.some((l) => /the process this command started has ended/.test(l)), 'the command to notice the starter is gone');
    // The command goes on: the app is there, behind its port.
    const state = await Promise.race([run.done.then(() => 'ended'), tick(400).then(() => 'running')]);
    expect(state).toBe('running');
    expect(app.commands).not.toContain('Browser.close');

    run.stop();
    expect(await run.done).toBe(0);
    // The app was closed over the port, not by the number of a process that is long gone.
    expect(app.commands).toContain('Browser.close');
    expect(app.running).toBe(false);
    expect(await portBrowser({ host: '127.0.0.1', port }, 300)).toBeUndefined();
    expect(child.killed).toBe(0);
    expect(run.err.join(' ')).not.toMatch(/STILL/);
  });

  it('EL-17 an app that does not close when asked over its port is said to be still there, and the command ends with 1; a port that already answers is refused, and the browser behind it is left alone', async () => {
    const port = await freePort();
    const child = new FakeChild();
    const stubborn = await FakeDebugPort.start({ port, obedient: false });
    closers.push(() => void stubborn.stop());

    // Another app has that port already: the command starts nothing, and closes nothing.
    const refused = await command(port, child);
    expect(await refused.done).toBe(1);
    expect(refused.err.join(' ')).toMatch(/a debugging port already answers at 127\.0\.0\.1:\d+/);
    expect(refused.spawned()).toBe(0);
    expect(stubborn.commands).toEqual([]);
    await stubborn.stop();

    // The app this command starts takes Browser.close and stays.
    let app!: FakeDebugPort;
    const run = await command(port, new FakeChild(), () => {
      void FakeDebugPort.start({ port, obedient: false }).then((a) => {
        app = a;
        closers.push(() => void a.stop());
      });
    });
    await until(() => run.out.some((l) => /adopting; the app ends when this command ends/.test(l)), 'the command to adopt', 10_000);
    run.stop();
    expect(await run.done).toBe(1);
    expect(app.commands.filter((m) => m === 'Browser.close').length).toBeGreaterThanOrEqual(2);
    expect(run.err.join(' ')).toMatch(new RegExp(`STILL RUNNING and its debugging port ${port} is STILL OPEN`));
  });

  it('EL-17 the watcher learns that the command is gone from its input, not from a process id: it then closes the browser behind the port, and an instance of the same app that comes up after it, and leaves another browser alone', async () => {
    const port = await freePort();
    const app = await FakeDebugPort.start({ port, userAgent: 'Fake/1.0 Notes/0.1' });
    closers.push(() => void app.stop());
    const input = new PassThrough();
    const seen: string[] = [];
    const err: string[] = [];
    const watching = runWatcher([String(port)], { input, err: (text) => err.push(text), lingerMs: 2500, seen: (what) => seen.push(what) });
    input.write(`browser ${JSON.stringify({ id: app.id, product: app.product, userAgent: app.userAgent })}\n`);

    // While the command lives, the watcher does nothing.
    await tick(700);
    expect(app.commands).toEqual([]);

    // The command is killed: its end of the pipe closes.
    input.end();
    await until(() => !app.running, 'the app to be closed over its port');
    expect(app.commands).toEqual(['Browser.close']);
    // The app had started itself again: the same app, another browser, the same port.
    const again = await FakeDebugPort.start({ port, userAgent: 'Fake/1.0 Notes/0.1' });
    closers.push(() => void again.stop());
    await until(() => !again.running, 'the instance that came up afterwards to be closed');
    // Something else takes the port next: not the app, not the watcher's to close.
    const other = await FakeDebugPort.start({ port, userAgent: 'Fake/1.0 Another app/9' });
    closers.push(() => void other.stop());
    expect(await watching).toBe(0);
    expect(other.commands).toEqual([]);
    expect(other.running).toBe(true);
    expect(seen.filter((s) => s === 'closed')).toHaveLength(2);
    expect(seen).toContain('other');
    expect(err).toEqual([]);
  });

  it('EL-17 a watcher whose app does not close says so, and a watcher that was never told which browser it is closes the one on the port it was given', async () => {
    const port = await freePort();
    const stubborn = await FakeDebugPort.start({ port, obedient: false });
    closers.push(() => void stubborn.stop());
    const input = new PassThrough();
    const err: string[] = [];
    // Killed before it learned anything of the browser: the command had found the port free and only just started the app.
    input.end();
    expect(await runWatcher([String(port)], { input, err: (text) => err.push(text), lingerMs: 300 })).toBe(1);
    expect(stubborn.commands).toContain('Browser.close');
    expect(err.join(' ')).toMatch(new RegExp(`its debugging port ${port} is still open`));
    // A command that ended in order says so first: the watcher gives the terminal back, and looks at the port all the same.
    const after = new PassThrough();
    let released = 0;
    const said: string[] = [];
    const quiet = runWatcher([String(port)], { input: after, err: (text) => said.push(text), release: () => void released++, lingerMs: 300 });
    after.write('done\n');
    await tick(100);
    expect(released).toBe(1);
    const asked = stubborn.commands.length;
    after.end();
    expect(await quiet).toBe(1);
    expect(stubborn.commands.length).toBeGreaterThan(asked);
    expect(said).toEqual([]);
    // A port that is not on a loopback address is not looked at.
    expect(await runWatcher(['192.0.2.10:9222'], { input: new PassThrough(), err: () => {} })).toBe(2);
  });

  it('EL-18 --match names an origin, or a URL and what lies under it: a document does not match because its URL contains the text', async () => {
    const browser = new FakeBrowser([{ targetId: 'T1', type: 'page', url: 'http://127.0.0.1:9120/', title: 'Hermes' }]);
    const cdp = new Cdp(browser.transport);
    const offered: string[] = [];
    const log: string[] = [];
    const matches = urlMatcher('http://127.0.0.1:9120');
    const adoption = await adopt({
      cdp,
      pageSource: '/* the bundle */',
      app: { id: 'hermes-webapp', name: 'Hermes' },
      // A hub that admits widely: the match is then the only gate.
      connect: { link: (_link, page) => (offered.push(page.origin), true) },
      log: (l) => log.push(l),
      match: (target) => target.type === 'page' && matches(target.url),
    });
    closers.push(() => {
      adoption.close();
      cdp.close();
    });
    const session = browser.calls.find((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument')!.sessionId!;
    let ch = 0;
    const load = async (url: string) => {
      browser.event('Target.targetInfoChanged', { targetInfo: { targetId: 'T1', type: 'page', url, title: 'x' } });
      const ctx = browser.world(session, new URL(url).origin);
      browser.bindingCalled(session, ctx, BINDING, { op: 'hello', href: url, title: 'x' });
      browser.bindingCalled(session, ctx, BINDING, { op: 'open', ch: ++ch, kind: 'link' });
      await tick();
    };
    // The page it was started for.
    await load('http://127.0.0.1:9120/chat');
    expect(offered).toEqual(['http://127.0.0.1:9120']);
    // The tab goes elsewhere, to documents that repeat the text in their query, fragment and path.
    for (const url of ['https://bank.example/login?next=127.0.0.1:9120', 'https://evil.example/#127.0.0.1:9120', 'https://files.example/127.0.0.1:9120/index.html', 'https://bank.example/?next=http://127.0.0.1:9120/']) await load(url);
    expect(offered).toEqual(['http://127.0.0.1:9120']);
    expect(log.filter((l) => /does not match what this command adopts/.test(l))).toHaveLength(4);
    // And back.
    await load('http://127.0.0.1:9120/');
    expect(offered).toEqual(['http://127.0.0.1:9120', 'http://127.0.0.1:9120']);
    // The command line takes only what can be read that way.
    expect(() => parseArgs(['--match', '127.0.0.1:9120', '--attach', '9222'])).toThrow(UsageError);
  });
});
