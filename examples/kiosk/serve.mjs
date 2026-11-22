// Static file server for the Brew Kiosk demo. Node built-ins only.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(here, 'public');
const repoRoot = path.resolve(here, '..', '..');

// Extra routes served from the repository (these files may not exist yet: 404).
const extra = new Map([
  ['/reins-driver.js', path.join(repoRoot, 'packages', 'driver', 'dist', 'reins-driver.js')],
  ['/reins-driver.js.map', path.join(repoRoot, 'packages', 'driver', 'dist', 'reins-driver.js.map')],
  ['/reins-agent.browser.js', path.join(repoRoot, 'packages', 'agent', 'dist', 'reins-agent.browser.js')],
  ['/reins-agent.browser.js.map', path.join(repoRoot, 'packages', 'agent', 'dist', 'reins-agent.browser.js.map')],
  // The single-file kit bundle (`npm run build` assembles it): driver, agent, broker, core helpers.
  ['/bundle/reins.js', path.join(repoRoot, 'dist', 'bundle', 'reins.js')],
  ['/bundle/reins.js.map', path.join(repoRoot, 'dist', 'bundle', 'reins.js.map')],
]);

// The demo's surface key, written by the hub (`--surface-key brew-kiosk=.reins/surface-key`).
// Serving it to the page is a demo shortcut: whoever can load this page can read it. A real
// kiosk provisions the key into its packaged app, where other local processes cannot fetch it.
const surfaceKeyFile = path.join(repoRoot, '.reins', 'surface-key');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function argValue(name) {
  const i = process.argv.indexOf(`--${name}`);
  if (i !== -1 && process.argv[i + 1]) return process.argv[i + 1];
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq ? eq.slice(name.length + 3) : undefined;
}
const port = Number(argValue('port') ?? process.env.PORT ?? 5173);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error('invalid port');
  process.exit(1);
}
// The port of the hub the page dials (`--hub-port`, default 7346), for a hub started on another one.
const hubPort = Number(argValue('hub-port') ?? process.env.REINS_HUB_PORT ?? 7346);
if (!Number.isInteger(hubPort) || hubPort < 1 || hubPort > 65535) {
  console.error('invalid hub port');
  process.exit(1);
}

const CSP =
  `default-src 'self'; connect-src 'self' ws://127.0.0.1:${hubPort} ws://localhost:${hubPort}; img-src 'self' data:; ` +
  "style-src 'self'; script-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function send(res, status, body, type = 'text/plain; charset=utf-8', head = false) {
  res.writeHead(status, {
    'Content-Type': type,
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': CSP,
  });
  res.end(head ? undefined : body);
}

// Map a URL pathname to a file inside publicDir, or null if unsafe.
function resolvePublic(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null;
  if (decoded.endsWith('/')) decoded += 'index.html';
  const file = path.resolve(publicDir, '.' + decoded);
  if (file !== publicDir && !file.startsWith(publicDir + path.sep)) return null;
  return file;
}

// Answer only requests addressed to this server by a loopback name. A web page that makes
// its own host name resolve to 127.0.0.1 (DNS rebinding) then cannot read the demo through
// the browser, the surface key least of all.
function hostAllowed(req) {
  const host = String(req.headers.host ?? '').toLowerCase();
  const bound = server.address();
  const p = bound && typeof bound === 'object' ? bound.port : port;
  return host === `127.0.0.1:${p}` || host === `localhost:${p}` || host === `[::1]:${p}`;
}

const server = http.createServer(async (req, res) => {
  if (!hostAllowed(req)) return send(res, 403, 'Forbidden');
  const head = req.method === 'HEAD';
  if (req.method !== 'GET' && !head) {
    res.setHeader('Allow', 'GET, HEAD');
    return send(res, 405, 'Method Not Allowed');
  }
  let pathname;
  try {
    pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
  } catch {
    return send(res, 400, 'Bad Request');
  }
  if (pathname === '/surface-key.js') {
    let key = '';
    try {
      key = (await readFile(surfaceKeyFile, 'utf8')).trim();
    } catch {
      // No key provisioned: the page runs without one and the driver treats the hub as unverified.
    }
    return send(res, 200, `export default ${JSON.stringify(key)};
`, TYPES['.js'], head);
  }
  if (pathname === '/hub.js') {
    return send(res, 200, `export default ${JSON.stringify(`ws://127.0.0.1:${hubPort}`)};
`, TYPES['.js'], head);
  }
  const file = extra.get(pathname) ?? resolvePublic(pathname);
  if (!file) return send(res, 400, 'Bad Request');
  try {
    const data = await readFile(file);
    const type = TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': data.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': CSP,
    });
    res.end(head ? undefined : data);
  } catch {
    send(res, 404, 'Not Found', undefined, head);
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log(`Brew Kiosk listening on http://127.0.0.1:${server.address().port}`);
});
