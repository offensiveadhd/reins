/**
 * The `reins-tab` command (Node only): prints what puts the Reins driver into a browser tab
 * that was not built for it. Kept apart from cli.ts, which runs on import, so that this can
 * be tested.
 *
 * What a person pipes somewhere (the code, the loader, a folder) goes to standard output
 * and nothing else does: every word about it goes to standard error.
 */
import { cpSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { DEFAULT_HUB, PAGE_HOSTS, loopbackHub } from './hub-url.js';
import { SERVE_PATH, SERVE_PORT, TAB_BUNDLE, TAB_BUNDLE_MIN, bookmarklet, extensionDir, integrity, loaderCode, loaderTag, pasteCode, readBundle, serveTab } from './index.js';

export const USAGE = `usage: reins-tab extension [--copy-to <folder>]
       reins-tab paste [--hub <ws url>] [--full]
       reins-tab loader [--src <url>] [--hub <ws url>] [--tag | --bookmarklet] [--no-integrity]
       reins-tab serve [--port ${SERVE_PORT}] [--hub <ws url>]

Makes a browser tab that was not built for Reins a surface an agent can ask to attach
to. The person at the tab is asked there first, and sees and can stop the agent. Three
ways in:

extension    print the folder of the Reins browser extension, to load in Chromium
             (chrome://extensions, Developer mode, "Load unpacked"). Its window hands
             the tab you opened it on to a hub and takes it back. The driver runs apart
             from the page's scripts, and the extension carries its frames, so this
             works on any page. The hub takes tabs from it once it is started with
             --allow-extension <the id the extension's window shows>
  --copy-to <folder>   copy the extension there first, and print that folder

paste        print the driver and the call that starts it, to paste into the console of
             the tab (F12). Pipe it to the clipboard: reins-tab paste | clip
  --full     the readable build instead of the minified one

loader       print a few lines that fetch that code from a URL and start it, pinned to
             the hash of this package's build: the short thing to paste, or to put in a
             page
  --src <url>      where the script is. Default: the address reins-tab serve gives it
  --tag            as an HTML tag, for a page you can edit
  --bookmarklet    as the address of a bookmark, to press on any tab
  --no-integrity   leave the hash out: the page then runs whatever that URL serves

serve        serve the script on 127.0.0.1 for a loader to fetch, and print the loader

With paste, loader and serve the driver runs in the page's own world and the page opens
the socket itself. So the hub has to admit the page's origin (--allow-origin), the
page's Content Security Policy has to allow it, and the page's own scripts are not kept
away from the driver: see docs/TAB.md.

  --hub <ws url>   the hub, on a loopback address (default ${DEFAULT_HUB})`;

export interface TabIo {
  out(text: string): void;
  err(text: string): void;
  /** Resolves when `serve` should stop (Ctrl+C). Default: SIGINT or SIGTERM. */
  stopSignal?: Promise<void>;
  /** The text of a page bundle. Default: read from this package's build. Tests replace it. */
  bundle?(name: string): string;
  /** The extension's folder. Default: the one in this package's build. Tests replace it. */
  extension?(): string | undefined;
}

export class UsageError extends Error {}

interface Args {
  cmd: 'extension' | 'paste' | 'loader' | 'serve' | undefined;
  help: boolean;
  hub?: string;
  src?: string;
  port?: number;
  copyTo?: string;
  full: boolean;
  form: 'script' | 'tag' | 'bookmarklet';
  pin: boolean;
}

export function parseArgs(argv: string[]): Args {
  const a: Args = { cmd: undefined, help: false, full: false, form: 'script', pin: true };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    const value = (): string => {
      const v = argv[++i];
      if (v === undefined) throw new UsageError(`${flag} needs a value`);
      return v;
    };
    switch (flag) {
      case '-h':
      case '--help':
        a.help = true;
        break;
      case '--hub':
        try {
          a.hub = loopbackHub(value(), PAGE_HOSTS);
        } catch (e) {
          throw new UsageError(`--hub: ${(e as Error).message}`);
        }
        break;
      case '--src':
        a.src = value();
        break;
      case '--port': {
        const v = value();
        if (!/^\d{1,5}$/.test(v) || Number(v) > 65_535) throw new UsageError(`--port: invalid port ${v}`);
        a.port = Number(v);
        break;
      }
      case '--copy-to':
        a.copyTo = value();
        break;
      case '--full':
        a.full = true;
        break;
      case '--tag':
        a.form = 'tag';
        break;
      case '--bookmarklet':
        a.form = 'bookmarklet';
        break;
      case '--no-integrity':
        a.pin = false;
        break;
      default:
        if (flag.startsWith('-')) throw new UsageError(`unknown option ${flag}`);
        if (a.cmd !== undefined) throw new UsageError(`one command at a time: ${a.cmd}, then ${flag}`);
        if (flag !== 'extension' && flag !== 'paste' && flag !== 'loader' && flag !== 'serve') throw new UsageError(`unknown command ${flag}`);
        a.cmd = flag;
    }
  }
  if (a.help) return a;
  if (a.cmd === undefined) throw new UsageError('name what to print: extension, paste, loader or serve');
  const only = (flag: string, given: boolean, ...cmds: string[]): void => {
    if (given && !cmds.includes(a.cmd!)) throw new UsageError(`${flag} goes with ${cmds.join(' or ')}`);
  };
  only('--copy-to', a.copyTo !== undefined, 'extension');
  only('--full', a.full, 'paste');
  only('--src', a.src !== undefined, 'loader');
  only('--tag and --bookmarklet', a.form !== 'script', 'loader');
  only('--no-integrity', !a.pin, 'loader');
  only('--port', a.port !== undefined, 'serve');
  only('--hub', a.hub !== undefined, 'paste', 'loader', 'serve');
  return a;
}

/** What is said, on standard error, with everything that puts the driver in the page's own world. */
function inPageNotes(hub: string): string {
  return [
    `The driver dials ${hub}. That hub has to admit the page's origin:`,
    `  node "$HOME/.reins/reins.mjs" up --allow-origin <the origin of the page, as in https://example.com>`,
    "It runs in the page's own world: the page's scripts can reach it, and a Content Security",
    'Policy that forbids the connection stops it. The extension has neither limit (reins-tab extension).',
  ].join('\n');
}

function printLoader(a: Args, io: TabIo, src: string, source: string): void {
  const o = { src, ...(a.pin && { integrity: integrity(source) }), ...(a.hub !== undefined && { hub: a.hub }) };
  const text = a.form === 'tag' ? loaderTag(o) : a.form === 'bookmarklet' ? bookmarklet(loaderCode(o)) : loaderCode(o);
  io.out(`${text}\n`);
}

/** Run the command. Resolves with the exit code. */
export async function runTab(argv: string[], io: TabIo): Promise<number> {
  let a: Args;
  try {
    a = parseArgs(argv);
  } catch (e) {
    io.err(`reins-tab: ${(e as Error).message}\n${USAGE}\n`);
    return 2;
  }
  if (a.help) {
    io.out(`${USAGE}\n`);
    return 0;
  }
  const say = (line: string): void => io.err(`reins-tab: ${line}\n`);
  const hub = a.hub ?? DEFAULT_HUB;
  const bundle = (name: string): string => (io.bundle !== undefined ? io.bundle(name) : readBundle(name).source);
  try {
    switch (a.cmd) {
      case 'extension': {
        const dir = io.extension !== undefined ? io.extension() : extensionDir();
        if (dir === undefined) throw new Error('the extension is missing: build the package (npm run build)');
        let where = dir;
        if (a.copyTo !== undefined) {
          where = resolve(a.copyTo);
          if (existsSync(where) && readdirSync(where).length > 0 && !existsSync(resolve(where, 'manifest.json'))) {
            throw new Error(`${where} is not empty and holds no extension: name an empty folder, or one a copy was made in before`);
          }
          mkdirSync(where, { recursive: true });
          cpSync(dir, where, { recursive: true });
        }
        io.out(`${where}\n`);
        io.err(
          [
            'reins-tab: load that folder in a Chromium browser: chrome://extensions, switch on Developer mode, "Load unpacked".',
            "Open the extension's window on a tab to hand that tab over. The window shows the extension's id; a hub takes tabs from it once started with",
            '  node "$HOME/.reins/reins.mjs" up --allow-extension <that id>',
            '',
          ].join('\n'),
        );
        return 0;
      }
      case 'paste': {
        const source = bundle(a.full ? TAB_BUNDLE : TAB_BUNDLE_MIN);
        io.out(pasteCode(source, a.hub !== undefined ? { hub: a.hub } : {}));
        say(`that is the driver (${Math.round(source.length / 1024)} KiB) and the call that starts it: paste it into the console of the tab.`);
        io.err(`${inPageNotes(hub)}\n`);
        return 0;
      }
      case 'loader': {
        const source = bundle(TAB_BUNDLE_MIN);
        const src = a.src ?? `http://127.0.0.1:${SERVE_PORT}${SERVE_PATH}`;
        printLoader(a, io, src, source);
        if (a.src === undefined) say(`the script is fetched from ${src}: run "reins-tab serve" for it to be there, or host dist/bundle/${TAB_BUNDLE_MIN} yourself and name it with --src.`);
        if (a.pin) say(`pinned to this build of ${TAB_BUNDLE_MIN}: the browser runs the script only if its bytes are these, and the server has to send Access-Control-Allow-Origin.`);
        else say('NOT pinned: the page runs whatever that address serves, now and later.');
        io.err(`${inPageNotes(hub)}\n`);
        return 0;
      }
      case 'serve': {
        const source = bundle(TAB_BUNDLE_MIN);
        const server = await serveTab({ source, ...(a.port !== undefined && { port: a.port }) });
        say(`serving the page code at ${server.url} (loopback only). Paste this into the console of the tab, or run reins-tab loader --bookmarklet for a bookmark:`);
        printLoader(a, io, server.url, source);
        io.err(`${inPageNotes(hub)}\nreins-tab: Ctrl+C stops serving. A tab that has loaded the script keeps its driver until it is reloaded.\n`);
        const stop =
          io.stopSignal ??
          new Promise<void>((done) => {
            process.once('SIGINT', () => done());
            process.once('SIGTERM', () => done());
          });
        await stop;
        await server.close();
        return 0;
      }
    }
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    io.err(`reins-tab: ${err.code === 'EADDRINUSE' ? `port ${a.port ?? SERVE_PORT} is in use: name another with --port` : err.message}\n`);
    return 1;
  }
  return 0;
}
