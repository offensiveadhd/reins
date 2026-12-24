// Static file server for the Flight Desk example. Node built-ins only.
//
//   node examples/webmcp/serve.mjs            http://127.0.0.1:5183
//   node examples/webmcp/serve.mjs --port 8080
//
// The page loads two files of the built package, so build the repository first (`npm run build`).
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(here, 'public');
const bundleDir = path.resolve(here, '..', '..', 'dist', 'bundle');

// The two bundles the page imports, and their maps.
const extra = new Map(['reins.js', 'reins.js.map', 'reins-webmcp.js', 'reins-webmcp.js.map'].map((f) => [`/bundle/${f}`, path.join(bundleDir, f)]));

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

function argValue(name) {
  const i = process.argv.indexOf(`--${name}`);
  if (i !== -1 && process.argv[i + 1]) return process.argv[i + 1];
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq ? eq.slice(name.length + 3) : undefined;
}
const port = Number(argValue('port') ?? process.env.PORT ?? 5183);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error('invalid port');
  process.exit(1);
}

// No inline script, no eval, and no connection to anywhere: the whole example runs in the tab.
const CSP = "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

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

const server = http.createServer(async (req, res) => {
  // Only requests addressed to this server by a loopback name are answered.
  const host = String(req.headers.host ?? '').toLowerCase();
  const bound = server.address();
  const p = bound && typeof bound === 'object' ? bound.port : port;
  if (host !== `127.0.0.1:${p}` && host !== `localhost:${p}` && host !== `[::1]:${p}`) return send(res, 403, 'Forbidden');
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
  const file = extra.get(pathname) ?? resolvePublic(pathname);
  if (!file) return send(res, 400, 'Bad Request');
  try {
    const data = await readFile(file);
    send(res, 200, data, TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream', head);
  } catch {
    send(res, 404, pathname.startsWith('/bundle/') ? 'Not Found: run `npm run build` in the repository first' : 'Not Found', undefined, head);
  }
});

server.listen(port, '127.0.0.1', () => {
  const a = server.address();
  console.log(`Flight Desk (WebMCP tools under Reins): http://127.0.0.1:${typeof a === 'object' && a ? a.port : port}/`);
});
