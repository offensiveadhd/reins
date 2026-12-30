/**
 * The caller's side of a shell session (Node only): find the session of session.ts and ask
 * it something.
 *
 * Every shell command is a process of its own that runs this and ends, so what this file
 * imports is paid for on every call. It must not import the MCP SDK, zod, `@reins/hub` or
 * session.ts: those belong to the session process, and to the commands that start things.
 */
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { HOME_DIR, parseSessionFile, sessionFileName } from '@reins/core';
import type { SessionFile } from '@reins/core';
import type { ChatToolMeta } from './index.js';

/** The tools a session serves: the stdio adapter's, by the same names. */
export const TOOL_NAMES = ['reins_surfaces', 'reins_attach', 'reins_observe', 'reins_read', 'reins_act', 'reins_ui', 'reins_cursor', 'reins_show', 'reins_chat', 'reins_batch'] as const;
export const DEFAULT_SESSION_ID = 'default';
export const DEFAULT_SESSION_NAME = 'shell-agent';
/**
 * Longer than a consent prompt may stay up (60 s), with room for the page to answer, and
 * longer than the longest `reins_chat` wait (150 s).
 */
export const CALL_TIMEOUT_MS = 180_000;
/** How long the taking of chat messages a wait showed may last. */
const TAKE_TIMEOUT_MS = 30_000;

/** What a running session was started with: what a later command cannot change, and is told when it tries. */
export interface SessionSettings {
  name: string;
  kid: string;
  scopes: string[];
  dataDir?: string;
  tokenFile?: string;
}

/** What the session answers to a tool call. */
export interface ToolAnswer {
  ok: boolean;
  text: string;
  /** `reins_chat`: the messages of the answer as data, for a program such as `chat-serve`. */
  chat?: ChatToolMeta;
  /**
   * `reins_chat` with `op: "wait"`: the messages of this answer were shown and are still
   * waiting. The caller takes them with `/take` and this value once it has the answer, and
   * the answer to that is the one to use (`askSession` does both). A caller that went away
   * before it got the answer takes nothing, and the next wait finds the messages.
   */
  claim?: string;
}

/** The user's Reins folder: `REINS_HOME`, else `.reins` in the home folder. As the hub finds it (hub/home.ts). */
export function reinsHome(env: NodeJS.ProcessEnv = process.env): string {
  const named = env['REINS_HOME'];
  return resolve(typeof named === 'string' && named !== '' ? named : join(homedir(), HOME_DIR));
}

/** Is a process with this id running. A process of another user counts as running. As the hub tells it (hub/home.ts). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function sessionFilePath(home: string, port: number, id: string): string {
  return join(home, sessionFileName(port, id));
}

/** The session file for this hub and id, or undefined when there is none or it is unreadable. */
export function readSessionFile(home: string, port: number, id: string): SessionFile | undefined {
  try {
    return parseSessionFile(readFileSync(sessionFilePath(home, port, id), 'utf8'));
  } catch {
    return undefined;
  }
}

/**
 * One request to the session's loopback port. `node:http` and not `fetch`: a process that
 * makes two small requests and ends would load all of fetch for them.
 */
function send(s: SessionFile, path: string, body: string | undefined, signal: AbortSignal): Promise<{ status: number; text: string }> {
  return new Promise((done, failed) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: s.port,
        path,
        method: body === undefined && path === '/ping' ? 'GET' : 'POST',
        headers: { authorization: `Bearer ${s.secret}`, ...(body !== undefined && { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }) },
        signal,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => done({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
        // Also a connection that ends before the answer is complete.
        res.on('error', failed);
      },
    );
    req.on('error', failed);
    req.end(body);
  });
}

/**
 * Ask a session something. Rejects when it does not answer; resolves with its JSON otherwise.
 * `signal` hangs up early: the session then cancels the call, and a chat `wait` takes no message.
 *
 * A chat `wait` hands messages over in two steps (`ToolAnswer.claim`): the first answer
 * shows them, and only now that it has arrived here are they taken, with `/take`. What this
 * resolves with is the answer to that: the messages that were taken.
 */
export async function askSession<T>(s: SessionFile, path: '/ping' | '/call' | '/stop' | '/take', body?: unknown, timeoutMs = CALL_TIMEOUT_MS + 10_000, signal?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const { status, text } = await send(s, path, body === undefined ? undefined : JSON.stringify(body), signal === undefined ? timeout : AbortSignal.any([signal, timeout]));
  if (status < 200 || status > 299) throw new Error(`the session answered ${status}`);
  const answer = JSON.parse(text) as T;
  const claim = path === '/call' && typeof answer === 'object' && answer !== null ? (answer as { claim?: unknown }).claim : undefined;
  if (typeof claim === 'string') return askSession<T>(s, '/take', { claim }, TAKE_TIMEOUT_MS, signal);
  return answer;
}

/** The session for this hub and id when it is running and answers, else undefined. With `settings`: what it was started with. */
export async function liveSession(home: string, port: number, id: string): Promise<(SessionFile & { settings?: SessionSettings }) | undefined> {
  const s = readSessionFile(home, port, id);
  if (s === undefined || !pidAlive(s.pid)) return undefined;
  try {
    const pong = await askSession<{ ok?: boolean; pid?: number; settings?: unknown }>(s, '/ping', undefined, 3_000);
    if (pong.ok !== true || pong.pid !== s.pid) return undefined;
    const t = pong.settings as Partial<SessionSettings> | undefined;
    const settings: SessionSettings | undefined =
      typeof t === 'object' && t !== null && typeof t.name === 'string' && typeof t.kid === 'string' && Array.isArray(t.scopes)
        ? { name: t.name, kid: t.kid, scopes: t.scopes.filter((x): x is string => typeof x === 'string'), ...(typeof t.dataDir === 'string' && { dataDir: t.dataDir }), ...(typeof t.tokenFile === 'string' && { tokenFile: t.tokenFile }) }
        : undefined;
    return { ...s, ...(settings !== undefined && { settings }) };
  } catch {
    return undefined;
  }
}
