// For scripts/smoke-electron.mjs, scenario `windows`: an Electron main process that opens a
// window in each way the guide speaks of, registers it with reinsMain, and prints what the
// page in it was told when it asked for a link. One JSON object per line, behind "WINDOWS ".
//
//   electron scripts/smoke/electron-windows.cjs --user-data-dir=<throwaway>
//
// The page is other-file.html: it asks through the preload and writes the answer in its title.
const { app, BrowserWindow, WebContentsView, ipcMain, MessageChannelMain } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = path.resolve(__dirname, '..', '..');
const page = pathToFileURL(path.join(__dirname, 'other-file.html')).href;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Windows come and go here: do not quit when the last one closes.
app.on('window-all-closed', () => {});

app.whenReady().then(async () => {
  const { reinsMain, preloadPath } = await import(pathToFileURL(path.join(root, 'packages', 'electron', 'dist', 'index.js')).href);
  const accepted = [];
  const refused = [];
  const reins = reinsMain({ ipcMain, MessageChannelMain, accept: (link, meta) => accepted.push(meta.origin), onRefused: (why) => refused.push(why) });

  /** The title of a page: of a window, or of a view's contents. */
  const title = (win) => (win.webContents ?? win).executeJavaScript('document.title').catch(() => '');
  /** What the page was told, once it was told something, or what it says after `ms`. */
  const answer = async (win, ms = 2500) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
      const t = await title(win);
      if (t.startsWith('ANSWER')) return t;
    }
    return title(win);
  };
  /** Open a window, register it, load the page. */
  const open = async (prefs, register, windowOptions = {}) => {
    const win = new BrowserWindow({ width: 420, height: 320, ...windowOptions, webPreferences: { preload: preloadPath, nodeIntegration: false, ...prefs } });
    const seen = { preloadError: null };
    win.webContents.on('preload-error', (_e, _file, error) => (seen.preloadError = String(error && error.message).slice(0, 200)));
    register(win);
    await win.loadURL(page).catch(() => {});
    return { win, seen };
  };
  const report = (name, o) => console.log('WINDOWS ' + JSON.stringify({ name, ...o }));
  const ports = () => accepted.length;

  try {
    {
      const before = ports();
      const { win, seen } = await open({ contextIsolation: true, sandbox: true }, (w) => reins.allow(w, { url: page }));
      report('shown, isolated, sandboxed, registered with its URL', { type: win.webContents.getType(), visible: win.isVisible(), page: await answer(win), ports: ports() - before, origin: accepted.at(-1), preloadError: seen.preloadError, why: refused.at(-1) });
      win.destroy();
    }
    {
      const before = ports();
      const { win } = await open({ contextIsolation: true, sandbox: true }, (w) => reins.allow(w));
      report('a file window registered without a URL', { page: await answer(win), ports: ports() - before, why: refused.at(-1) });
      win.destroy();
    }
    {
      const before = ports();
      const { win } = await open({ contextIsolation: true, sandbox: true }, (w) => reins.allow(w, { url: `${page}.other` }));
      report('a window registered for another file', { page: await answer(win), ports: ports() - before, why: refused.at(-1) });
      win.destroy();
    }
    {
      const before = ports();
      const { win, seen } = await open({ contextIsolation: false, sandbox: true }, (w) => reins.allow(w, { url: page }));
      report('contextIsolation false', { page: await answer(win, 1200), ports: ports() - before, preloadError: seen.preloadError });
      win.destroy();
    }
    {
      const before = ports();
      const { win, seen } = await open({ contextIsolation: true, sandbox: false }, (w) => reins.allow(w, { url: page }));
      report('sandbox false', { page: await answer(win), ports: ports() - before, preloadError: seen.preloadError });
      win.destroy();
    }
    {
      const before = ports();
      const { win } = await open({ contextIsolation: true, sandbox: true }, (w) => reins.allow(w, { url: page }), { show: false });
      const hiddenPage = await answer(win, 1500);
      const whileHidden = ports() - before;
      win.show();
      report('created with show: false, then shown', { whileHidden, hiddenPage, why: refused.at(-1), page: await answer(win), ports: ports() - before });
      win.destroy();
    }
    {
      const before = ports();
      const { win } = await open({ contextIsolation: true, sandbox: true }, (w) => reins.allow(w, { url: page, hidden: true }), { show: false });
      report('show: false, registered with hidden: true', { page: await answer(win), ports: ports() - before });
      win.destroy();
    }
    {
      const before = ports();
      const { win } = await open({ contextIsolation: true, sandbox: true, offscreen: true }, (w) => reins.allow(w, { url: page, hidden: true }), { show: false });
      report('offscreen', { type: win.webContents.getType(), page: await answer(win), ports: ports() - before, why: refused.at(-1) });
      win.destroy();
    }
    // A view registered by its webContents, not by a window: the window is the one that holds the view when its page asks.
    if (typeof WebContentsView === 'function') {
      const prefs = { preload: preloadPath, nodeIntegration: false, contextIsolation: true, sandbox: true };
      {
        const before = ports();
        const host = new BrowserWindow({ width: 420, height: 320, show: false });
        const view = new WebContentsView({ webPreferences: prefs });
        host.contentView.addChildView(view);
        view.setBounds({ x: 0, y: 0, width: 400, height: 300 });
        reins.allow(view.webContents, { url: page });
        await view.webContents.loadURL(page).catch(() => {});
        const hiddenPage = await answer(view.webContents, 1500);
        const whileHidden = ports() - before;
        host.show();
        report('a view registered by its webContents, in a window that is not shown, then shown', { whileHidden, hiddenPage, why: refused.at(-1), page: await answer(view.webContents), ports: ports() - before });
        host.destroy();
      }
      {
        const before = ports();
        const view = new WebContentsView({ webPreferences: prefs });
        reins.allow(view.webContents, { url: page });
        await view.webContents.loadURL(page).catch(() => {});
        report('a view in no window', { page: await answer(view.webContents, 1500), ports: ports() - before, why: refused.at(-1) });
        view.webContents.close();
      }
    }
  } catch (e) {
    console.log('WINDOWS ' + JSON.stringify({ name: 'failed', error: String(e && e.stack) }));
  }
  reins.close();
  process.stdout.write('WINDOWS done\n', () => app.exit(0));
});
