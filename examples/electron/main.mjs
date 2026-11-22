// Notes: a small Electron app that is a Reins surface.
//
//   npx electron .             the window is a surface; agents reach the hub in this process
//   npx electron . --file      the same, with the page loaded from file:// instead of app://
//   npx electron . --foreign   no Reins at all: the app as somebody else might have written
//                              it, for `reins-electron` to adopt (see README.md)
//
// Two more switches exist for trying things out: --no-csp serves the page without its
// Content-Security-Policy, and --no-devtools opens the window with `devTools: false`.
//
// The main process hosts the hub. Agents outside reach it on loopback, with a token; the
// window reaches it over a MessagePort that never leaves this app, so the hub's socket is
// closed to surfaces and no page anywhere else can pose as this one.
import { app, BrowserWindow, ipcMain, MessageChannelMain, net, protocol } from 'electron';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { announceHub, loadOrCreateSecret, shellEntry, startHub, withdrawHub, writeLauncher } from '@reins/hub';
import { preloadPath, reinsMain } from '@reins/electron';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');
const flag = (name) => app.commandLine.hasSwitch(name);
const foreign = flag('foreign');
const fromFile = flag('file');
const hubPort = Number(app.commandLine.getSwitchValue('hub-port') || 7346);

// A scheme of its own gives the page a real origin, `app://notes`, which the hub can name.
// `standard` is what makes Chromium treat it like http: hosts, relative URLs, an origin.
// This has to happen before the app is ready.
const SCHEME = 'app';
const ORIGIN = fromFile ? 'file://' : `${SCHEME}://notes`;
protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

/** The one page this app has: what the window is registered for, and all it may navigate to. */
const PAGE = fromFile ? pathToFileURL(path.join(here, 'renderer', 'index.html')).href : `${ORIGIN}/index.html`;

/**
 * The hub's policy. The page's driver has the same one (renderer/app.js); where the two
 * differ, the stricter wins.
 *
 * `chatRelay` is set here on purpose. Whether agents attached to the same page hear each
 * other in its chat is the app's to say: under the guarded profile the person switches it
 * on in the Chat tab, and two-agents.mjs is a demonstration of exactly that conversation,
 * so Notes, as the app, says yes for its own page. An app that does not want agents to
 * talk to each other leaves the profile's default, or says false.
 */
const POLICY = { profile: 'guarded', chatRelay: true };

/** Files the page may load: its own, and the two Reins bundles it imports. */
const FILES = new Map([
  ['/', path.join(here, 'renderer', 'index.html')],
  ['/index.html', path.join(here, 'renderer', 'index.html')],
  ['/app.js', path.join(here, 'renderer', 'app.js')],
  ['/style.css', path.join(here, 'renderer', 'style.css')],
  ['/reins/reins-driver.js', path.join(repo, 'dist', 'bundle', 'reins-driver.js')],
  ['/reins/reins-electron.js', path.join(repo, 'dist', 'bundle', 'reins-electron.js')],
]);

// Electron holds back `ready` until this module has loaded, so nothing above awaits it.
app.whenReady().then(main, (e) => {
  console.error(e);
  app.exit(1);
});

async function main() {
  protocol.handle(SCHEME, (request) => {
    const url = new URL(request.url);
    const file = url.host === 'notes' ? FILES.get(url.pathname) : undefined;
    if (!file) return new Response('not found', { status: 404 });
    if (flag('no-csp') && file.endsWith('index.html')) {
      return readFile(file, 'utf8').then((html) => new Response(html.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, ''), { headers: { 'Content-Type': 'text/html; charset=utf-8' } }));
    }
    return net.fetch(pathToFileURL(file).href);
  });

  let reins;
  if (!foreign) {
    // The token agents authenticate with. Created owner-only on first run, reused afterwards.
    const tokenFile = path.join(app.getPath('userData'), 'reins-token');
    const { key } = loadOrCreateSecret(tokenFile, 'token', 32);
    const hub = await startHub({
      port: hubPort,
      agents: [{ kid: 'default', key }],
      surfaces: { origins: [ORIGIN] },
      // Surfaces come in over the port below, never over the socket.
      surfaceSockets: false,
      policy: POLICY,
    });
    console.log(`reins: hub for agents on ${hub.url}, token file ${tokenFile}`);

    // Tell agents on this machine where the hub is (never the token itself), and leave the
    // launcher, so `node "$HOME/.reins/reins.mjs" reins_attach` works from any folder.
    try {
      announceHub({ url: hub.url, port: hub.port, pid: process.pid, started: new Date().toISOString(), profile: 'guarded', origins: [ORIGIN], tokenFile });
      const entry = shellEntry(path.join(repo, 'packages', 'hub', 'dist'));
      if (entry) writeLauncher(entry);
    } catch (e) {
      console.warn(`reins: could not announce the hub: ${e.message}`);
    }
    app.on('will-quit', () => {
      withdrawHub(hub.port, process.pid);
      void hub.close();
    });

    reins = reinsMain({
      ipcMain,
      MessageChannelMain,
      accept: (link, meta) => hub.broker.accept(link, meta),
      onRefused: (reason) => console.warn(`reins: refused a link: ${reason}`),
      // While an agent's request waits for an answer and this window is not in front, its
      // taskbar button flashes and the app's icon carries the count (where the platform has
      // one). Nothing takes the focus. The page reports the counts (renderer/app.js).
      attention: { app },
    });
  }

  const win = new BrowserWindow({
    width: 900,
    height: 640,
    title: 'Notes',
    webPreferences: {
      // The defaults Electron recommends, spelled out: the page gets no Node and no Electron.
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      ...(flag('no-devtools') && { devTools: false }),
      ...(foreign ? {} : { preload: preloadPath }),
    },
  });
  // Only this window may ask for a link, and only while it shows this page. The URL matters
  // most when the page is a file: every local file has the origin file://, so without it
  // any other file that got into the window would be linked as Notes. A window that
  // reloads asks again by itself.
  reins?.allow(win, { url: PAGE });
  // Nothing in this app opens other pages, and its window goes nowhere but to its own page:
  // a link, a dropped file or a redirect is refused here, before the check above ever runs.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    if (url.split('#')[0] !== PAGE) event.preventDefault();
  });

  await win.loadURL(PAGE);
  console.log(`notes: window loaded from ${ORIGIN}${foreign ? ' (no Reins in this app)' : ''}`);
}

app.on('window-all-closed', () => app.quit());
