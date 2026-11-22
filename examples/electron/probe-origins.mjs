// What origin does a page in Electron have, and what does Chromium put in the `Origin`
// header of a WebSocket it opens? Run with:  npx electron probe-origins.mjs
//
// It loads the same page five ways (a file, a scheme registered as standard, a scheme that
// is not, loopback http, a sandboxed frame), lets each open a WebSocket to a loopback server
// that records the header, and prints one JSON object per case. docs/ELECTRON.md quotes the
// result; docs/SPEC.md section 5 is written from it. Nothing here uses Reins.
import { app, BrowserWindow, protocol } from 'electron';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';

const here = path.dirname(fileURLToPath(import.meta.url));
const pageFile = path.join(here, 'probe', 'page.html');
const STANDARD = 'reins-probe';
const PLAIN = 'reins-plain';

// Must happen before the app is ready. `standard` is what gives a scheme hosts and an origin.
protocol.registerSchemesAsPrivileged([{ scheme: STANDARD, privileges: { standard: true, secure: true } }]);

// Electron holds back `ready` until this module has finished loading, so nothing up here may
// await it: everything that needs a ready app runs from this callback.
app.whenReady().then(run, fail);

function fail(e) {
  process.stderr.write(`${e?.stack ?? e}\n`, () => app.exit(1));
}

async function run() {
  // Each case closes its window; without a listener Electron would quit after the first.
  app.on('window-all-closed', () => {});
  const seen = new Map();
  const wss = new WebSocketServer({ noServer: true });
  const file = (url) => path.join(here, 'probe', new URL(url, 'http://x').pathname.endsWith('page.js') ? 'page.js' : 'page.html');
  const type = (url) => (file(url).endsWith('.js') ? 'text/javascript' : 'text/html');
  const http = createServer(async (req, res) => {
    res.writeHead(200, { 'Content-Type': type(req.url) });
    res.end(await readFile(file(req.url)));
  });
  http.on('upgrade', (req, socket, head) => {
    const id = new URL(req.url, 'http://x').searchParams.get('case');
    const header = req.headers.origin === undefined ? '(no header)' : req.headers.origin;
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', (data) => {
        seen.set(id, { case: id, originHeader: header, ...JSON.parse(String(data)) });
        ws.close();
      });
    });
  });
  await new Promise((resolve) => http.listen(0, '127.0.0.1', resolve));
  const port = http.address().port;

  const serve = async (request) => new Response(await readFile(file(request.url)), { headers: { 'Content-Type': type(request.url) } });
  protocol.handle(STANDARD, serve);
  protocol.handle(PLAIN, serve);

  const cases = [
    ['file', `${pathToFileURL(pageFile).href}?port=${port}&case=file`],
    ['standard-scheme', `${STANDARD}://notes/page.html?port=${port}&case=standard-scheme`],
    ['plain-scheme', `${PLAIN}://notes/page.html?port=${port}&case=plain-scheme`],
    ['loopback-http', `http://127.0.0.1:${port}/page.html?port=${port}&case=loopback-http`],
    ['sandboxed-frame', `http://127.0.0.1:${port}/page.html?port=${port}&case=sandboxed-frame&frame=1`],
  ];

  const results = [];
  for (const [id, url] of cases) {
    const win = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, sandbox: true } });
    let error;
    await Promise.race([win.loadURL(url), new Promise((r) => setTimeout(r, 5000))]).catch((e) => (error = String(e?.message ?? e)));
    const until = Date.now() + 5000;
    while (!seen.has(id) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    const r = seen.get(id);
    if (r) results.push({ ...r, mainFrameOrigin: win.webContents.mainFrame.origin, mainFrameUrl: win.webContents.mainFrame.url.replace(/\?.*$/, '') });
    else results.push({ case: id, error: error ?? 'the page opened no WebSocket within 5 s' });
    win.destroy();
  }
  results.push({ electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node });
  http.close();
  // Leave only once the lines are written: on Windows a pipe is written asynchronously.
  process.stdout.write(`${results.map((r) => JSON.stringify(r)).join('\n')}\n`, () => app.exit(0));
}
