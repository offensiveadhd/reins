/**
 * The shell tools (Node only): the adapter's ten tools as commands, for an agent that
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
import { connect as agentConnect, printable } from '@reins/agent';
import { DEFAULT_PORT, LAUNCHER_FILE, SCOPES, SESSION_ID_PATTERN, WS_SUBPROTOCOL, carrierOrigin, hubPort, originAllowed, wsLink } from '@reins/core';
import type { HubFile, Scope, SessionFile } from '@reins/core';
import { SERVE_CONTEXT_ENV, SERVE_TIMEOUT_MS, chatServe } from './chat-serve.js';
import { DEFAULT_SESSION_ID, DEFAULT_SESSION_NAME, TOOL_NAMES, askSession, liveSession, pidAlive, readSessionFile, reinsHome } from './session-client.js';
import type { SessionSettings, ToolAnswer } from './session-client.js';
import type { SessionOptions } from './session.js';
import { closeJobs, processBorn } from './win-jobs.js';

/**
 * The hub package, for the commands that need it. A tool call on a running session does not,
 * and every call is a new process: loaded up front, the hub and session.ts (the MCP SDK, zod)
 * were most of the time a call took. So both are imported where they are used.
 */
const hubPackage = (): Promise<typeof import('@reins/hub')> => import('@reins/hub');

export const USAGE = `usage: reins-tools <tool> [arguments] [options]
       reins-tools up [--allow-origin <origin>]... [--allow-extension <id>]... [--allow-paste] | status | stop | down | setup
       reins-tools chat-serve [options] --exec <command> [args...]

tools, the same ten the MCP adapter has (the reins_ prefix may be left out):
  reins_surfaces   list the pages connected to the hub
  reins_attach     call first: asks the person on the page, returns the app's prompt card
  reins_observe    the page as a compact tree, then only what changed
  reins_read       text the tree leaves out: of an element, a region or the page; app state
  reins_act        call an action the app exposes ("dry": true asks what it would do)
  reins_ui         click, type, select, scroll, key
  reins_cursor     move, show or hide the agent cursor
  reins_show       toast, highlight, app view, clear
  reins_chat       talk with the person in the page's Chat tab: wait, read, say, status
  reins_batch      up to 20 steps in one call

arguments: the tool's arguments as one JSON object, given as
  '{"action":"cart.add"}'   one argument in single quotes (bash, zsh, PowerShell 7.3+)
  -                         read from standard input (any shell; in Windows PowerShell:
                            '{"action":"cart.add"}' | reins-tools reins_act -)
  @args.json                read from a file

commands:
  up       start a hub in the background unless one is running; --allow-origin names the
           page's origin, --allow-extension the id of the Reins browser extension that
           may bring in tabs, --allow-paste takes pages that carry a pass (the code
           reins-tab paste prints), --profile open|guarded|kiosk (default guarded), --port
  status   what is running: the hub, this session, the launcher
  stop     end this session; the page shows the agent has left
  down     stop a hub that \`up\` started
  setup    write the launcher: node "$HOME/.reins/reins.mjs" <tool>
  mcp      be the stdio MCP adapter, for a harness that wants the tools registered:
           claude mcp add --scope user reins node "$HOME/.reins/reins.mjs" mcp
  chat-serve --exec <command> [args...]
           answer the person's chat messages with a program: each message goes to one
           run of the command on standard input, behind a line that says who wrote it,
           on lines starting "| ", and what the command prints is the reply. Whoever
           types in the page's Chat tab decides what the command is given, and the
           command runs here as you: read integrations/chat-serve/README.md first.
           The command is run without a shell, and everything after --exec is its own.
           A command named without a path is looked for in the folders of PATH, never
           in the working directory, and the runner says which file it runs.
           --timeout-ms <n> ends a run that takes longer, with what it started
           (default ${SERVE_TIMEOUT_MS}); --surface <id> names the page; --once stops
           after one answer; --preface <file> puts that file's text in front of each
           message; --wait-ms <n> is how long one wait lasts (default 60000);
           --allow-unverified serves a page that did not prove its app key to the hub:
           any program on this computer can be such a page and write as the person

options:
  --url <ws url>        hub URL (default ws://127.0.0.1:${DEFAULT_PORT})
  --session <id>        tell two agent sessions on one hub apart (default ${DEFAULT_SESSION_ID})
  --name <agent name>   name shown to the person; taken when the session starts
  --token-file <path>   file holding the key (default: the one the running hub announced)
  --kid <id>            the credential the session authenticates as (default "default"),
                        with its key in --token-file; taken when the session starts
  --scopes <a,b,c>      scopes the session may request (${SCOPES.join(', ')})
  --data-dir <dir>      directory reins_show may read JSON files from

--name, --kid, --token-file, --scopes and --data-dir are taken when a session starts.
On a session that already runs, another value is refused: stop it first.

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
  /**
   * Does what listens at the announced address prove that it is the hub with the key in the
   * announced token file. Default: an agent handshake with that key, which a hub answers
   * with a proof of the same key.
   */
  proveHub?(hub: HubFile): Promise<boolean>;
  /** When the process that holds this id now was created, in ms since 1970; undefined when it cannot be told. Default: asked of the system. */
  born?(pid: number): Promise<number | undefined>;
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
  kid?: string;
  tokenFile?: string;
  dataDir?: string;
  scopes?: Scope[];
  idleMs?: number;
  origins: string[];
  /** `up --allow-extension`: browser extensions that may carry tabs to the hub, as origins. */
  carriers: string[];
  /** `up --allow-paste`: the hub takes pages that present a pass. */
  paste: boolean;
  profile?: string;
  /** `chat-serve`: the command and its arguments, everything after `--exec`. */
  exec?: string[];
  timeoutMs?: number;
  waitMs?: number;
  surface?: string;
  once: boolean;
  prefaceFile?: string;
  allowUnverified: boolean;
}

class UsageError extends Error {}

function parse(argv: string[]): Parsed {
  const p: Parsed = { cmd: undefined, rest: [], help: false, origins: [], carriers: [], paste: false, once: false, allowUnverified: false };
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--exec') {
      // Everything after it is the command's own: nothing there is read as an option of this tool.
      p.exec = argv.slice(i + 1);
      if (p.exec.length === 0) throw new UsageError('--exec needs a command');
      break;
    }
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
      case '--kid':
        p.kid = value();
        if (!/^[A-Za-z0-9._-]{1,64}$/.test(p.kid)) throw new UsageError('--kid is 1 to 64 letters, digits, ".", "_" or "-"');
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
      case '--allow-paste':
        p.paste = true;
        break;
      case '--allow-extension': {
        const v = value();
        const origin = carrierOrigin(v);
        if (origin === null) throw new UsageError("--allow-extension takes the id of a browser extension (32 letters, shown in the extension's window) or its origin, as in chrome-extension://<id>");
        if (!p.carriers.includes(origin)) p.carriers.push(origin);
        break;
      }
      case '--timeout-ms':
      case '--wait-ms': {
        const v = Number(value());
        if (!Number.isFinite(v) || v < 100 || v > 3_600_000) throw new UsageError(`${a} is a number of milliseconds, 100 to 3600000`);
        if (a === '--timeout-ms') p.timeoutMs = v;
        else p.waitMs = Math.min(v, 150_000);
        break;
      }
      case '--surface':
        p.surface = value();
        break;
      case '--once':
        p.once = true;
        break;
      case '--allow-unverified':
        p.allowUnverified = true;
        break;
      case '--preface':
        p.prefaceFile = resolve(value());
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
  text = text.replace(/^\uFEFF/, '').trim();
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
  /** The surface of the chat message this command was started for (REINS_CHAT_CONTEXT): a tool call that names none acts there. */
  surface?: string;
}

/**
 * What `chat-serve` told the command it started, as far as it says where the grant is: the
 * session, the hub and the surface. A tool run inside such a command, as the shipped preface
 * writes it (no option at all), then reaches that session and that page, not session
 * `default` and whatever is attached there. Options on the command line come first.
 */
function chatContext(env: NodeJS.ProcessEnv): { session?: string; hub?: string; surface?: string } {
  const text = env[SERVE_CONTEXT_ENV];
  if (typeof text !== 'string' || text === '' || text.length > 4096) return {};
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return {};
  }
  if (typeof v !== 'object' || v === null) return {};
  const { session, hub, surface } = v as { session?: unknown; hub?: unknown; surface?: unknown };
  return {
    ...(typeof session === 'string' && SESSION_ID_PATTERN.test(session) && { session }),
    ...(typeof hub === 'string' && hub.length <= 512 && hubPort(hub) !== undefined && { hub }),
    ...(typeof surface === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(surface) && { surface }),
  };
}

/**
 * A later command cannot change what a running session was started with. An option that
 * asks for something else is refused, with what to do, and never dropped without a word:
 * `--scopes observe` on a session that may request every scope would otherwise read as done.
 */
function settingsMismatch(c: Ctx, running: SessionSettings | undefined): string | undefined {
  if (running === undefined) return undefined;
  const { p } = c;
  const differs: string[] = [];
  if (p.scopes !== undefined && (p.scopes.length !== running.scopes.length || p.scopes.some((s) => !running.scopes.includes(s)))) differs.push(`--scopes ${p.scopes.join(',')} (it has ${running.scopes.join(',') || 'none'})`);
  if (p.kid !== undefined && p.kid !== running.kid) differs.push(`--kid ${p.kid} (it has ${running.kid})`);
  if (p.tokenFile !== undefined && p.tokenFile !== running.tokenFile) differs.push(`--token-file ${p.tokenFile} (it has ${running.tokenFile ?? 'the key the hub announced'})`);
  if (p.dataDir !== undefined && p.dataDir !== running.dataDir) differs.push(`--data-dir ${p.dataDir} (it has ${running.dataDir ?? 'none'})`);
  if (p.name !== undefined && p.name !== running.name) differs.push(`--name ${JSON.stringify(p.name)} (it has ${JSON.stringify(running.name)})`);
  if (differs.length === 0) return undefined;
  return `session "${c.id}" is already running, and these options are taken only when a session starts: ${differs.join('; ')}. Nothing was changed and the tool was not called. End the session first (${c.self} stop${c.id === DEFAULT_SESSION_ID ? '' : ` --session ${c.id}`}), which ends its grant, or leave the option out.`;
}

function sessionOptions(c: Ctx): SessionOptions & { tokenFile?: string } {
  const { p } = c;
  return {
    url: c.url,
    id: c.id,
    home: c.home,
    name: p.name ?? DEFAULT_SESSION_NAME,
    ...(p.kid !== undefined && { kid: p.kid }),
    ...(p.scopes !== undefined && { scopes: p.scopes }),
    ...(p.dataDir !== undefined && { dataDir: p.dataDir }),
    ...(p.idleMs !== undefined && { idleMs: p.idleMs }),
    ...(p.tokenFile !== undefined && { tokenFile: p.tokenFile }),
  };
}

/** The `serve` arguments that start a session process with these options. */
function serveArgs(o: SessionOptions & { tokenFile?: string }): string[] {
  const a = [SHELL_ENTRY, 'serve', '--url', o.url!, '--session', o.id!, '--name', o.name!];
  if (o.kid !== undefined) a.push('--kid', o.kid);
  if (o.scopes !== undefined) a.push('--scopes', o.scopes.join(','));
  if (o.dataDir !== undefined) a.push('--data-dir', o.dataDir);
  if (o.idleMs !== undefined) a.push('--idle-ms', String(o.idleMs));
  if (o.tokenFile !== undefined) a.push('--token-file', o.tokenFile);
  return a;
}

/** An option that the running session cannot take: the command is refused, not run without it. */
class SettingsError extends Error {}

/** The running session, started first when there is none. */
async function ensureSession(c: Ctx): Promise<SessionFile> {
  const running = await liveSession(c.home, c.port, c.id);
  if (running !== undefined) {
    const differs = settingsMismatch(c, running.settings);
    if (differs !== undefined) throw new SettingsError(differs);
    return running;
  }
  const options = sessionOptions(c);
  const log = join(c.home, `session-${c.port}-${c.id}.log`);
  if (c.io.spawnSession) await c.io.spawnSession(options);
  else {
    // It leaves a folder that exists alone, so the hub package is loaded only to make one.
    if (!existsSync(c.home)) (await hubPackage()).ensureOwnerDir(c.home);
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
    c.io.err(`error ${e instanceof SettingsError ? 'E_BAD_ARGS' : 'E_INTERNAL'}: ${printable((e as Error).message)}\n`);
    return 1;
  }
  // Inside a run of `chat-serve`: the page the message came from, unless the call names one.
  if (c.surface !== undefined && tool !== 'reins_surfaces' && args['surface'] === undefined) args = { ...args, surface: c.surface };
  let answer: ToolAnswer;
  try {
    answer = await askSession<ToolAnswer>(session, '/call', { tool, args });
  } catch {
    c.io.err('error E_GONE: the session stopped answering; run the command again (reins_attach first: a new session has no grant)\n');
    return 1;
  }
  // The adapter has written every control character of a page's text as a visible escape
  // already (the same text an MCP client gets). `printable` stays as the last step before a
  // terminal, and finds nothing left to change.
  (answer.ok ? c.io.out : c.io.err)(`${printable(answer.text)}\n`);
  return answer.ok ? 0 : 1;
}

function describeHub(h: HubFile): string {
  const carried = h.carriers !== undefined && h.carriers.length > 0 ? `takes tabs from: ${h.carriers.join(', ')}\n` : '';
  const pasted = h.pasteKeyFile !== undefined ? 'takes pages with a pass: reins-tab paste puts one into the code it prints\n' : '';
  return printable(`hub running at ${h.url} (pid ${h.pid}, profile ${h.profile}${h.managed ? ', started by `up`' : ''})\nadmits: ${h.origins.length > 0 ? h.origins.join(', ') : 'no origin by name'}\n${carried}${pasted}`);
}

/**
 * What the hub says on its own console when it starts with a surface allowlist that names
 * no page (`null`, `file://`). A hub that `up` started writes to a log file nobody reads,
 * so `up` says it: when it starts the hub, and when it finds it running.
 */
async function warnOrigins(c: Ctx, h: HubFile): Promise<void> {
  if (h.managed !== true) return;
  const { originWarnings } = await hubPackage();
  for (const w of originWarnings(h.origins)) c.io.err(`warning: ${w}\n`);
}

/** How far the clocks behind a process's creation time and an announcement's `started` may differ. */
const BORN_SLACK_MS = 2_000;
/** How long what listens on the port has to prove that it is the hub. */
const PROVE_MS = 4_000;

/** Default `proveHub`: connect as an agent with the key in the announced token file. A hub proves that key in its answer; nothing else can. */
async function handshake(hub: HubFile): Promise<boolean> {
  if (hub.tokenFile === undefined) return false;
  let key: string;
  try {
    key = readFileSync(hub.tokenFile, 'utf8').trim();
  } catch {
    return false;
  }
  if (key === '') return false;
  const WS = (globalThis as { WebSocket?: new (url: string, protocols?: string | string[]) => { close(): void } }).WebSocket;
  if (WS === undefined) return false;
  let ws: { close(): void };
  try {
    ws = new WS(hub.url, WS_SUBPROTOCOL);
  } catch {
    return false;
  }
  // Something that takes the connection and never answers is no hub: the socket is closed, which ends the attempt.
  let late: ReturnType<typeof setTimeout> | undefined;
  const proved = (async (): Promise<boolean> => {
    try {
      const link = await wsLink(ws as Parameters<typeof wsLink>[0]);
      const client = await agentConnect({ link, key, name: 'reins-tools', handshakeTimeoutMs: PROVE_MS });
      client.close();
      return true;
    } catch {
      return false;
    }
  })();
  const gaveUp = new Promise<boolean>((r) => {
    late = setTimeout(() => {
      try {
        ws.close();
      } catch {
        // closed already
      }
      r(false);
    }, PROVE_MS);
  });
  try {
    return await Promise.race([proved, gaveUp]);
  } finally {
    clearTimeout(late);
  }
}

/**
 * Why the process an announcement names must not be ended, or undefined when it is the hub.
 *
 * An announcement outlives a hub that was killed, and its process id is then anybody's:
 * the system hands the number out again. So before anything is ended, what listens on the
 * port has to prove that it is a hub with the announced key, and the process that holds the
 * id has to be older than the announcement: a program that got the id later was created
 * after the announcement was written.
 */
async function notThatHub(c: Ctx, hub: HubFile): Promise<string | undefined> {
  if (!(await (c.io.proveHub ?? handshake)(hub))) return `what listens on port ${hub.port} did not prove that it is the hub this announcement is about${hub.tokenFile === undefined ? ' (the announcement names no token file)' : ''}`;
  const born = await (c.io.born ?? processBorn)(hub.pid);
  const announced = Date.parse(hub.started);
  if (born !== undefined && Number.isFinite(announced) && born > announced + BORN_SLACK_MS) return `process ${hub.pid} was started after the announcement was written, so it is another program that was given the same process id`;
  return undefined;
}

/**
 * End a hub that `up` started, and take back the announcement a killed hub cannot take back
 * itself. Resolves with why nothing was ended when the process the announcement names is
 * not shown to be that hub.
 */
async function endHub(c: Ctx, hub: HubFile): Promise<string | undefined> {
  const not = await notThatHub(c, hub);
  if (not !== undefined) return not;
  try {
    (c.io.kill ?? ((pid: number) => void process.kill(pid)))(hub.pid);
  } catch {
    // gone already
  }
  for (const until = Date.now() + 5000; Date.now() < until && (await c.listening(c.port)); ) await sleep(100);
  (await hubPackage()).withdrawHub(hub.port, hub.pid, c.home);
  return undefined;
}

/** The announcement of the hub on this port, when that hub is running and listening. */
async function runningHub(c: Ctx): Promise<HubFile | undefined> {
  const h = (await hubPackage()).readHubFile(c.port, c.home);
  return h !== undefined && pidAlive(h.pid) && (await c.listening(c.port)) ? h : undefined;
}

async function up(c: Ctx): Promise<number> {
  const { p, io } = c;
  const wanted = [...new Set(p.origins)];
  let origins = wanted;
  let carriers = [...p.carriers];
  let paste = p.paste;
  /** A hub that is started again keeps the key its passes were signed with. */
  let pasteKeyFile: string | undefined;
  const hub = await runningHub(c);
  if (hub !== undefined) {
    const missing = wanted.filter((o) => !originAllowed(o, hub.origins));
    const uncarried = carriers.filter((x) => !(hub.carriers ?? []).includes(x));
    const unpasted = paste && hub.pasteKeyFile === undefined;
    if (missing.length === 0 && uncarried.length === 0 && !unpasted) {
      io.out(describeHub(hub));
      await warnOrigins(c, hub);
      return 0;
    }
    if (!hub.managed) {
      const flags = [...missing.map((o) => `--allow-origin ${o}`), ...uncarried.map((x) => `--allow-extension ${x}`), ...(unpasted ? ['--allow-paste'] : [])].join(' ');
      const what = [...missing, ...uncarried.map((x) => `tabs from ${x}`), ...(unpasted ? ['pages with a pass'] : [])].join(', ');
      io.err(printable(`error E_ORIGIN: the hub at ${hub.url} (pid ${hub.pid}) was started by hand and does not admit ${what}. Restart it where it runs with ${flags} added.\n`));
      return 1;
    }
    // One that `up` started: start it again admitting what it admitted and what is asked for. Pages reconnect by themselves.
    origins = [...new Set([...hub.origins, ...wanted])];
    carriers = [...new Set([...(hub.carriers ?? []), ...carriers])];
    paste = paste || hub.pasteKeyFile !== undefined;
    pasteKeyFile = hub.pasteKeyFile;
    const not = await endHub(c, hub);
    if (not !== undefined) {
      io.err(printable(`error E_BUSY: the announcement in ${c.home} names process ${hub.pid} as the hub on port ${c.port}, but ${not}. Nothing was ended. Stop what listens on that port where it runs, and run this again.\n`));
      return 1;
    }
  } else if (await c.listening(c.port)) {
    io.err(`error E_BUSY: something is listening on port ${c.port} and has not announced itself in ${c.home}: an older Reins hub, or another program. If it is a Reins hub, stop it and run this again.\n`);
    return 1;
  }
  if (origins.length === 0 && carriers.length === 0 && !paste) {
    io.err(
      `error E_BAD_ARGS: no hub is running at ${c.url}; to start one, name the page's origin:  ${c.self} up --allow-origin https://example.com\nor the Reins browser extension that brings in tabs:  ${c.self} up --allow-extension <its id>\nor take pages that carry a pass (reins-tab paste):  ${c.self} up --allow-paste\n`,
    );
    return 1;
  }
  const log = join(c.home, `hub-${c.port}.log`);
  const args = ['--port', String(c.port), '--profile', p.profile ?? hub?.profile ?? 'guarded', ...origins.flatMap((o) => ['--allow-origin', o]), ...carriers.flatMap((x) => ['--allow-extension', x]), ...(paste ? (pasteKeyFile !== undefined ? ['--paste-key-file', pasteKeyFile] : ['--allow-paste']) : []), '--token-file', p.tokenFile ?? join(c.home, 'token'), '--managed'];
  let pid: number;
  if (io.spawnHub) pid = io.spawnHub(args, log);
  else {
    const entry = hubEntry();
    if (entry === undefined) {
      io.err('error E_INTERNAL: the hub is not part of this installation\n');
      return 1;
    }
    // Before the hub has made the folder, the log needs it.
    (await hubPackage()).writeLauncher(SHELL_ENTRY, c.home);
    pid = spawnDetached([entry, ...args], log, c.home, c.env);
  }
  for (const until = Date.now() + c.waitMs; Date.now() < until; ) {
    const h = await runningHub(c);
    if (h !== undefined && (pid === 0 || h.pid === pid)) {
      io.out(describeHub(h));
      await warnOrigins(c, h);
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
  if (hub !== undefined) io.out(describeHub(hub) + (hub.tokenFile !== undefined ? printable(`token file: ${hub.tokenFile}\n`) : ''));
  else if (await c.listening(c.port)) io.out(`port ${c.port} is in use, but nothing has announced a hub there in ${c.home}\n`);
  else io.out(`no hub is running at ${c.url}\n`);
  const s = await liveSession(c.home, c.port, c.id);
  // The name is the agent's own choice: quoted, after this command's own words, with what a session may request beside it.
  io.out(
    s !== undefined
      ? printable(`session "${c.id}": running (pid ${s.pid}${s.settings !== undefined ? `, scopes ${s.settings.scopes.join(',') || 'none'}, kid ${s.settings.kid}` : ''}), shown to the person as ${JSON.stringify(s.name)}\n`)
      : `session "${c.id}": none; the first tool call starts one\n`,
  );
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
    c.io.err(printable(`error E_DENIED: the hub at ${hub.url} (pid ${hub.pid}) was started by hand; stop it where it runs\n`));
    return 1;
  }
  const not = await endHub(c, hub);
  if (not !== undefined) {
    c.io.err(printable(`error E_DENIED: the announcement in ${c.home} names process ${hub.pid} as the hub at ${hub.url}, but ${not}. Nothing was ended: stop what listens on port ${c.port} where it runs.\n`));
    return 1;
  }
  c.io.out(printable(`hub at ${hub.url}: stopped\n`));
  return 0;
}

/** A preface is a few paragraphs, not a document. */
const MAX_PREFACE_CHARS = 16_384;

/** `chat-serve`: answer the person's chat messages with a program, through this session and its grant. */
async function serveChat(c: Ctx): Promise<number> {
  const { p, io } = c;
  if (p.exec === undefined) {
    io.err(`reins-tools: chat-serve needs --exec <command> [args...]\n${USAGE}\n`);
    return 2;
  }
  if (!(await c.listening(c.port))) {
    io.err(`error E_GONE: no hub is listening at ${c.url}. Start one and run this again:  ${c.self} up --allow-origin <the page's origin>\n`);
    return 1;
  }
  let preface: string | undefined;
  if (p.prefaceFile !== undefined) {
    try {
      preface = readFileSync(p.prefaceFile, 'utf8').replace(/^\uFEFF/, '');
    } catch {
      io.err(`error E_BAD_ARGS: cannot read ${p.prefaceFile}\n`);
      return 1;
    }
    if (preface.length > MAX_PREFACE_CHARS) {
      io.err(`error E_TOO_LARGE: the preface is longer than ${MAX_PREFACE_CHARS} characters\n`);
      return 1;
    }
  }
  let session: SessionFile;
  try {
    session = await ensureSession(c);
  } catch (e) {
    io.err(`error ${e instanceof SettingsError ? 'E_BAD_ARGS' : 'E_INTERNAL'}: ${printable((e as Error).message)}\n`);
    return 1;
  }
  // Stopping the runner ends a command that is running, with everything it started, and
  // hangs up the wait in flight, which then takes no message.
  const stop = new AbortController();
  const onSignal = (): void => stop.abort();
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    return await chatServe(
      {
        command: p.exec[0]!,
        args: p.exec.slice(1),
        once: p.once,
        allowUnverified: p.allowUnverified,
        session: c.id,
        hub: c.url,
        ...(preface !== undefined && { preface }),
        ...(p.timeoutMs !== undefined && { timeoutMs: p.timeoutMs }),
        ...(p.waitMs !== undefined && { waitMs: p.waitMs }),
        ...(p.surface !== undefined && { surface: p.surface }),
      },
      {
        call: (tool, args) => askSession<ToolAnswer>(session, '/call', { tool, args }, undefined, stop.signal),
        // What reaches a terminal has its control characters shown escaped, as for every tool.
        out: (t) => io.out(printable(t)),
        err: (t) => io.err(printable(t)),
        env: c.env,
        signal: stop.signal,
      },
    );
  } catch {
    if (stop.signal.aborted) return 0;
    io.err('error E_GONE: the session stopped answering\n');
    return 1;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    // Windows: the helper that held the job objects goes with the runner.
    closeJobs();
  }
}

/** `serve`: be the session, until it ends. Started by a tool call; not for people. */
async function serve(c: Ctx): Promise<number> {
  const options = sessionOptions(c);
  if (options.tokenFile !== undefined) c.env['REINS_TOKEN_FILE'] = options.tokenFile;
  let session;
  try {
    const { startSession } = await import('./session.js');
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
  // Inside a run of `chat-serve`, a tool reaches the session and the page of that run.
  const told = toolName(p.cmd) !== undefined ? chatContext(env) : {};
  const url = p.url ?? told.hub ?? `ws://127.0.0.1:${DEFAULT_PORT}`;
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
    id: p.session ?? told.session ?? DEFAULT_SESSION_ID,
    listening: io.listening ?? tcpListening,
    waitMs: io.startTimeoutMs ?? 20_000,
    self: existsSync(launcher) ? 'node "$HOME/.reins/reins.mjs"' : 'reins-tools',
    ...(told.surface !== undefined && { surface: told.surface }),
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
      io.out(`launcher written: node "${(await hubPackage()).writeLauncher(SHELL_ENTRY, home)}" <tool>\nfrom any shell: node "$HOME/.reins/reins.mjs" reins_attach\n`);
      return 0;
    case 'serve':
      return serve(c);
    case 'chat-serve':
      return serveChat(c);
    default:
      io.err(`reins-tools: unknown command ${JSON.stringify(p.cmd.slice(0, 40))}\n${USAGE}\n`);
      return 2;
  }
}
