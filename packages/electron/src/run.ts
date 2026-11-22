/**
 * The `reins-electron` command (Node only): start an Electron app with its debugging
 * connection, or attach to one started that way, and adopt its pages (adopt.ts). Kept apart
 * from cli.ts, which runs on import, so that this can be tested.
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PORT, LEVELS, SCOPES, capLevels, originAllowed, urlOrigin } from '@reins/core';
import type { AppInfo, Level, Scope } from '@reins/core';
import { MIN_KEY_CHARS, announceHub, loadOrCreateSecret, shellEntry, startHub, withdrawHub, writeLauncher } from '@reins/hub';
import type { Hub } from '@reins/hub';
import { adopt, pagePolicy } from './adopt.js';
import type { AdoptOptions, AdoptedPage, Adoption } from './adopt.js';
import { Cdp, browserWsUrl, closePortBrowser, debugEndpoint, hubEndpoint, isLoopbackHost, pipeTransport, portBrowser, sameBrowser, wsTransport } from './cdp.js';
import type { CdpTransport, DebugEndpoint, PortBrowser } from './cdp.js';

export const USAGE = `usage: reins-electron [options] -- <electron app executable> [its arguments...]
       reins-electron [options] --attach <port | host:port | ws url>

Loads the Reins driver into the pages of an Electron app that was not built for Reins,
through the app's debugging connection. An agent can then attach to it under the guarded
profile: the person is asked in the app's window first, and sees and can stop the agent.

Whoever holds a debugging connection controls the app completely. Use this with apps you
would let this program control, and read docs/ELECTRON.md before using --debug-port.

launch (the default): the app is started with --remote-debugging-pipe, so no port is
opened, nobody else can use the debugging connection, and the app ends when this
command ends, however it ends
  --debug-port <n>        start it with --remote-debugging-port=<n> instead: a loopback
                          port that any program on this machine can connect to. The
                          app is whatever browser answers on that port, also when the
                          executable was only a starter; this command closes it over
                          the port when it ends, and a small watcher process does when
                          the command is killed

attach
  --attach <where>        an app already started with --remote-debugging-port=<n>;
                          only a loopback address is accepted

With a debugging port (--debug-port, --attach) other programs can use the debugging
connection too, type and press in the app, and speak to its pages. Pages adopted that
way are therefore never listed as verified, and their prompts say "Unverified hub".

the hub (by default one is hosted here; the pages reach it through the debugging
connection, and its socket takes agents only)
  --port <n>              port of the hosted hub (default ${DEFAULT_PORT})
  --token-file <path>     its agent token (default .reins/token)
  --allow-origin <origin> page origin to adopt, repeatable (default: the origin of the
                          first page the app shows, such as file://)
  --no-announce           do not announce the hub or leave the launcher in ~/.reins
  --hub <ws url>          use a hub that is already running instead, on a loopback
                          address; it has to admit the app's origin. Without
                          --surface-key-file the pages cannot tell that hub from
                          another program, and the app's own scripts can register
                          there under the same origin
  --transport <how>       with --hub: auto (default: the page opens the socket, and the
                          debugging connection carries the frames when it may not),
                          ws, or bridge
  --surface-key-file <p>  with --hub: the surface key that hub holds for --app-id.
                          Not with a debugging port: the key would be readable
                          through it

what an agent may be given (the pages run under the guarded profile)
  --levels <a,b>          permission levels the person may set in the panel beyond
                          Strict and Ask, which only tighten: auto, bypass (default
                          none; a level decides declared actions, and an adopted app
                          declares none)
  --scopes <a,b,c>        scopes an agent may be granted (default ${SCOPES.join(', ')})

the app
  --app-id <id>           id the surface gives itself (default: from the executable's name)
  --app-name <name>       name shown to agents and in the prompt card
  --match <origin|url>    adopt only documents of this origin (http://127.0.0.1:9120,
                          app://notes), or whose URL is this one or lies under it
                          (file:///C:/app/). Both sides are read as URLs; query and
                          fragment are left out. Not a substring: a document elsewhere
                          that repeats the text does not match
  --bundle <path>         the page bundle (default: reins-adopt.iife.js of this package)`;

export interface ElectronIo {
  out(text: string): void;
  err(text: string): void;
  /** Start the app. Default: `child_process.spawn`. Tests replace it. */
  spawn?(command: string, args: string[], pipe: boolean): ChildProcess;
  /** Resolves when the command should stop (Ctrl+C). Default: SIGINT or SIGTERM. */
  stopSignal?: Promise<void>;
  /** Ring the terminal's bell, when the command says that a request waits. Default: nothing. */
  bell?(): void;
  /** With --debug-port: how long the app is given to close over its port before the command says that it did not. Default 5 s. Tests shorten it. */
  closeWaitMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface ElectronArgs {
  command?: string;
  commandArgs: string[];
  attach?: string;
  debugPort?: number;
  port: number;
  tokenFile?: string;
  origins: string[];
  announce: boolean;
  hub?: string;
  transport: 'auto' | 'ws' | 'bridge';
  surfaceKeyFile?: string;
  appId?: string;
  appName?: string;
  /** `--match` as written; `urlMatcher` reads it. */
  match?: string;
  bundle?: string;
  levels: Level[];
  scopes?: Scope[];
  help: boolean;
}

export class UsageError extends Error {}

const APP_ID = /^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)*$/;

function portNumber(v: string, flag: string): number {
  if (!/^\d{1,5}$/.test(v) || Number(v) < 1 || Number(v) > 65_535) throw new UsageError(`${flag}: invalid port ${v}`);
  return Number(v);
}

export function parseArgs(argv: string[]): ElectronArgs {
  const a: ElectronArgs = { commandArgs: [], port: DEFAULT_PORT, origins: [], announce: true, transport: 'auto', levels: [], help: false };
  const list = (text: string): string[] =>
    text
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  const dash = argv.indexOf('--');
  const opts = dash === -1 ? argv : argv.slice(0, dash);
  if (dash !== -1) {
    a.command = argv[dash + 1];
    a.commandArgs = argv.slice(dash + 2);
    if (a.command === undefined) throw new UsageError('nothing after --: name the executable of the app');
  }
  for (let i = 0; i < opts.length; i++) {
    const flag = opts[i]!;
    const value = (): string => {
      const v = opts[++i];
      if (v === undefined) throw new UsageError(`${flag} needs a value`);
      return v;
    };
    switch (flag) {
      case '-h':
      case '--help':
        a.help = true;
        break;
      case '--attach':
        a.attach = value();
        break;
      case '--debug-port':
        a.debugPort = portNumber(value(), flag);
        break;
      case '--port':
        a.port = portNumber(value(), flag);
        break;
      case '--token-file':
        a.tokenFile = value();
        break;
      case '--allow-origin':
        a.origins.push(value());
        break;
      case '--no-announce':
        a.announce = false;
        break;
      case '--hub':
        // The command dials it, with a page's origin as Origin: it is held to loopback like a debugging port.
        try {
          a.hub = hubEndpoint(value());
        } catch (e) {
          throw new UsageError(`--hub: ${(e as Error).message}`);
        }
        break;
      case '--transport': {
        const v = value();
        if (v !== 'auto' && v !== 'ws' && v !== 'bridge') throw new UsageError(`unknown transport ${v} (auto, ws or bridge)`);
        a.transport = v;
        break;
      }
      case '--surface-key-file':
        a.surfaceKeyFile = value();
        break;
      case '--app-id':
        a.appId = value();
        if (a.appId.length > 64 || !APP_ID.test(a.appId)) throw new UsageError('--app-id is lower-case letters, digits, "-" and "_", in parts joined by ".", as in notes-app');
        break;
      case '--app-name':
        a.appName = value();
        break;
      case '--match':
        a.match = value();
        try {
          urlMatcher(a.match);
        } catch (e) {
          throw new UsageError(`--match: ${(e as Error).message}`);
        }
        break;
      case '--bundle':
        a.bundle = value();
        break;
      case '--levels': {
        const given = list(value());
        const bad = given.find((l) => !(LEVELS as readonly string[]).includes(l));
        if (bad !== undefined) throw new UsageError(`unknown level ${JSON.stringify(bad.slice(0, 20))} (${LEVELS.join(', ')})`);
        // Strict and Ask are always there: what the flag adds is what loosens.
        a.levels = LEVELS.filter((l) => (l === 'auto' || l === 'bypass') && given.includes(l));
        break;
      }
      case '--scopes': {
        const given = list(value());
        const bad = given.find((s) => !(SCOPES as readonly string[]).includes(s));
        if (bad !== undefined) throw new UsageError(`unknown scope ${JSON.stringify(bad.slice(0, 20))} (${SCOPES.join(', ')})`);
        if (given.length === 0) throw new UsageError('--scopes is empty');
        a.scopes = SCOPES.filter((s) => given.includes(s));
        break;
      }
      default:
        throw new UsageError(dash === -1 && !flag.startsWith('-') ? `put the app's command after --, as in: reins-electron -- ${flag}` : `unknown option ${flag}`);
    }
  }
  if (a.help) return a;
  if (a.command !== undefined && a.attach !== undefined) throw new UsageError('give a command after -- or --attach, not both');
  if (a.command === undefined && a.attach === undefined) throw new UsageError('name the app: -- <executable>, or --attach <port>');
  if (a.attach !== undefined && a.debugPort !== undefined) throw new UsageError('--debug-port starts an app; --attach names one that is running');
  if (a.hub !== undefined && (a.origins.length > 0 || a.tokenFile !== undefined)) throw new UsageError('--allow-origin and --token-file configure the hosted hub; with --hub, configure that hub');
  if (a.hub === undefined && (a.surfaceKeyFile !== undefined || a.transport !== 'auto')) throw new UsageError('--transport and --surface-key-file go with --hub');
  if (a.surfaceKeyFile !== undefined && (a.attach !== undefined || a.debugPort !== undefined)) {
    throw new UsageError('--surface-key-file does not go with a debugging port (--attach, --debug-port): any program on this machine could read the key out of the page through that port. Start the app with this command and no --debug-port, which uses a pipe');
  }
  return a;
}

/** An app id from an executable's name: `Notes App.exe` gives `notes-app`. */
export function appIdFrom(command: string): string {
  // Either separator, whatever system this runs on: the path may have been written for another.
  const file = command.split(/[\\/]/).pop() ?? '';
  const stem = file
    .replace(/\.[A-Za-z0-9]{1,5}$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .replace(/-+$/, '');
  return APP_ID.test(stem) ? stem.slice(0, 64) : 'electron-app';
}

const here = dirname(fileURLToPath(import.meta.url));

/** The page bundle, seen from this file: `dist/bundle` in the published package, next to this file in a checkout. */
function bundlePath(): string | undefined {
  for (const rel of ['../bundle/reins-adopt.iife.js', './reins-adopt.iife.js']) {
    const p = resolve(here, rel);
    if (existsSync(p)) return p;
  }
  return undefined;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((done, fail) => {
    const t = setTimeout(() => fail(new Error(what)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        done(v);
      },
      (e) => {
        clearTimeout(t);
        fail(e);
      },
    );
  });
}

function defaultSpawn(env: NodeJS.ProcessEnv) {
  return (command: string, args: string[], pipe: boolean): ChildProcess =>
    spawn(command, args, {
      // 3 is what the app reads its debugging commands from, 4 what it answers on.
      stdio: pipe ? ['ignore', 'inherit', 'inherit', 'pipe', 'pipe'] : ['ignore', 'inherit', 'inherit'],
      env,
      windowsHide: false,
    });
}

/**
 * What `--match` means: an origin (`http://127.0.0.1:9120`, `app://notes`, `file://`), or
 * a URL, which matches itself and everything under it (`file:///C:/app/`,
 * `https://example.com/app`). Both the pattern and a document's URL are read as URLs, so
 * a document elsewhere that merely repeats the text, in its path, query or fragment, does
 * not match. Query and fragment take no part. Throws for a pattern that is neither.
 */
export function urlMatcher(pattern: string): (url: string) => boolean {
  const how = 'give an origin, as in http://127.0.0.1:9120 or app://notes, or a URL to match itself and what lies under it, as in file:///C:/app/';
  let p: URL;
  try {
    p = new URL(pattern);
  } catch {
    throw new Error(`cannot read ${JSON.stringify(pattern.slice(0, 80))} as a URL: ${how}`);
  }
  const origin = urlOrigin(pattern);
  if (origin === null || origin === 'null') throw new Error(`${JSON.stringify(pattern.slice(0, 80))} has no origin to match: ${how}`);
  if (p.search !== '' || p.hash !== '') throw new Error('a query or a fragment takes no part in the match: leave them out');
  const path = p.pathname;
  // An origin alone: every document of it. (A file has no origin of its own to speak of: file:// alone is every local file.)
  const whole = path === '' || path === '/';
  const under = path.endsWith('/') ? path : `${path}/`;
  return (url) => {
    if (urlOrigin(url) !== origin) return false;
    if (whole) return true;
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return false;
    }
    return u.pathname === path || u.pathname.startsWith(under);
  };
}

/**
 * The origin to host a hub for when none was named: that of the pages the app shows first,
 * unless it says nothing about the app. `null` does not say which page it is, and a hub
 * that admitted it would take every opaque page the app ever shows. A web site on another
 * machine is not the app but something the app shows: its origin is never taken from a
 * page either, and has to be named with `--allow-origin`.
 */
export function inferredOrigin(origin: string): string | undefined {
  if (origin === 'null') return undefined;
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return undefined;
  }
  if ((u.protocol === 'http:' || u.protocol === 'https:') && !isLoopbackHost(u.hostname)) return undefined;
  return origin;
}

/** How long the command looks at the app's first pages before it takes their origin as the app's. */
export const ORIGIN_SETTLE_MS = 1000;

/**
 * Which origin a hosted hub admits when none was named. Decided once, and not by which
 * window happened to load first: from the first page on, the pages that ask within
 * `settleMs` are heard, and the origin is taken only when they all have the same one.
 * `offer` resolves with the origins to admit, or with `conflict` and what was seen: the
 * command then stops and asks for `--allow-origin`.
 */
export function originChooser(settleMs: number = ORIGIN_SETTLE_MS): { offer(origin: string): Promise<{ origins: string[] } | { conflict: string[] }> } {
  const seen = new Set<string>();
  let decided: Promise<{ origins: string[] } | { conflict: string[] }> | undefined;
  let open = true;
  return {
    offer(origin) {
      if (open) seen.add(origin);
      decided ??= sleep(settleMs).then(() => {
        open = false;
        const all = [...seen].sort();
        return all.length === 1 ? { origins: all } : { conflict: all };
      });
      return decided;
    },
  };
}

/**
 * The watcher for `--debug-port` (watcher.ts): a process of its own that closes the app
 * over its debugging port when this command is gone, however it went. A debugging pipe
 * does that by itself (Chromium exits when the pipe closes); a port does not, and an app
 * left running with an open debugging port is anybody's. Started detached, it outlives the
 * command by a few seconds. It is told of the command's end by the pipe on its standard
 * input, and of the app by the port: no process id is involved on either side.
 */
function startWatcher(port: number, env: NodeJS.ProcessEnv): { tell(b: PortBrowser): void; done(): void } | undefined {
  const file = join(here, 'watcher-cli.js');
  if (!existsSync(file)) return undefined;
  try {
    const { ELECTRON_RUN_AS_NODE: _unused, ...clean } = env;
    const w = spawn(process.execPath, [file, String(port)], { detached: true, stdio: ['pipe', 'ignore', 'inherit'], windowsHide: true, env: clean });
    w.on('error', () => {});
    w.stdin?.on('error', () => {});
    // Neither the process nor its pipe keeps this command running.
    w.unref();
    (w.stdin as unknown as { unref?(): void } | null)?.unref?.();
    return {
      tell(b) {
        try {
          w.stdin?.write(`browser ${JSON.stringify({ id: b.id, product: b.product, userAgent: b.userAgent })}\n`);
        } catch {
          // the watcher is gone: it then knows the app by its port alone
        }
      },
      done() {
        try {
          w.stdin?.write('done\n');
        } catch {
          // it keeps the terminal a few seconds longer
        }
      },
    };
  } catch {
    return undefined;
  }
}

/** Run the command. Resolves with the exit code once the app, or the person, ended it. */
export async function runElectron(argv: string[], io: ElectronIo): Promise<number> {
  let args: ElectronArgs;
  try {
    args = parseArgs(argv);
  } catch (e) {
    io.err(`reins-electron: ${(e as Error).message}\n${USAGE}\n`);
    return 2;
  }
  if (args.help) {
    io.out(`${USAGE}\n`);
    return 0;
  }
  const say = (line: string): void => io.out(`reins-electron: ${line}\n`);
  const env = { ...(io.env ?? process.env) };
  // With this set an Electron executable runs as plain Node and shows no window.
  delete env['ELECTRON_RUN_AS_NODE'];

  const bundleFile = args.bundle !== undefined ? resolve(args.bundle) : bundlePath();
  if (bundleFile === undefined || !existsSync(bundleFile)) {
    io.err('reins-electron: the page bundle reins-adopt.iife.js is missing: build the package (npm run build), or name it with --bundle\n');
    return 1;
  }
  const pageSource = readFileSync(bundleFile, 'utf8');

  // ───────── the debugging connection ─────────
  /** A pipe is this command's alone. A port is every local program's: what is adopted through one is never vouched for. */
  const pipe = args.attach === undefined && args.debugPort === undefined;
  let child: ChildProcess | undefined;
  let childExit: Promise<number> | undefined;
  let spawnFailed = false;
  let transport: CdpTransport;
  /** With --debug-port: where the app's port is, the browser this command found behind it, and the watcher for a killed command. */
  let portEnd: DebugEndpoint | undefined;
  let known: PortBrowser | undefined;
  let watcher: ReturnType<typeof startWatcher>;
  /** The debugging connection, once there is one. */
  let cdp: Cdp | undefined;

  /**
   * End the app this command started, on every way out. With a pipe, closing the pipe ends
   * Chromium, and the process handle is there if it does not. With a port, the app is the
   * browser behind the port, whatever process that is by now: it is closed over the port,
   * and the port is asked again afterwards. Resolves false when the app is still there.
   */
  const endApp = async (): Promise<boolean> => {
    let ended = true;
    if (portEnd !== undefined) {
      const end = portEnd;
      const same = (b: PortBrowser): boolean => sameBrowser(known, b);
      if (cdp !== undefined && !cdp.closed) await Promise.race([cdp.send('Browser.close').catch(() => undefined), sleep(2000)]);
      cdp?.close();
      // Ask the port, not the process: the one this command started may have been a starter.
      const waitMs = io.closeWaitMs ?? 5000;
      let result = await closePortBrowser(end, same, waitMs);
      if (result === 'still') result = await closePortBrowser(end, same, waitMs);
      if (result === 'closed') say('the app behind port ' + end.port + ' was closed over that port');
      else if (result === 'other') say('port ' + end.port + ' is now answered by another program\'s browser, which is left alone');
      else if (result === 'still') {
        ended = false;
        io.err(
          'reins-electron: WARNING: the app is STILL RUNNING and its debugging port ' + end.port + ' is STILL OPEN. It did not close when asked over that port. ' +
            'Any program on this machine can control the app through it. End the app yourself.\n',
        );
      }
      // The watcher looks at the port a little longer, for an instance of the app that comes up late. It has nothing more to say here.
      if (ended) watcher?.done();
    } else cdp?.close();
    if (child !== undefined && childExit !== undefined) {
      // The handle of the process this command started, never its number: the handle cannot come to mean another process.
      const exited = await Promise.race([childExit, sleep(3000).then(() => undefined)]);
      if (exited === undefined && !spawnFailed) {
        child.kill();
        await Promise.race([childExit, sleep(3000)]);
      }
    }
    return ended;
  };

  try {
    if (args.attach !== undefined) {
      const end = debugEndpoint(args.attach);
      transport = await wsTransport(await browserWsUrl(end));
      say('attached to the debugging port at ' + end.host + ':' + end.port + ': any program on this machine can use that port too, so the pages count as unverified');
    } else {
      const command = args.command!;
      const flag = pipe ? '--remote-debugging-pipe' : '--remote-debugging-port=' + args.debugPort;
      let end: DebugEndpoint | undefined;
      if (!pipe) {
        end = debugEndpoint(String(args.debugPort));
        // The port has to be free of browsers: this command would otherwise adopt, and later close, an app it did not start.
        const there = await portBrowser(end, 1000);
        if (there !== undefined) {
          throw new Error('a debugging port already answers at 127.0.0.1:' + end.port + ' (' + there.product.slice(0, 60) + '): another app has it. Choose another port for --debug-port, or adopt that app with --attach ' + end.port);
        }
      }
      child = (io.spawn ?? defaultSpawn(env))(command, [flag, ...args.commandArgs], pipe);
      const started = child;
      childExit = new Promise<number>((done) => {
        started.once('exit', (code) => done(code ?? 1));
        started.once('error', (e) => {
          spawnFailed = true;
          io.err('reins-electron: cannot start ' + command + ': ' + e.message + '\n');
          done(1);
        });
      });
      if (end === undefined) {
        transport = pipeTransport(started.stdio[3] as Writable, started.stdio[4] as Readable);
        say('started ' + basename(command) + ' with a debugging pipe (no port is open)');
      } else {
        portEnd = end;
        say('started ' + basename(command) + ' with a debugging port on 127.0.0.1:' + end.port + ': any program on this machine can control the app through it, so its pages count as unverified');
        watcher = io.spawn === undefined ? startWatcher(end.port, env) : undefined;
        if (io.spawn === undefined && watcher === undefined) {
          io.err('reins-electron: warning: the watcher process could not be started: if this command is killed, the app stays running with its debugging port open\n');
        }
        // The app is whatever answers on the port: the process just started may be a starter that leaves at once.
        let found: PortBrowser | undefined;
        for (const until = Date.now() + 30_000; found === undefined && !spawnFailed && Date.now() < until; ) {
          found = await portBrowser(end, 1000);
          if (found === undefined) await sleep(250);
        }
        if (spawnFailed) throw new Error('the app could not be started');
        if (found === undefined) throw new Error('the app did not open its debugging port ' + end.port + ' within 30 s: it may refuse remote debugging, or have handed over to an instance that was already running');
        known = found;
        watcher?.tell(found);
        transport = await wsTransport(found.ws);
      }
    }
  } catch (e) {
    io.err('reins-electron: ' + (e as Error).message + '\n');
    await endApp();
    return 1;
  }
  cdp = new Cdp(transport);
  const debugging = cdp;
  const gone = new Promise<void>((done) => debugging.onClose(done));
  /** The process this command started is gone. With a pipe that is the app; with a port it need not be. */
  const appExit = pipe && childExit !== undefined ? childExit : new Promise<number>(() => {});

  try {
    const version = await withTimeout(
      Promise.race([debugging.send<{ product?: string }>('Browser.getVersion'), appExit.then(() => Promise.reject(new Error('the app ended before it answered')))]),
      30_000,
      'the app did not answer on its debugging connection within 30 s: it may refuse remote debugging, or have handed over to an instance that was already running (see docs/ELECTRON.md, "Apps that refuse")',
    );
    say('debugging connection open (' + String(version.product ?? 'unknown browser').slice(0, 60) + ')');
  } catch (e) {
    io.err('reins-electron: ' + (e as Error).message + '\n');
    await endApp();
    return 1;
  }
  if (portEnd !== undefined && childExit !== undefined) {
    const port = portEnd.port;
    void childExit.then(() => {
      if (!debugging.closed) say('the process this command started has ended, and the app runs on as another (a starter, or an app that started itself again): this command stays with the app behind port ' + port);
    });
  }

  // ───────── where the pages' frames go ─────────
  const app: AppInfo = {
    id: args.appId ?? appIdFrom(args.command ?? 'electron-app'),
    name: args.appName ?? (args.command !== undefined ? basename(args.command, extname(args.command)) : 'Electron app'),
    version: '0',
    description: 'An Electron app adopted through its debugging connection. It declares no actions: use the UI tree.',
  };
  let hub: Hub | undefined;
  let hubOrigins: string[] = [];
  let hubStarting: Promise<Hub> | undefined;
  /** Resolves with what to tell the person when the hosted hub cannot start: the command then ends. */
  let hubFailed: (why: string) => void = () => {};
  const failed = new Promise<string>((done) => (hubFailed = done));
  let connect: AdoptOptions['connect'];
  if (args.hub !== undefined) {
    let key: string | undefined;
    if (args.surfaceKeyFile !== undefined) {
      try {
        key = readFileSync(resolve(args.surfaceKeyFile), 'utf8').trim();
      } catch {
        io.err('reins-electron: cannot read the surface key file ' + resolve(args.surfaceKeyFile) + '\n');
        await endApp();
        return 1;
      }
    }
    connect = { hub: args.hub, transport: args.transport, ...(key !== undefined && { key }) };
    say('pages connect to the hub at ' + args.hub + ' (transport ' + args.transport + '); that hub has to admit their origin');
    if (key === undefined) {
      io.err(
        'reins-electron: warning: joining a hub without a surface key. The pages cannot tell that hub from another program on its port, and the hub admits by origin alone: ' +
          "the app's own scripts, or any page of the same origin, can connect there as this app. " +
          (pipe
            ? 'Give the hub a key for the app id and require keys (reins-hub --surface-key <app id>=<file> --require-key), and pass the same file here with --surface-key-file.\n'
            : 'With a debugging port there is no key to give: the pages stay unverified.\n'),
      );
    }
  } else {
    const startHosted = async (origins: string[]): Promise<Hub> => {
      const tokenFile = resolve(args.tokenFile ?? '.reins/token');
      const { key, created } = loadOrCreateSecret(tokenFile, 'token', MIN_KEY_CHARS);
      // Every surface of this hub is a page linked from here, so its socket takes agents only.
      // The hub's policy is the pages': it offers the person the same levels and grants the same scopes.
      const h = await startHub({ port: args.port, agents: [{ kid: 'default', key }], surfaces: { origins }, surfaceSockets: false, policy: pagePolicy(args) });
      hubOrigins = origins;
      say('hub listening on ' + h.url + ' for agents (profile guarded)');
      say('adopting pages of: ' + origins.join(', '));
      say('the hub lists these pages as ' + (pipe ? 'verified: this command alone holds the debugging pipe' : 'NOT verified: other programs can use the debugging port'));
      say('token file: ' + tokenFile + ' (agent kid "default", ' + (created ? 'created' : 'reused') + ')');
      if (args.announce) {
        try {
          announceHub({ url: h.url, port: h.port, pid: process.pid, started: new Date().toISOString(), profile: 'guarded', origins: [...origins], tokenFile });
          const entry = shellEntry(here);
          if (entry !== undefined) say('agent launcher: node "' + writeLauncher(entry) + '" <tool>');
        } catch (e) {
          io.err("reins-electron: warning: could not announce the hub in the user's Reins folder: " + (e as Error).message + '\n');
        }
      }
      return h;
    };
    if (args.origins.includes('null')) {
      io.err('reins-electron: warning: --allow-origin null adopts every page of the app that has an opaque origin: a data: page, a page on a scheme the app did not register as standard, whatever it shows.\n');
    }
    const hubFor = (origins: string[]): Promise<Hub> =>
      (hubStarting ??= startHosted(origins).then(
        (h) => (hub = h),
        (e) => {
          const why = (e as NodeJS.ErrnoException).code === 'EADDRINUSE' ? 'port ' + args.port + ' is in use, perhaps by a hub that is already running: join it with --hub ws://127.0.0.1:' + args.port + ', or host another with --port' : (e as Error).message;
          hubFailed('cannot start the hub: ' + why);
          throw e;
        },
      ));
    // Without --allow-origin the app's first pages say which origin this is about, when they
    // agree. An origin that says nothing about the app is never taken from a page.
    const chooser = originChooser();
    const told = new Set<string>();
    if (args.origins.length > 0) await hubFor(args.origins).catch(() => undefined);
    else say("waiting for the app's first page, to learn its origin");
    connect = {
      link: async (link, page) => {
        let h: Hub;
        if (args.origins.length > 0) h = await hubFor(args.origins);
        else if (hubStarting !== undefined) h = await hubStarting;
        else {
          const origin = inferredOrigin(page.origin);
          if (origin === undefined) {
            if (!told.has(page.origin)) {
              say(
                page.origin === 'null'
                  ? 'a page with an opaque origin (null) is not adopted, and does not decide which origin is: name it with --allow-origin null to adopt such pages'
                  : 'a page of the web site ' + page.origin + ' is not adopted, and does not decide which origin is: a site is not the app. Name it with --allow-origin to adopt its pages',
              );
            }
            told.add(page.origin);
            return false;
          }
          const choice = await chooser.offer(origin);
          if ('conflict' in choice) {
            hubFailed('the app shows pages of more than one origin (' + choice.conflict.join(', ') + '), and which of them is the app is not this command\'s to guess: name the ones to adopt with --allow-origin');
            return false;
          }
          h = await hubFor(choice.origins);
        }
        if (!originAllowed(page.origin, hubOrigins)) return false;
        // With a pipe, this command put the driver there itself and nobody else can reach it:
        // it vouches for the page. With a port, any local program can type in the page and
        // speak on its link, so the hub is told nothing of the kind.
        h.broker.accept(link, pipe ? { origin: page.origin, vouched: true } : { origin: page.origin });
        return true;
      },
    };
  }

  say('levels the person may set in the panel: ' + capLevels(args.levels).join(', ') + (args.levels.length > 0 ? '' : ' (--levels offers auto and bypass)') + (args.hub !== undefined && args.levels.length > 0 ? '; the hub has to offer them too' : ''));
  if (args.scopes !== undefined) say('scopes an agent may be granted: ' + args.scopes.join(', '));

  // ───────── someone has to look ─────────
  // A request that asks or waits in the app's window while that window is not in front:
  // this command says so once, here in its own terminal, with a bell. It flashes nothing
  // and raises nothing in the app: over a debugging connection there is no way to flash a
  // taskbar button, and the app's window and notifications are the app's.
  const pending = new Map<AdoptedPage, number>();
  let told = false;
  const attention = (page: AdoptedPage, n: { asking: number; waiting: number; front: boolean }): void => {
    const count = n.asking + n.waiting;
    if (count === 0) {
      // A card that moves to the waiting list counts as neither for an instant.
      const t = setTimeout(() => {
        if (pending.get(page) === 0) pending.delete(page);
        if (pending.size === 0) told = false;
      }, 300);
      t.unref();
      pending.set(page, 0);
      return;
    }
    pending.set(page, count);
    if (n.front) {
      told = false;
      return;
    }
    if (told) return;
    told = true;
    say(`a request is waiting for your answer in the app's window (a page of origin ${page.origin}). Nothing has run. It waits there; open the window to answer`);
    io.bell?.();
  };

  // ───────── adopt, then wait ─────────
  let adoption: Adoption | undefined;
  let code = 0;
  try {
    const matches = args.match !== undefined ? urlMatcher(args.match) : undefined;
    adoption = await adopt({
      cdp: debugging,
      pageSource,
      app,
      connect,
      exclusive: pipe,
      attention,
      levels: args.levels,
      ...(args.scopes !== undefined && { scopes: args.scopes }),
      log: say,
      // A page that has no document yet is prepared; what it then loads is asked again, with its own URL.
      ...(matches !== undefined && { match: (t: { type: string; url: string }) => t.type === 'page' && !t.url.startsWith('devtools://') && (t.url === '' || t.url === 'about:blank' || matches(t.url)) }),
    });
    say(args.attach !== undefined ? 'adopting; Ctrl+C detaches and leaves the app running' : 'adopting; the app ends when this command ends');
    const stop =
      io.stopSignal ??
      new Promise<void>((done) => {
        process.once('SIGINT', () => done());
        process.once('SIGTERM', () => done());
      });
    const ended = await Promise.race([gone.then(() => 'gone' as const), stop.then(() => 'stop' as const), appExit.then(() => 'exit' as const), failed]);
    if (ended === 'gone' || ended === 'exit') say('the app closed its debugging connection');
    else if (ended !== 'stop') {
      io.err('reins-electron: ' + ended + '\n');
      code = 1;
    }
  } catch (e) {
    io.err('reins-electron: ' + (e as Error).message + '\n');
    code = 1;
  }

  // Every driver this command put into the app ends with it, whatever carries its frames:
  // a page that has its own socket to a hub would otherwise stay a live surface.
  await adoption?.stop();
  if (args.attach !== undefined) debugging.close();
  else if (!(await endApp())) code = 1;
  await hubStarting?.catch(() => undefined);
  if (hub !== undefined) {
    if (args.announce) withdrawHub(hub.port, process.pid);
    await hub.close();
  }
  return code;
}
