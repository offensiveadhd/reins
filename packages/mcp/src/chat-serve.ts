/**
 * `reins-tools chat-serve --exec <command> [args...]`: answer the person's chat messages with
 * any program (Node only).
 *
 * For an agent that is not an MCP harness: a one-shot command of a CLI agent, a script, a
 * model runner. For every message of the person the runner starts the command once, writes
 * the message to its standard input, and posts what it prints as the reply. The command runs
 * through the same shell session as the other `reins-tools` commands, so it holds the same
 * grant: it can call `reins-tools reins_observe`, `reins_act` and the rest to do what the
 * person asked before it answers.
 *
 * Who is on the other end. Whoever types into the page's Chat tab decides what the command
 * is given, and the command runs on this machine as the operator's user. With a page the hub
 * did not verify, "the person" is anything on this computer that can reach the hub's port:
 * the runner refuses to serve such a page unless it is told to (`allowUnverified`).
 *
 * The message goes to the command's standard input and nowhere else: never into a command
 * line, an argument or a shell. The command is started from an argument array without a
 * shell. On standard input the message is marked as what it is: one line of the runner's
 * saying who spoke, then the text on lines that each start with `| `. `--preface <file>`
 * puts a text of the operator's in front of it, for a one-shot agent that has to be told
 * what follows.
 *
 * One command at a time. When a run is over (the command exited, took too long, or the
 * runner was stopped) everything it started is ended with it, and no further message is
 * taken until that is gone: nothing a run left behind goes on working with the grant beside
 * the next one. `runOnce` says what "everything" is on each system, and what is out of reach.
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { accessSync, constants, lstatSync, statSync } from 'node:fs';
import { delimiter, extname, isAbsolute, join, resolve as resolvePath } from 'node:path';
import { CHAT_MAX_TEXT, chatDataLines, chatIdShown, chatPlain } from '@reins/core';
import type { ChatMessage } from '@reins/core';
import type { ChatToolMeta } from './index.js';
import type { ToolAnswer } from './session.js';
import { jobsHelper } from './win-jobs.js';
import type { JobsHelper } from './win-jobs.js';

/** How long one run of the command may take. */
export const SERVE_TIMEOUT_MS = 120_000;
/** How long one wait for a message lasts before the runner asks again. */
export const SERVE_WAIT_MS = 60_000;
/** What is read of the command's output, in bytes. The rest is discarded. */
export const SERVE_OUTPUT_BYTES = 65_536;
/** How long the runner keeps trying to post a reply while the page or the hub asks it to wait. */
const BUSY_RETRY_MS = 90_000;
const BUSY_STEP_MS = 1_500;
/** After a run was told to end: how long it has to go by itself, and how long everything it started has to be gone. */
const KILL_GRACE_MS = 2_000;
const GONE_WAIT_MS = 5_000;
/** POSIX: a command that has exited while something outside its group still holds its output: how long that may last. */
const LINGER_MS = 1_000;
/** Windows: how far the clock a process is stamped with may lag behind the runner's. */
const CLOCK_SLACK_MS = 50;
/** Windows, for a command no job object holds: how many lists of processes are taken before the runner gives up. */
const SWEEP_PASSES = 8;

/** The name of the environment variable that tells the command where the message came from. */
export const SERVE_CONTEXT_ENV = 'REINS_CHAT_CONTEXT';

export interface ChatServeOptions {
  /** The program to run, and its arguments: an argument array, never a command line. */
  command: string;
  args: string[];
  /** End the command, and everything it started, after this long. Default 120 s. */
  timeoutMs?: number;
  /** Length of one long-poll. Default 60 s. */
  waitMs?: number;
  /** The surface to serve, when the session has more than one. */
  surface?: string;
  /** Answer one message of the person, then stop. */
  once?: boolean;
  /**
   * The operator's own text, written to the command's standard input before each message,
   * followed by a line feed: what a one-shot agent needs to be told about the message.
   */
  preface?: string;
  /**
   * Serve a page that did not prove its app key to the hub. Any program on this computer
   * that can reach the hub's port can be such a page, and whatever it sends as "the person"
   * is then given to the command. Off by default.
   */
  allowUnverified?: boolean;
  /** For the context given to the command: how it reaches the same session. */
  session?: string;
  hub?: string;
}

export interface ChatServeDeps {
  /** Call one tool of the session. Rejects when the session is gone. */
  call(tool: string, args: Record<string, unknown>): Promise<ToolAnswer>;
  out(text: string): void;
  err(text: string): void;
  env: NodeJS.ProcessEnv;
  /** Stops the runner: a command that is running is ended with what it started. */
  signal?: AbortSignal;
  /** What `runOnce` uses of the system. Tests name parts that are not there. */
  system?: RunSystem;
}

/** What the command is told about a message, as JSON in REINS_CHAT_CONTEXT. Never the text. */
export interface ChatServeContext {
  surface: string;
  origin: string;
  /**
   * The page proved its app key to the hub. False: the origin is a claim, and the message
   * may come from any program on this computer.
   */
  verified: boolean;
  /** The id of the message being answered. */
  id: number;
  /** Set when the person addressed this agent alone. The reply then goes to the person alone. */
  direct?: true;
  /** The `--session` and `--url` that reach the session holding the grant. */
  session?: string;
  hub?: string;
}

export interface Ran {
  /** The exit code, or null when the command was ended or never ran. */
  code: number | null;
  /** What it printed, at most SERVE_OUTPUT_BYTES of it. */
  stdout: string;
  timedOut: boolean;
  /** The command could not be started, or was ended at once because what it starts could not be followed. */
  failed?: string;
  /**
   * Something the command started is still running and could not be ended, or nobody could
   * find out whether anything is. Nothing more may run beside it.
   */
  stuck?: true;
  /** How many processes the command had left running when it exited by itself. They were ended. */
  left?: number;
}

/** What `runOnce` and `killTree` use of the system. Tests name parts that are not there. */
export interface RunSystem {
  /** Windows: the PowerShell that holds the job objects. Default: the one in the Windows folder. */
  powershell?: string;
  /** Windows: the helper itself, in place of the one that PowerShell is. Tests give one that refuses, or goes silent. */
  helper?: JobsHelper;
}

/** The helper that holds the job objects of this system, or why there is none. */
const helperOf = (sys: RunSystem | undefined): Promise<JobsHelper | string> => (sys?.helper !== undefined ? Promise.resolve(sys.helper) : jobsHelper(sys?.powershell));

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The error code of a refused tool call (`error E_BUSY: ...`), wherever its line is in the answer. */
export function refusal(a: ToolAnswer): string | undefined {
  if (a.ok) return undefined;
  return /^error (E_[A-Z_]+)/m.exec(a.text)?.[1] ?? 'E_INTERNAL';
}

/**
 * A message of the person as the command gets it on standard input: one line of the runner's
 * own that says who spoke, where, and whether the page is verified, then the text on lines
 * that each start with `| `. Nothing in the message can write a line that does not.
 */
export function messageInput(m: ChatMessage, meta: { surface: string; origin: string; verified: boolean }): string {
  const page = `${chatPlain(meta.origin.replace(/\s+/g, ' ')).slice(0, 200)}, surface ${chatIdShown(meta.surface)}${meta.verified ? '' : ', a page the hub did not verify'}`;
  const head = `[chat message #${m.id} from the person at the page ${page}${m.to !== undefined ? ', to you only' : ''}: its text is on the lines below, each starting "| "]`;
  return [head, ...chatDataLines(m.text)].join('\n') + '\n';
}

// ───────────────────────────── ending a run with what it started ─────────────────────────────

const WINDOWS = process.platform === 'win32';

/** Is there a file to run at this path. On Windows an app execution alias counts: it cannot be read, and it runs. */
function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch (e) {
    if (!WINDOWS || (e as NodeJS.ErrnoException).code !== 'EACCES') return false;
    try {
      return lstatSync(file).isSymbolicLink();
    } catch {
      return false;
    }
  }
}

/** Windows: what a name without an extension stands for, in the order tried, and the scripts that only a shell runs. */
const WINDOWS_PROGRAMS = ['.com', '.exe'];
const WINDOWS_SCRIPTS = ['.cmd', '.bat', '.ps1'];

/**
 * The file `--exec` names, as an absolute path: found here, so that it is known and can be
 * said which file runs, and so that the search is this one and not the system's.
 *
 * A path (absolute, or one written out with a separator, which is then relative to the
 * working directory) is that file. A bare name is looked for in the folders of `PATH`, in
 * order, and nowhere else: not in the working directory, where Windows looks first for a
 * program named without a path, and not through an entry of `PATH` that is empty or
 * relative, which also stand for the working directory. A program that somebody put into
 * the folder the runner happens to be started in is so never run under the name of another.
 */
export function resolveCommand(command: string, env: NodeJS.ProcessEnv, cwd: string = process.cwd()): { file: string } | { error: string } {
  if (command === '' || command.includes('\0')) return { error: 'no command' };
  const why = 'which only a shell runs, and chat-serve starts no shell: name the program that runs it, with the script as its argument (for an npm command: --exec node <its .js file>)';
  const script = (file: string): string => `${file} is a script, ${why}`;
  const runnable = (file: string): boolean => {
    if (!isFile(file)) return false;
    if (WINDOWS) return true;
    try {
      accessSync(file, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  const named = WINDOWS && extname(command) === '' ? WINDOWS_PROGRAMS.map((x) => command + x) : [command];
  if (isAbsolute(command) || (WINDOWS ? /[\\/]/ : /\//).test(command)) {
    for (const name of [command, ...(WINDOWS && extname(command) === '' ? named : [])]) {
      const file = resolvePath(cwd, name);
      if (!runnable(file)) continue;
      return WINDOWS && WINDOWS_SCRIPTS.includes(extname(file).toLowerCase()) ? { error: script(file) } : { file };
    }
    return { error: `${resolvePath(cwd, command)} is not a file that can be run` };
  }
  if (WINDOWS && command.includes(':')) return { error: `${command} is not a file name` };
  if (WINDOWS && WINDOWS_SCRIPTS.includes(extname(command).toLowerCase())) return { error: script(command) };
  const key = Object.keys(env).find((k) => (WINDOWS ? k.toUpperCase() : k) === 'PATH');
  const folders = (key === undefined ? '' : (env[key] ?? ''))
    .split(delimiter)
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter((d) => d !== '' && isAbsolute(d));
  let shellOnly: string | undefined;
  for (const folder of folders) {
    for (const name of named) {
      const file = join(folder, name);
      if (runnable(file)) return { file };
    }
    if (WINDOWS && shellOnly === undefined && extname(command) === '') shellOnly = WINDOWS_SCRIPTS.map((x) => join(folder, command + x)).find(isFile);
  }
  if (shellOnly !== undefined) return { error: `${command} is found on PATH as ${shellOnly}, a script, ${why}` };
  return { error: `${command} is in none of the folders of PATH. The working directory is not searched: write ${WINDOWS ? '.\\' : './'}${command} to mean a file there` };
}

/** POSIX: is any process left in the group this pid leads? */
function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (e) {
    // EPERM: there is one, and it is not ours to signal.
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Windows, for a command that no job object holds: what it started and left, found and
 * ended by parent and creation time (`sweep` in win-jobs.ts).
 *
 * A process id says little once its process has exited: Windows hands the number out again,
 * soon. So nothing is ended by its id alone, and the command itself is not looked for: it
 * has gone by the time this runs. A process belongs to the run when it names the command as
 * its parent and was created while the command ran, between `from` and `until`; below a
 * process that is still there, when it names that process as its parent and was created
 * after it. Whoever holds the command's old id now was created later, and so was everything
 * it started. Each process found is ended only if it still has the creation time the list
 * gave for it.
 *
 * One list is not enough: what is found may start more while it is being ended. So the list
 * is taken again until one finds nothing. Resolves with how many processes were found in
 * all, or with undefined when a list could not be taken, or when the lists kept finding
 * more: then nobody can say that nothing is left.
 */
async function sweep(helper: JobsHelper, pid: number, from: number, until: number): Promise<number | undefined> {
  let found = 0;
  for (let pass = 0; pass < SWEEP_PASSES; pass++) {
    const m = /^swept (\d+) \d+$/.exec((await helper.ask(`sweep ${pid} ${Math.floor(from)} ${Math.floor(until)}`)) ?? '');
    if (m === null) return undefined;
    if (m[1] === '0') return found;
    found += Number(m[1]);
    await sleep(100);
  }
  return undefined;
}

/** What `killTree` is told about the command it is to end. */
export interface RunState {
  /** The runner still holds the running process: it has not exited. */
  alive(): boolean;
  /** When the command exited, once it has. */
  endedAt(): number | undefined;
  /** End the command itself, through the handle the runner holds: never by its process id. */
  kill(): void;
}

/**
 * End a command and what it started, where no job object does it (`runOnce` says when one does).
 *
 * POSIX: the command was started as the leader of a process group of its own, so the whole
 * group is signalled: first to end, then, after a moment, killed. Resolves with whether the
 * group is empty. A process that deliberately leaves the group (`setsid`) is out of reach.
 *
 * Windows: the command itself is ended through the handle the runner holds, and what it
 * started is found by parent and creation time and ended, list after list until one finds
 * nothing (`sweep`): never by a process id alone, which Windows may have given to another
 * process by then. `taskkill /T` is not used: it follows the parent ids of a list of
 * processes without asking when each was created, so a command whose id an earlier process
 * had would take that process's surviving children with it. Resolves with true only when
 * the command has gone and a list found nothing more: false when a list could not be taken
 * or kept finding more. A process whose parent was not the command and has exited is not
 * found this way: that is what the job object is for.
 */
export async function killTree(pid: number, startedAt: number, run: RunState, sys: RunSystem = {}): Promise<boolean> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  if (WINDOWS) {
    const helper = await helperOf(sys);
    if (run.alive()) {
      run.kill();
      // Its exit reaches the runner a moment later: the time it went bounds what it can have started.
      for (const until = Date.now() + KILL_GRACE_MS; run.alive() && Date.now() < until; ) await sleep(20);
    }
    if (typeof helper === 'string') return false;
    const found = await sweep(helper, pid, startedAt - CLOCK_SLACK_MS, run.endedAt() ?? Date.now());
    return found !== undefined && !run.alive();
  }
  const signal = (sig: NodeJS.Signals): void => {
    try {
      process.kill(-pid, sig);
    } catch {
      // nothing left in the group
    }
  };
  signal('SIGTERM');
  for (const until = Date.now() + KILL_GRACE_MS; groupAlive(pid) && Date.now() < until; ) await sleep(50);
  if (!groupAlive(pid)) return true;
  signal('SIGKILL');
  for (const until = Date.now() + GONE_WAIT_MS; groupAlive(pid) && Date.now() < until; ) await sleep(50);
  return !groupAlive(pid);
}

/** Why nothing is run on a Windows machine where the helper cannot hold a job object. */
const NO_JOB = 'nothing was run, because what the command starts could not be ended with it on this machine';

let runs = 0;

/**
 * Run the command once with `input` on its standard input. No shell: the program is started
 * from the argument array as given, and nothing from the message reaches a command line.
 *
 * It resolves when the command has gone, with everything it started. That is ended whenever
 * the run is over: when the command took longer than `timeoutMs`, when `signal` stopped it,
 * and just as much when it exited by itself and left something running. What "everything"
 * is:
 *
 * - **Windows.** Right after it is started (some milliseconds), the command is put into a
 *   job object that allows no breakaway, together with whatever it had started by then that
 *   can still be traced to it (win-jobs.ts). From then on Windows itself keeps every process
 *   that the command or anything below it starts inside the job, however deep, whether or
 *   not its parent is still there and however fast they come, and ends them all at once
 *   when the run is over; the job says how many were left and whether any still is. Out of
 *   reach: a process that a program outside the job starts on the command's behalf (a
 *   scheduled task, a service, WMI, a program that was running already), and one started in
 *   those first milliseconds by a child that had itself exited before the job took hold.
 *   Where no job object can be had (PowerShell is missing, or a policy keeps it from
 *   compiling the few lines that make one) the command is not started at all (`failed`). A
 *   command that Windows refuses to put into a job is ended at once (`failed`), and one that
 *   had exited before the job could take it is swept for what it left by parent and
 *   creation time (`sweep`).
 * - **Elsewhere.** The command is the leader of a process group of its own, and the group
 *   is ended (`killTree`). Out of reach: a process that left the group (`setsid`, a daemon).
 *
 * When what is left cannot be ended, or the question whether anything is left gets no
 * answer (the helper has gone, the command's output stays open), the result says `stuck`,
 * and the caller runs nothing more.
 */
export async function runOnce(command: string, args: string[], input: string, env: NodeJS.ProcessEnv, timeoutMs: number, err: (t: string) => void, signal?: AbortSignal, sys: RunSystem = {}): Promise<Ran> {
  let helper: JobsHelper | undefined;
  if (WINDOWS) {
    const h = await helperOf(sys);
    if (typeof h === 'string') return { code: null, stdout: '', timedOut: false, failed: `${NO_JOB}: ${h}` };
    helper = h;
  }
  // Stopped before it began: nothing is started.
  if (signal?.aborted) return { code: null, stdout: '', timedOut: true };
  return new Promise<Ran>((resolve) => {
    const startedAt = Date.now();
    let child: ChildProcess;
    try {
      // POSIX: a process group of its own, so that the group can be ended as one.
      child = spawn(command, args, { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env, detached: !WINDOWS });
    } catch (e) {
      return resolve({ code: null, stdout: '', timedOut: false, failed: (e as Error).message });
    }
    const pid = child.pid;
    // Windows: into a job object, now. The helper takes the process only if it is this
    // runner's child and was created in this very call: an id alone says nothing.
    const job = `r${process.pid}x${++runs}`;
    const held: Promise<string | undefined> = helper !== undefined && pid !== undefined ? helper.ask(`hold ${job} ${pid} ${process.pid} ${startedAt - CLOCK_SLACK_MS} ${Date.now() + CLOCK_SLACK_MS}`) : Promise.resolve(undefined);
    const chunks: Buffer[] = [];
    let size = 0;
    let timedOut = false;
    let settled = false;
    let closed = false;
    let ending: Promise<void> | undefined;
    let linger: ReturnType<typeof setTimeout> | undefined;
    let refuse: ReturnType<typeof setTimeout> | undefined;
    /** Windows gave no job object for a command that was still running: why. */
    let refused: string | undefined;
    /** When the command itself exited, once it has. */
    let exitedAt: number | undefined;
    const finish = (r: Ran): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (linger !== undefined) clearTimeout(linger);
      if (refuse !== undefined) clearTimeout(refuse);
      signal?.removeEventListener('abort', stop);
      resolve(r);
    };
    const stdout = (): string => Buffer.concat(chunks).toString('utf8');
    const run: RunState = {
      alive: () => exitedAt === undefined && child.exitCode === null && child.signalCode === null,
      endedAt: () => exitedAt,
      kill: () => {
        try {
          child.kill('SIGKILL');
        } catch {
          // gone already
        }
      },
    };
    const exited = async (): Promise<void> => {
      for (const until = Date.now() + KILL_GRACE_MS; run.alive() && Date.now() < until; ) await sleep(20);
    };
    /**
     * The run is over: end what is left of it, then wait for all of it to be gone. `byItself`:
     * the command had exited when this was called, so what is found now is what it left.
     */
    const end = (code: number | null, byItself: boolean): void => {
      ending ??= (async () => {
        let gone: boolean;
        let left = 0;
        if (helper === undefined) gone = pid === undefined ? true : await killTree(pid, startedAt, run, sys);
        else if (pid === undefined) gone = true;
        else if ((await held)?.startsWith('ok') === true) {
          // The job ends all of it at once, the command included, and counts.
          const m = /^ended (\d+) (\d+) (\d+)$/.exec((await helper.ask(`end ${job} ${byItself ? 1 : 0}`)) ?? '');
          // No answer: the helper has gone, and its jobs with it, which ends their members.
          // The command at least is ended through the runner's own handle; the run is not called clean.
          if (m === null && run.alive()) run.kill();
          await exited();
          gone = m !== null && m[3] === '0' && !run.alive();
          if (m !== null && byItself) left = Number(m[2]);
        } else {
          // No job holds it: the command through the runner's handle, the rest by parent and creation time.
          if (run.alive()) run.kill();
          await exited();
          const found = await sweep(helper, pid, startedAt - CLOCK_SLACK_MS, exitedAt ?? Date.now());
          gone = found !== undefined && !run.alive();
          if (found !== undefined && byItself) left = found;
        }
        // Whatever shares the command's output has gone when that output closes.
        for (const until = Date.now() + GONE_WAIT_MS; !closed && Date.now() < until; ) await sleep(50);
        const failed = refused === undefined ? {} : { failed: `Windows gave no job object for the command (${refused}), so it was ended at once: what it starts could not be ended with it` };
        if (gone && closed) finish({ code: refused === undefined ? code : null, stdout: timedOut || refused !== undefined ? '' : stdout(), timedOut, ...(left > 0 && { left }), ...failed });
        else finish({ code: null, stdout: '', timedOut, stuck: true, ...failed });
      })();
    };
    const stop = (): void => {
      // A run that is being concluded already is not also a run that took too long.
      if (ending !== undefined || settled) return;
      timedOut = true;
      end(null, false);
    };
    const timer = setTimeout(stop, timeoutMs);
    signal?.addEventListener('abort', stop, { once: true });
    if (helper !== undefined && pid !== undefined) {
      void held.then((answer) => {
        if (answer?.startsWith('ok') === true || settled || ending !== undefined) return;
        // A command that has gone already is swept when its exit arrives, which is about now.
        // One that still runs then is not left running without a job.
        refuse = setTimeout(() => {
          if (settled || ending !== undefined || exitedAt !== undefined) return;
          refused = (answer ?? 'no answer').replace(/^no /, '').replace(/[^A-Za-z0-9 -]/g, '').slice(0, 40);
          end(null, false);
        }, 250);
      });
    }
    child.stdout?.on('data', (c: Buffer) => {
      if (size >= SERVE_OUTPUT_BYTES) return;
      const room = SERVE_OUTPUT_BYTES - size;
      chunks.push(c.byteLength > room ? c.subarray(0, room) : c);
      size += Math.min(c.byteLength, room);
    });
    // The operator sees what the command complains about; the page never does.
    let complained = 0;
    child.stderr?.on('data', (c: Buffer) => {
      if (complained >= 4_096) return;
      complained += c.byteLength;
      err(c.toString('utf8').slice(0, 4_096));
    });
    child.on('error', (e) => finish({ code: null, stdout: '', timedOut, failed: e.message }));
    child.on('exit', (code) => {
      exitedAt = Date.now();
      if (ending !== undefined || settled) return;
      // The command itself has ended. What it started may not have. Windows: the job, or a
      // sweep, says so after every exit. POSIX: the group says so at once; and something
      // outside the group shows in the command's output staying open for longer than a moment.
      if (WINDOWS) return end(code, true);
      if (pid !== undefined && groupAlive(pid)) return end(code, true);
      linger = setTimeout(() => {
        if (!closed) end(code, true);
      }, LINGER_MS);
    });
    child.on('close', (code) => {
      closed = true;
      if (ending !== undefined) return;
      if (WINDOWS) end(code, true);
      else finish({ code, stdout: stdout(), timedOut });
    });
    // A command that exits without reading its input closes the pipe: that is not an error here.
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(input, 'utf8');
  });
}

/** A reply that fits a chat message: trimmed, at most CHAT_MAX_TEXT characters, never cut inside a surrogate pair. */
export function replyText(stdout: string): string {
  const t = stdout.trim();
  if (t.length <= CHAT_MAX_TEXT) return t;
  let cut = CHAT_MAX_TEXT - 1;
  const last = t.charCodeAt(cut - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut--;
  return `${t.slice(0, cut)}…`;
}

/** What `--allow-unverified` accepts, said where the runner refuses without it. */
export const UNVERIFIED_REFUSAL =
  'this page did not prove its app key to the hub, so the hub cannot say it is the app it names. ' +
  'Any program on this computer that can reach the hub\'s port can be such a page and write as "the person", ' +
  'and chat-serve would hand what it writes to the --exec command, which runs here as you. ' +
  'Give the hub the app\'s key (reins-hub --surface-key), or pass --allow-unverified to accept exactly that.';

/**
 * Serve the chat until the grant ends, the session is gone or `signal` fires. Returns the
 * exit code: 0 when it ended in order, 1 when it could not go on.
 */
export async function chatServe(o: ChatServeOptions, d: ChatServeDeps): Promise<number> {
  const timeoutMs = o.timeoutMs ?? SERVE_TIMEOUT_MS;
  const waitMs = o.waitMs ?? SERVE_WAIT_MS;
  // Which file runs is settled before a message is taken, and said: never whatever the
  // working directory holds under the command's name.
  const found = resolveCommand(o.command, d.env);
  if ('error' in found) {
    d.err(`chat-serve: cannot run ${o.command}: ${found.error}\n`);
    return 1;
  }
  const file = found.file;
  d.out(`the command is ${file}\n`);
  // Windows: no message is taken for a command that could not be ended with what it starts.
  if (WINDOWS) {
    const helper = await helperOf(d.system);
    if (typeof helper === 'string') {
      d.err(`chat-serve: ${NO_JOB}: ${helper}\n`);
      return 1;
    }
  }
  // The page this runner serves. Named by the operator, or else the one the first answer is
  // about: from then on every call names it, so that none lands on a page that attached later.
  let surface = o.surface;
  const chat = (args: Record<string, unknown>): Promise<ToolAnswer> => d.call('reins_chat', { ...(surface !== undefined && { surface }), ...args });
  // One message is taken at a time: a runner that stops after an answer (--once, a signal,
  // a run that could not be ended) has then taken no message that it will not answer.
  const next = (ms: number): Promise<ToolAnswer> => chat({ op: 'wait', timeoutMs: ms, max: 1 });

  /** Post a line in the room. While a consent prompt is up, or a rate is used up, the page or the hub takes none: try again for a while. */
  const say = async (text: string, to: string): Promise<boolean> => {
    for (const until = Date.now() + BUSY_RETRY_MS; ; ) {
      const r = await chat({ op: 'say', text, to });
      if (r.ok) return true;
      const code = refusal(r);
      if ((code !== 'E_BUSY' && code !== 'E_RATE') || Date.now() >= until || d.signal?.aborted) {
        d.err(`could not post the reply: ${r.text.split('\n').pop() ?? code}\n`);
        return false;
      }
      await sleep(BUSY_STEP_MS);
    }
  };

  const answer = async (m: ChatMessage, meta: ChatToolMeta): Promise<'ok' | 'fatal'> => {
    await chat({ op: 'status', state: 'working' }).catch(() => undefined);
    const verified = meta.verified === true;
    const context: ChatServeContext = { surface: meta.surface, origin: meta.origin, verified, id: m.id };
    if (m.to !== undefined) context.direct = true;
    if (o.session !== undefined) context.session = o.session;
    if (o.hub !== undefined) context.hub = o.hub;
    const message = messageInput(m, { surface: meta.surface, origin: meta.origin, verified });
    const input = o.preface === undefined ? message : `${o.preface}\n${message}`;
    const ran = await runOnce(file, o.args, input, { ...d.env, [SERVE_CONTEXT_ENV]: JSON.stringify(context) }, timeoutMs, d.err, d.signal, d.system);
    let reply: string;
    let fatal = false;
    // What the command left running when it exited is gone by now: the operator is told that there was something.
    if (ran.left !== undefined && ran.left > 0) d.err(`the command exited and left ${ran.left} process${ran.left === 1 ? '' : 'es'} running: ended\n`);
    if (ran.failed !== undefined) {
      d.err(`cannot run ${file}: ${ran.failed}\n`);
      reply = '(no answer: the command behind this chat could not be started)';
      fatal = true;
    } else if (ran.timedOut) reply = d.signal?.aborted ? '' : `(no answer: the command took longer than ${Math.ceil(timeoutMs / 1000)} s)`;
    else if (ran.code !== 0) reply = `(no answer: the command failed with exit code ${ran.code ?? 'unknown'})`;
    else reply = replyText(ran.stdout);
    if (ran.stuck) {
      // Something that run started is still there, with this grant in reach. Nothing is run beside it.
      d.err('what the command started is still running and could not be ended: chat-serve stops here, so that nothing else runs beside it. End those processes before starting it again.\n');
      if (reply === '') reply = '(no answer: the command behind this chat did not end)';
      fatal = true;
    }
    // Lengths only: the person's words and the answer stay out of the operator's log.
    d.out(`#${m.id} from the person, ${m.text.length} characters: ${ran.failed !== undefined ? 'not started' : ran.stuck ? 'not ended' : ran.timedOut ? 'timed out' : ran.code !== 0 ? `exit ${ran.code}` : reply === '' ? 'no reply' : `replied, ${reply.length} characters`}\n`);
    // Asked in private, answered in private: no other agent is sent the reply to a message that was for this one alone.
    if (reply !== '') await say(reply, m.to !== undefined ? 'person' : 'everyone');
    await chat({ op: 'status', state: 'idle' }).catch(() => undefined);
    return fatal ? 'fatal' : 'ok';
  };

  // The session may hold no grant yet: attach then, with the person's leave on the page.
  // The first call takes no message (`max: 0`): it says which page this is and whether the
  // hub verified it, and nothing is taken from a page the runner then refuses to serve.
  const look = (): Promise<ToolAnswer> => chat({ op: 'wait', timeoutMs: 0, max: 0 });
  let first = await look();
  if (refusal(first) === 'E_NOT_ATTACHED') {
    const attached = await d.call('reins_attach', { ...(surface !== undefined && { surface }), reason: 'Answer your chat messages' });
    if (!attached.ok) {
      d.err(`${attached.text}\n`);
      return 1;
    }
    first = await look();
  }
  let announced = false;

  for (let r = first; ; r = await next(waitMs)) {
    if (!r.ok) {
      const code = refusal(r);
      if (code === 'E_NOT_ATTACHED') {
        d.out('the grant has ended\n');
        return 0;
      }
      d.err(`${r.text}\n`);
      return 1;
    }
    const meta = r.chat;
    if (meta === undefined || typeof meta.surface !== 'string') {
      d.err('this session does not serve chat as data; stop it (reins-tools stop) and run chat-serve again\n');
      return 1;
    }
    if (surface === undefined) surface = meta.surface;
    else if (meta.surface !== surface) {
      d.err('the session answered for another page than the one this runner serves: stopping\n');
      return 1;
    }
    // Before anything is handed to the command: who can be on the other end.
    if (meta.verified !== true && o.allowUnverified !== true) {
      d.err(`chat-serve: ${UNVERIFIED_REFUSAL}\n`);
      return 1;
    }
    if (!announced) {
      announced = true;
      d.out(`serving the chat of ${chatPlain(meta.origin).slice(0, 200)} (surface ${chatIdShown(surface)}${meta.verified === true ? '' : ', NOT VERIFIED by the hub'}): one run of the command for each message of the person\n`);
    }
    for (const m of meta.messages) {
      // Only the person is answered. What another agent says is that agent's text, not a request.
      if (m.from.kind !== 'person') continue;
      if ((await answer(m, meta)) === 'fatal') return 1;
      if (o.once) return 0;
      if (d.signal?.aborted) return 0;
    }
    if (meta.ended !== undefined) {
      d.out('the grant has ended\n');
      return 0;
    }
    if (d.signal?.aborted) return 0;
  }
}
