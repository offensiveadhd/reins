/**
 * `@reins/tab` (Node): the texts that put the Reins driver into a browser tab nobody built
 * for it, and where the browser extension is. The `reins-tab` command prints them (run.ts);
 * the code that runs in the page is inpage.ts, and the extension's is under ext/.
 *
 * Three ways in, from the most to the least that holds:
 *
 *   the extension   the driver runs in a world of its own, and the extension carries its
 *                   frames: any page, whatever its Content Security Policy
 *   pasted code     the driver runs in the page's own world, and the page opens the socket
 *   a loader        a few lines that fetch that same code from a URL, pinned by its hash
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PASS_PATTERN, hubPort } from '@reins/core';
import { mintPass, pidAlive, readHubFile, reinsHome } from '@reins/hub';
import { DEFAULT_HUB, PAGE_HOSTS, loopbackHub } from './hub-url.js';

export { DEFAULT_HUB, EXTENSION_HOSTS, PAGE_HOSTS, loopbackHub } from './hub-url.js';
export { ALIVE_MS, APP_ID, BY, PORT_NAME, Relay, tabApp, tabOrigin } from './relay.js';
export type { Adopted, Badge, LinkState, PortLike, RelayHost, Settings, SocketLike, TabState } from './relay.js';

/** The page code as one readable file, and the same minified: to paste, or to serve. */
export const TAB_BUNDLE = 'reins-tab.iife.js';
export const TAB_BUNDLE_MIN = 'reins-tab.min.js';
/** The port `reins-tab serve` listens on unless told otherwise: one above the hub's. */
export const SERVE_PORT = 7347;
/** The path the script is served at. */
export const SERVE_PATH = '/reins-tab.js';

const here = dirname(fileURLToPath(import.meta.url));

function firstExisting(candidates: string[]): string | undefined {
  for (const rel of candidates) {
    const p = resolve(here, rel);
    if (existsSync(p)) return p;
  }
  return undefined;
}

/** A page bundle, seen from this file: `dist/bundle` in the published package; in a checkout, next to this file once built, or in `dist` beside its sources. */
export function bundlePath(name: string = TAB_BUNDLE_MIN): string | undefined {
  return firstExisting([`../bundle/${name}`, `./${name}`, `../dist/${name}`]);
}

/**
 * The folder to load as an unpacked extension, or undefined when the package was not built.
 * A folder counts only with its scripts in it: the folder of the extension's static files,
 * which lies next to the sources in a checkout, is not one a browser can load.
 */
export function extensionDir(): string | undefined {
  for (const rel of ['../extension', './extension', '../dist/extension']) {
    const dir = resolve(here, rel);
    if (existsSync(resolve(dir, 'manifest.json')) && existsSync(resolve(dir, 'background.js')) && existsSync(resolve(dir, 'content.js'))) return dir;
  }
  return undefined;
}

/** The `integrity` value of a script: `sha384-` and the digest of its exact bytes. */
export function integrity(bytes: Uint8Array | string): string {
  return `sha384-${createHash('sha384').update(bytes).digest('base64')}`;
}

/** A hub address as the page code takes it, or undefined for the default one. Throws for one it would refuse. */
function hubArgument(hub: string | undefined): string | undefined {
  if (hub === undefined) return undefined;
  const url = loopbackHub(hub, PAGE_HOSTS);
  return url === DEFAULT_HUB ? undefined : url;
}

/** The call that starts the driver once the bundle has run: with the hub when it is not the default one, and with a pass when there is one. */
export function startCall(o: { hub?: string; pass?: string } = {}): string {
  const hub = hubArgument(o.hub);
  if (o.pass !== undefined && !PASS_PATTERN.test(o.pass)) throw new TypeError('not a pass');
  const options = { ...(hub !== undefined && { hub }), ...(o.pass !== undefined && { pass: o.pass }) };
  return Object.keys(options).length === 0 ? 'ReinsTab.start()' : `ReinsTab.start(${JSON.stringify(options)})`;
}

/**
 * Make a pass for the hub the pasted code is to dial (SPEC 3, "A page with a pass"), or
 * say why there is none. The key that signs it is in a file only this user can read: the
 * one named, or else the one the hub on that port announced when it started with
 * `--allow-paste`. Nothing is asked of the hub, and nothing is sent anywhere.
 */
export function pastePass(o: { hub?: string; keyFile?: string; home?: string; now?: number } = {}): { pass: string; keyFile: string } | { why: string } {
  const hub = loopbackHub(o.hub ?? DEFAULT_HUB, PAGE_HOSTS);
  let keyFile = o.keyFile !== undefined ? resolve(o.keyFile) : undefined;
  if (keyFile === undefined) {
    const port = hubPort(hub);
    const home = o.home ?? reinsHome();
    const announced = port !== undefined ? readHubFile(port, home) : undefined;
    if (announced === undefined || !pidAlive(announced.pid)) return { why: `no hub has announced itself for ${hub} in ${home}` };
    if (announced.pasteKeyFile === undefined) return { why: `the hub at ${hub} was not started with --allow-paste` };
    keyFile = announced.pasteKeyFile;
  }
  let key: string;
  try {
    key = readFileSync(keyFile, 'utf8').trim();
  } catch {
    return { why: `the paste key file ${keyFile} cannot be read` };
  }
  if (key.length < 32) return { why: `the paste key file ${keyFile} holds no key` };
  return { pass: mintPass(key, o.now !== undefined ? { now: o.now } : {}), keyFile };
}

/**
 * `text` with every character outside ASCII written as a `\uXXXX` escape, one for each
 * UTF-16 code unit. In script that means the same wherever such a character can stand: in
 * a string, a template, a regular expression, an identifier or a comment.
 */
export function asciiOnly(text: string): string {
  return text.replace(/[^\x00-\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`);
}

/**
 * The code to paste into a page's console: the bundle, then the call that starts it. What
 * the console runs is not held to the page's Content Security Policy; the socket the driver
 * then opens is.
 *
 * It is plain ASCII. Pasted code travels through a clipboard, and on its way there through
 * whatever code page a shell's pipe has (`reins-tab paste | clip`): a character outside
 * ASCII can arrive as another one, and in a regular expression that changes what the code
 * does without breaking it.
 */
export function pasteCode(source: string, o: { hub?: string; pass?: string } = {}): string {
  return `${asciiOnly(source).replace(/\s+$/, '')}\n;${startCall(o)};\n`;
}

export interface LoaderOptions {
  /** Where the script is fetched from. */
  src: string;
  /** Its `integrity` value. Without one the page runs whatever that URL serves. */
  integrity?: string;
  hub?: string;
  /** A pass for the hub, in the lines that are pasted. Not for a tag or a bookmark: those outlive a pass. */
  pass?: string;
}

function checkedSrc(src: string): string {
  let u: URL;
  try {
    u = new URL(src);
  } catch {
    throw new Error(`cannot read ${JSON.stringify(src.slice(0, 80))} as a URL: give the full address of the script, as in https://example.com/reins-tab.js`);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('the script is fetched over http: or https:');
  return u.href;
}

/**
 * A few lines of script that fetch the page code from `src` and start it. With `integrity`
 * the browser runs the script only if its bytes are the ones that were hashed, whoever
 * serves that URL by then.
 */
export function loaderCode(o: LoaderOptions): string {
  const src = checkedSrc(o.src);
  const parts = [
    'var s=document.createElement("script")',
    `s.src=${JSON.stringify(src)}`,
    ...(o.integrity !== undefined ? [`s.integrity=${JSON.stringify(o.integrity)}`, 's.crossOrigin="anonymous"'] : []),
    `s.onload=function(){${startCall(o)}}`,
    's.onerror=function(){console.error("[Reins] the script did not load: nothing answers at its address, its content is not what was pinned, or this page\'s Content Security Policy (script-src) forbids it")}',
    '(document.head||document.documentElement).appendChild(s)',
  ];
  return `(function(){${parts.join(';')}})();`;
}

/** The same as one tag, for a page whose HTML you can write: the script starts by itself (`data-reins`). It carries no pass. */
export function loaderTag(o: Omit<LoaderOptions, 'pass'>): string {
  const esc = (v: string): string => v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const hub = hubArgument(o.hub);
  const attrs = [`src="${esc(checkedSrc(o.src))}"`, ...(o.integrity !== undefined ? [`integrity="${esc(o.integrity)}"`, 'crossorigin="anonymous"'] : []), 'data-reins', ...(hub !== undefined ? [`data-hub="${esc(hub)}"`] : [])];
  return `<script ${attrs.join(' ')}></script>`;
}

/** A piece of script as the address of a bookmark. */
export function bookmarklet(code: string): string {
  return `javascript:${encodeURIComponent(code)}`;
}

export interface TabServer {
  /** The address of the script. */
  url: string;
  port: number;
  close(): Promise<void>;
}

/**
 * Serve one script on a loopback address, for a loader to fetch: `GET /reins-tab.js` and
 * nothing else. The script is no secret (it is this package's page code), so any page may
 * read it; what a loader pins is that it gets exactly these bytes.
 */
export async function serveTab(o: { source: string | Uint8Array; port?: number }): Promise<TabServer> {
  const body = typeof o.source === 'string' ? Buffer.from(o.source, 'utf8') : Buffer.from(o.source);
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Private-Network': 'true' };
  let hosts = new Set<string>();
  const server = createServer((req, res) => {
    const plain = (status: number, extra: Record<string, string> = {}): void => {
      res.writeHead(status, { 'Content-Length': '0', Connection: 'close', ...extra });
      res.end();
    };
    // A name that resolves here but is not this machine's own is not served (DNS rebinding).
    if (!hosts.has(String(req.headers.host ?? '').toLowerCase())) return plain(403);
    const path = (req.url ?? '').split('?')[0];
    if (path !== SERVE_PATH) return plain(404);
    if (req.method === 'OPTIONS') return plain(204, { ...cors, 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Max-Age': '600' });
    if (req.method !== 'GET' && req.method !== 'HEAD') return plain(405, { Allow: 'GET, HEAD, OPTIONS' });
    res.writeHead(200, {
      ...cors,
      'Content-Type': 'text/javascript; charset=utf-8',
      'Content-Length': String(body.length),
      'Cache-Control': 'no-store',
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  });
  const port = o.port ?? SERVE_PORT;
  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', fail);
      done();
    });
  });
  const actual = (server.address() as AddressInfo).port;
  hosts = new Set([`127.0.0.1:${actual}`, `localhost:${actual}`]);
  return {
    url: `http://127.0.0.1:${actual}${SERVE_PATH}`,
    port: actual,
    close: () =>
      new Promise<void>((done) => {
        server.close(() => done());
        server.closeAllConnections();
      }),
  };
}

/** Read a bundle of this package. Throws, with what to do, when it was not built. */
export function readBundle(name: string = TAB_BUNDLE_MIN): { file: string; source: string } {
  const file = bundlePath(name);
  if (file === undefined) throw new Error(`the page bundle ${name} is missing: build the package (npm run build)`);
  return { file, source: readFileSync(file, 'utf8') };
}
