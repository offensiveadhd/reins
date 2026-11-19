/**
 * The shell tools (Node only): the adapter's eight tools as commands, for an agent that
 * has a shell and no MCP registration, plus the few commands that make a machine ready
 * without a person typing anything.
 *
 *   reins-tools reins_attach '{"reason":"order a coffee"}'
 *   reins-tools reins_act '{"action":"cart.add","args":{"sku":"latte"}}'
 *
 * A hub leaves a launcher in the user's Reins folder, so the same works from any folder
 * and any shell, whether or not this package is on PATH:
 *
 *   node "$HOME/.reins/reins.mjs" reins_attach
 *
 * The first tool call starts a session (session.ts) in the background, which holds the
 * hub connection and the grant between commands. Kept apart from shell-cli.ts, which runs
 * on import, so that this can be tested.
 */
import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync } from 'node:fs';
import { connect as netConnect } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { printable } from '@reins/agent';
import { DEFAULT_PORT, LAUNCHER_FILE, SCOPES, SESSION_ID_PATTERN, hubPort, originAllowed } from '@reins/core';
import type { HubFile, Scope, SessionFile } from '@reins/core';
import { ensureOwnerDir, pidAlive, readHubFile, reinsHome, withdrawHub, writeLauncher } from '@reins/hub';
import { DEFAULT_SESSION_ID, DEFAULT_SESSION_NAME, TOOL_NAMES, askSession, liveSession, readSessionFile, startSession } from './session.js';
import type { SessionOptions, ToolAnswer } from './session.js';

export const USAGE = `usage: reins-tools <tool> [arguments] [options]
       reins-tools up --allow-origin <origin>... | status | stop | down | setup

tools, the same eight the MCP adapter has (the reins_ prefix may be left out):
  reins_surfaces   list the pages connected to the hub
  reins_attach     call first: asks the person on the page, returns the app's prompt card
  reins_observe    the page as a compact tree, then only what changed
  reins_act        call an action the app exposes
  reins_ui         click, type, select, scroll, key
  reins_cursor     move, show or hide the agent cursor
  reins_show       toast, highlight, app view, clear
  reins_batch      up to 20 steps in one call

arguments: the tool's arguments as one JSON object, given as
  '{"action":"cart.add"}'   one argument in single quotes (bash, zsh, PowerShell 7.3+)
  -                         read from standard input (any shell; in Windows PowerShell:
                            '{"action":"cart.add"}' | reins-tools reins_act -)
  @args.json                read from a file

commands:
  up       start a hub in the background unless one is running; --allow-origin names the
           page's origin, --profile open|guarded|kiosk (default guarded), --port
  status   what is running: the hub, this session, the launcher
  stop     end this session; the page shows the agent has left
  down     stop a hub that \`up\` started
  setup    write the launcher: node "$HOME/.reins/reins.mjs" <tool>
  mcp      be the stdio MCP adapter, for a harness that wants the tools registered:
           claude mcp add --scope user reins node "$HOME/.reins/reins.mjs" mcp

options:
  --url <ws url>        hub URL (default ws://127.0.0.1:${DEFAULT_PORT})
  --session <id>        tell two agent sessions on one hub apart (default ${DEFAULT_SESSION_ID})
  --name <agent name>   name shown to the person; taken when the session starts
  --token-file <path>   file holding the key (default: the one the running hub announced)
  --scopes <a,b,c>      scopes the session may request (${SCOPES.join(', ')})
  --data-dir <dir>      directory reins_show may read JSON files from

Nothing is registered and no session needs a restart: a hub that is running has
announced itself in the user's Reins folder (~/.reins, or REINS_HOME).`;

/** What the commands need from the outside. Tests replace the parts that start processes. */
export interface ShellIo {
  out(text: string): void;
  err(text: string): void;
  /** All of standard input, for `-`. */
  readStdin(): Promise<string>;
  env?: NodeJS.ProcessEnv;
  /** Start a session for these options. Default: a detached `node shell-cli.js serve ...`. */
  spawnSession?(options: SessionOptions & { tokenFile?: string }): void | Promise<void>;
  /** Start a hub with these arguments, its output appended to `log`. Default: a detached `node hub/cli.js ...`. Returns the pid. */
  spawnHub?(args: string[], log: string): number;
  /** Is something listening on this loopback port. */
  listening?(port: number): Promise<boolean>;
  /** End a process. Default: `process.kill`. */
  kill?(pid: number): void;
  /** How long to wait for a process this started, in ms. */
  startTimeoutMs?: number;
}

interface Parsed {
  cmd: string | undefined;
  rest: string[];
  help: boolean;
  url?: string;
  session?: string;
  name?: string;
  tokenFile?: string;
  dataDir?: string;
  scopes?: Scope[];
  idleMs?: number;
  origins: string[];
  profile?: string;
}

class UsageError extends Error {}

function parse(argv: string[]): Parsed {
  const p: Parsed = { cmd: undefined, rest: [], help: false, origins: [] };
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const value = (): string => {
      const v = argv[++i];
      if (v === undefined) throw new UsageError(`${a} needs a value`);
      return v;
    };
    switch (a) {
      case '--help':
      case '-h':
        p.help = true;
        break;
      case '--url':
        p.url = value();
        break;
      case '--port': {
        const v = value();
        if (!/^\d{1,5}$/.test(v) || Number(v) < 1 || Number(v) > 65_535) throw new UsageError(`invalid port ${v}`);
        p.url = `ws://127.0.0.1:${Number(v)}`;
        break;
      }
      case '--session':
        p.session = value();
        if (!SESSION_ID_PATTERN.test(p.session)) throw new UsageError('--session is 1 to 32 letters, digits, "-" or "_"');
        break;
      case '--name':
        p.name = value();
        break;
      case '--token-file':
        p.tokenFile = resolve(value());
        break;
      case '--data-dir':
        p.dataDir = resolve(value());
        break;
      case '--scopes': {
        const list = value()
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const bad = list.find((s) => !(SCOPES as readonly string[]).includes(s));
        if (bad !== undefined) throw new UsageError(`unknown scope ${JSON.stringify(bad)}`);
        if (list.length === 0) throw new UsageError('--scopes is empty');
        p.scopes = list as Scope[];
        break;
      }
      case '--idle-ms': {
        const v = Number(value());
        if (!Number.isFinite(v) || v < 1000) throw new UsageError('--idle-ms is a number of milliseconds, 1000 or more');
        p.idleMs = v;
        break;
      }
      case '--allow-origin':
        p.origins.push(value());
        break;
      case '--profile':
        p.profile = value();
        if (!['open', 'guarded', 'kiosk'].includes(p.profile)) throw new UsageError(`unknown profile ${p.profile} (open, guarded or kiosk)`);
        break;
      default:
        // `-` alone is standard input; anything else that starts with `--` is a typo, not arguments.
        if (a.startsWith('--')) throw new UsageError(`unknown option ${a}`);
        rest.push(a);
    }
  }
  p.cmd = rest[0];
  p.rest = rest.slice(1);
  return p;
}

/** `attach` and `reins_attach` both name the tool. */
export function toolName(cmd: string): string | undefined {
  const n = cmd.startsWith('reins_') ? cmd : `reins_${cmd}`;
  return (TOOL_NAMES as readonly string[]).includes(n) ? n : undefined;
}

/**
 * The tool's arguments from the command line: nothing, one JSON object, `@file`, or `-`
 * for standard input. A byte order mark in front is dropped: PowerShell puts one there
 * when it pipes text.
 */
export async function readArguments(rest: string[], io: Pick<ShellIo, 'readStdin'>): Promise<Record<string, unknown>> {
  if (rest.length === 0) return {};
  if (rest.length > 1) throw new Error('give the arguments as one JSON object: one quoted argument, @<file>, or - for standard input');
  const given = rest[0]!;
  let text: string;
  if (given === '-') text = await io.readStdin();
  else if (given.startsWith('@')) {
    try {
      text = readFileSync(resolve(given.slice(1)), 'utf8');
    } catch {
      throw new Error(`cannot read ${given.slice(1)}`);
    }
  } else text = given;
  text = text.replace(/^﻿/, '').trim();
  if (text === '') return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // What Windows PowerShell 5 and PowerShell before 7.3 leave of '{"a":"b"}': {a:b}.
    const stripped = given !== '-' && !given.startsWith('@') && /^\s*[[{]/.test(text) && !text.includes('"');
    throw new Error(
      'the arguments are not valid JSON' +
        (stripped
          ? '. The double quotes are gone, which is what Windows PowerShell does to an argument: pipe the JSON instead and pass - in its place, as in  \'{"action":"cart.add"}\' | node "$HOME/.reins/reins.mjs" reins_act -  (or use @<file>)'
          : ': pass one JSON object as one quoted argument, as @<file>, or as - to read standard input'),
    );
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('the arguments must be a JSON object');
  return value as Record<string, unknown>;
}

const here = dirname(fileURLToPath(import.meta.url));
/** This command's own entry point, for the session process and the launcher. */
export const SHELL_ENTRY = join(here, 'shell-cli.js');

/** The hub's command line, seen from this file: `dist/hub` in the published package, `packages/hub/dist` in a checkout. */
function hubEntry(): string | undefined {
  for (const rel of ['../hub/cli.js', '../../hub/dist/cli.js']) {
    const p = resolve(here, rel);
    if (existsSync(p)) return p;
  }
  return undefined;
}

function spawnDetached(args: string[], log: string, cwd: string, env: NodeJS.ProcessEnv): number {
  const fd = openSync(log, 'a', 0o600);
  try {
    const child = spawn(process.execPath, args, { detached: true, stdio: ['ignore', fd, fd], windowsHide: true, cwd, env });
    child.unref();
    return child.pid ?? 0;
  } finally {
    closeSync(fd);
  }
}

function tcpListening(port: number): Promise<boolean> {
  return new Promise((done) => {
    const s = netConnect({ host: '127.0.0.1', port });
    const end = (v: boolean): void => {
      s.destroy();
      done(v);
    };
    s.setTimeout(1000, () => end(false));
    s.once('connect', () => end(true));
    s.once('error', () => end(false));
  });
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The last lines of a log, for a process that did not come up. */
function tail(file: string, lines = 6): string {
  try {
    return readFileSync(file, 'utf8').trim().split(/\r?\n/).slice(-lines).join('\n');
  } catch {
    return '';
  }
}

interface Ctx {
  p: Parsed;
  io: ShellIo;
  env: NodeJS.ProcessEnv;
  home: string;
  url: string;
  port: number;
  id: string;
  listening: (port: number) => Promise<boolean>;
  waitMs: number;
  /** How to write this command again, for hints. */
  self: string;
}

function sessionOptions(c: Ctx): SessionOptions & { tokenFile?: string } {
  const { p } = c;
  return {
    url: c.url,
    id: c.id,
    home: c.home,
    name: p.name ?? DEFAULT_SESSION_NAME,
    ...(p.scopes !== undefined && { scopes: p.scopes }),
    ...(p.dataDir !== undefined && { dataDir: p.dataDir }),
    ...(p.idleMs !== undefined && { idleMs: p.idleMs }),
    ...(p.tokenFile !== undefined && { tokenFile: p.tokenFile }),
  };
}

/** The `serve` arguments that start a session process with these options. */
function serveArgs(o: SessionOptions & { tokenFile?: string }): string[] {
  const a = [SHELL_ENTRY, 'serve', '--url', o.url!, '--session', o.id!, '--name', o.name!];
  if (o.scopes !== undefined) a.push('--scopes', o.scopes.join(','));
  if (o.dataDir !== undefined) a.push('--data-dir', o.dataDir);
  if (o.idleMs !== undefined) a.push('--idle-ms', String(o.idleMs));
  if (o.tokenFile !== undefined) a.push('--token-file', o.tokenFile);
  return a;
}

/** The running session, started first when there is none. */
async function ensureSession(c: Ctx): Promise<SessionFile> {
  const running = await liveSession(c.home, c.port, c.id);
  if (running !== undefined) return running;
  const options = sessionOptions(c);
  const log = join(c.home, `session-${c.port}-${c.id}.log`);
  if (c.io.spawnSession) await c.io.spawnSession(options);
  else {
    ensureOwnerDir(c.home);
    spawnDetached(serveArgs(options), log, c.home, c.env);
  }
  for (const until = Date.now() + c.waitMs; Date.now() < until; ) {
    const s = await liveSession(c.home, c.port, c.id);
    if (s !== undefined) return s;
    await sleep(100);
  }
  const why = tail(log);
  throw new Error(`the session did not start${why ? `:\n${why}` : ` (see ${log})`}`);
}

async function runTool(tool: string, c: Ctx): Promise<number> {
  let args: Record<string, unknown>;
  try {
    args = await readArguments(c.p.rest, c.io);
  } catch (e) {
    c.io.err(`error E_BAD_ARGS: ${(e as Error).message}\n`);
    return 1;
  }
  if (!(await c.listening(c.port))) {
    c.io.err(`error E_GONE: no hub is listening at ${c.url}. Start one and run this again:  ${c.self} up --allow-origin <the page's origin>\n`);
    return 1;
  }
  let session: SessionFile;
  try {
    session = await ensureSession(c);
  } catch (e) {
    c.io.err(`error E_INTERNAL: ${(e as Error).message}\n`);
    return 1;
  }
  let answer: ToolAnswer;
  try {
    answer = await askSession<ToolAnswer>(session, '/call', { tool, args });
  } catch {
    c.io.err('error E_GONE: the session stopped answering; run the command again (reins_attach first: a new session has no grant)\n');
    return 1;
  }
  // Page text may end up in a terminal: control characters are shown escaped.
  (answer.ok ? c.io.out : c.io.err)(`${printable(answer.text)}\n`);
  return answer.ok ? 0 : 1;
}

function describeHub(h: HubFile): string {
  return `hub running at ${h.url} (pid ${h.pid}, profile ${h.profile}${h.managed ? ', started by `up`' : ''})\nadmits: ${h.origins.join(', ')}\n`;
}

/** End a hub that `up` started, and take back the announcement a killed hub cannot take back itself. */
async function endHub(c: Ctx, hub: HubFile): Promise<void> {
  try {
    (c.io.kill ?? ((pid: number) => void process.kill(pid)))(hub.pid);
  } catch {
    // gone already
  }
  for (const until = Date.now() + 5000; Date.now() < until && (await c.listening(c.port)); ) await sleep(100);
  withdrawHub(hub.port, hub.pid, c.home);
}

/** The announcement of the hub on this port, when that hub is running and listening. */
async function runningHub(c: Ctx): Promise<HubFile | undefined> {
  const h = readHubFile(c.port, c.home);
  return h !== undefined && pidAlive(h.pid) && (await c.listening(c.port)) ? h : undefined;
}

async function up(c: Ctx): Promise<number> {
  const { p, io } = c;
  const wanted = [...new Set(p.origins)];
  let origins = wanted;
  const hub = await runningHub(c);
  if (hub !== undefined) {
    const missing = wanted.filter((o) => !originAllowed(o, hub.origins));
    if (missing.length === 0) {
      io.out(describeHub(hub));
      return 0;
    }
    if (!hub.managed) {
      io.err(`error E_ORIGIN: the hub at ${hub.url} (pid ${hub.pid}) was started by hand and does not admit ${missing.join(', ')}. Restart it where it runs with --allow-origin ${missing.join(' --allow-origin ')} added.\n`);
      return 1;
    }
    // One that `up` started: start it again admitting what it admitted and what is asked for. Pages reconnect by themselves.
    origins = [...new Set([...hub.origins, ...wanted])];
    await endHub(c, hub);
  } else if (await c.listening(c.port)) {
    io.err(`error E_BUSY: something is listening on port ${c.port} and has not announced itself in ${c.home}: an older Reins hub, or another program. If it is a Reins hub, stop it and run this again.\n`);
    return 1;
  }
  if (origins.length === 0) {
    io.err(`error E_BAD_ARGS: no hub is running at ${c.url}; to start one, name the page's origin:  ${c.self} up --allow-origin https://example.com\n`);
    return 1;
  }
  const log = join(c.home, `hub-${c.port}.log`);
  const args = ['--port', String(c.port), '--profile', p.profile ?? hub?.profile ?? 'guarded', ...origins.flatMap((o) => ['--allow-origin', o]), '--token-file', p.tokenFile ?? join(c.home, 'token'), '--managed'];
  let pid: number;
  if (io.spawnHub) pid = io.spawnHub(args, log);
  else {
    const entry = hubEntry();
    if (entry === undefined) {
      io.err('error E_INTERNAL: the hub is not part of this installation\n');
      return 1;
    }
    // Before the hub has made the folder, the log needs it.
    writeLauncher(SHELL_ENTRY, c.home);
    pid = spawnDetached([entry, ...args], log, c.home, c.env);
  }
  for (const until = Date.now() + c.waitMs; Date.now() < until; ) {
    const h = await runningHub(c);
    if (h !== undefined && (pid === 0 || h.pid === pid)) {
      io.out(describeHub(h));
      return 0;
    }
    if (pid !== 0 && !pidAlive(pid)) break;
    await sleep(150);
  }
  const why = tail(log);
  io.err(`error E_INTERNAL: the hub did not start${why ? `:\n${why}` : ` (see ${log})`}\n`);
  return 1;
}

async function status(c: Ctx): Promise<number> {
  const { io } = c;
  const hub = await runningHub(c);
  if (hub !== undefined) io.out(describeHub(hub) + (hub.tokenFile !== undefined ? `token file: ${hub.tokenFile}\n` : ''));
  else if (await c.listening(c.port)) io.out(`port ${c.port} is in use, but nothing has announced a hub there in ${c.home}\n`);
  else io.out(`no hub is running at ${c.url}\n`);
  const s = await liveSession(c.home, c.port, c.id);
  io.out(s !== undefined ? `session "${c.id}": running (pid ${s.pid}, shown to the person as ${JSON.stringify(s.name)})\n` : `session "${c.id}": none; the first tool call starts one\n`);
  const launcher = join(c.home, LAUNCHER_FILE);
  io.out(existsSync(launcher) ? `launcher: node "${launcher}" <tool>\n` : `launcher: none; a hub writes it when it starts, and so does  reins-tools setup\n`);
  return hub !== undefined ? 0 : 1;
}

async function stop(c: Ctx): Promise<number> {
  const s = await liveSession(c.home, c.port, c.id);
  if (s === undefined) {
    c.io.out(`session "${c.id}": none\n`);
    return 0;
  }
  await askSession(s, '/stop', {}, 5000).catch(() => undefined);
  for (const until = Date.now() + 5000; Date.now() < until && readSessionFile(c.home, c.port, c.id)?.secret === s.secret; ) await sleep(50);
  c.io.out(`session "${c.id}": ended\n`);
  return 0;
}

async function down(c: Ctx): Promise<number> {
  const hub = await runningHub(c);
  if (hub === undefined) {
    c.io.out(`no hub is running at ${c.url}\n`);
    return 0;
  }
  if (!hub.managed) {
    c.io.err(`error E_DENIED: the hub at ${hub.url} (pid ${hub.pid}) was started by hand; stop it where it runs\n`);
    return 1;
  }
  await endHub(c, hub);
  c.io.out(`hub at ${hub.url}: stopped\n`);
  return 0;
}

/** `serve`: be the session, until it ends. Started by a tool call; not for people. */
async function serve(c: Ctx): Promise<number> {
  const o = sessionOptions(c);
  const { tokenFile, ...options } = o;
  if (tokenFile !== undefined) c.env['REINS_TOKEN_FILE'] = tokenFile;
  let session;
  try {
    session = await startSession(options);
  } catch (e) {
    c.io.err(`reins-tools: ${(e as Error).message}\n`);
    return 1;
  }
  const end = (): void => void session.close();
  process.on('SIGINT', end);
  process.on('SIGTERM', end);
  await session.closed;
  return 0;
}

/** Run one command. Returns the exit code: 0 done, 1 refused or failed, 2 not understood. */
export async function runShell(argv: string[], io: ShellIo): Promise<number> {
  let p: Parsed;
  try {
    p = parse(argv);
  } catch (e) {
    io.err(`reins-tools: ${(e as Error).message}\n${USAGE}\n`);
    return 2;
  }
  if (p.help || p.cmd === undefined) {
    io.out(`${USAGE}\n`);
    return p.help ? 0 : 2;
  }
  const env = io.env ?? process.env;
  const url = p.url ?? `ws://127.0.0.1:${DEFAULT_PORT}`;
  const port = hubPort(url);
  if (port === undefined) {
    io.err('reins-tools: --url is not a ws:// URL\n');
    return 2;
  }
  const home = reinsHome(env);
  const launcher = join(home, LAUNCHER_FILE);
  const c: Ctx = {
    p,
    io,
    env,
    home,
    url,
    port,
    id: p.session ?? DEFAULT_SESSION_ID,
    listening: io.listening ?? tcpListening,
    waitMs: io.startTimeoutMs ?? 20_000,
    self: existsSync(launcher) ? 'node "$HOME/.reins/reins.mjs"' : 'reins-tools',
  };
  const tool = toolName(p.cmd);
  if (tool !== undefined) return runTool(tool, c);
  if (p.rest.length > 0) {
    io.err(`reins-tools: ${p.cmd} takes no arguments\n`);
    return 2;
  }
  switch (p.cmd) {
    case 'up':
      return up(c);
    case 'status':
      return status(c);
    case 'stop':
      return stop(c);
    case 'down':
      return down(c);
    case 'setup':
      io.out(`launcher written: node "${writeLauncher(SHELL_ENTRY, home)}" <tool>\nfrom any shell: node "$HOME/.reins/reins.mjs" reins_attach\n`);
      return 0;
    case 'serve':
      return serve(c);
    default:
      io.err(`reins-tools: unknown command ${JSON.stringify(p.cmd.slice(0, 40))}\n${USAGE}\n`);
      return 2;
  }
}
