/**
 * A shell session (Node only): the adapter's ten tools for an agent that has a shell and
 * no MCP registration.
 *
 * A grant lives as long as the agent's connection to the hub (SPEC 8), and a shell command
 * ends when it has printed its answer. So one small process holds the connection, and the
 * grant the person approved, between commands. It runs the very same tools as the stdio
 * adapter (`createReinsMcpServer`), so a tool called from a shell takes the same arguments
 * and answers with the same text.
 *
 * The shell tools reach it over loopback HTTP. The session file in the user's Reins
 * folder names the port and holds a bearer secret; it is owner-only, like the hub's
 * token file. Whoever can read it can use the grant, for as long as the session runs.
 */
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { connect as sdkConnect } from '@reins/agent';
import type { ReinsClient } from '@reins/agent';
import { DEFAULT_PORT, SESSION_ID_PATTERN, hubPort, parseSessionFile, randomToken, sessionFileName, timingSafeEqual } from '@reins/core';
import type { SessionFile } from '@reins/core';
import { ensureOwnerDir, pidAlive, reinsHome, writeOwnerOnlyNew } from '@reins/hub';
import { CHAT_HOLD_KEY, CHAT_META_KEY, CHAT_TAKE_KEY, DEFAULT_SCOPES, createReinsMcpServer } from './index.js';
import type { ChatToolMeta, ReinsMcpOptions } from './index.js';

/** The tools a session serves: the stdio adapter's, by the same names. */
export const TOOL_NAMES = ['reins_surfaces', 'reins_attach', 'reins_observe', 'reins_read', 'reins_act', 'reins_ui', 'reins_cursor', 'reins_show', 'reins_chat', 'reins_batch'] as const;
export const DEFAULT_SESSION_ID = 'default';
export const DEFAULT_SESSION_NAME = 'shell-agent';
/** A session nobody has called for this long ends, and its grant with it. */
export const DEFAULT_IDLE_MS = 30 * 60_000;
/**
 * Longer than a consent prompt may stay up (60 s), with room for the page to answer, and
 * longer than the longest `reins_chat` wait (150 s).
 */
export const CALL_TIMEOUT_MS = 180_000;
const MAX_BODY_BYTES = 1024 * 1024;
/** How long a caller has to take the chat messages a wait showed it, and how long the taking may last. */
const CLAIM_MS = 5 * 60_000;
const TAKE_TIMEOUT_MS = 30_000;
const MAX_CLAIMS = 256;

export interface SessionOptions extends ReinsMcpOptions {
  /** Tells two sessions on one hub apart. Default `default`. */
  id?: string;
  /** The user's Reins folder. Default `REINS_HOME`, else `~/.reins`. */
  home?: string;
  /** End after this long without a call. Default 30 minutes. */
  idleMs?: number;
  /** The file the key came from, when the session was started with one. Only told to later commands (`/ping`), so that another one is refused. */
  tokenFile?: string;
}

/** What a running session was started with: what a later command cannot change, and is told when it tries. */
export interface SessionSettings {
  name: string;
  kid: string;
  scopes: string[];
  dataDir?: string;
  tokenFile?: string;
}

export interface Session {
  /** The loopback port the session listens on. */
  port: number;
  /** The session file. */
  file: string;
  /** Resolves when the session has ended. */
  closed: Promise<void>;
  close(): Promise<void>;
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
 * Ask a session something. Rejects when it does not answer; resolves with its JSON otherwise.
 * `signal` hangs up early: the session then cancels the call, and a chat `wait` takes no message.
 *
 * A chat `wait` hands messages over in two steps (`ToolAnswer.claim`): the first answer
 * shows them, and only now that it has arrived here are they taken, with `/take`. What this
 * resolves with is the answer to that: the messages that were taken.
 */
export async function askSession<T>(s: SessionFile, path: '/ping' | '/call' | '/stop' | '/take', body?: unknown, timeoutMs = CALL_TIMEOUT_MS + 10_000, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`http://127.0.0.1:${s.port}${path}`, {
    method: body === undefined && path === '/ping' ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${s.secret}`, ...(body !== undefined && { 'content-type': 'application/json' }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
    signal: signal === undefined ? AbortSignal.timeout(timeoutMs) : AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
  });
  if (!res.ok) throw new Error(`the session answered ${res.status}`);
  const answer = (await res.json()) as T;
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

function send(res: ServerResponse, status: number, body?: unknown): void {
  const text = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), connection: 'close', 'cache-control': 'no-store' });
  res.end(text);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.byteLength;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * Start a session: connect the adapter's tools to an in-process MCP client, listen on a
 * free loopback port, and write the session file. Throws when a session with this id is
 * already running for this hub.
 */
export async function startSession(options: SessionOptions = {}): Promise<Session> {
  const id = options.id ?? DEFAULT_SESSION_ID;
  if (!SESSION_ID_PATTERN.test(id)) throw new Error('a session id is 1 to 32 letters, digits, "-" or "_"');
  const home = options.home ?? reinsHome();
  const hubUrl = options.url ?? `ws://127.0.0.1:${DEFAULT_PORT}`;
  const hubPortNumber = hubPort(hubUrl);
  if (hubPortNumber === undefined) throw new Error('the hub URL is not a ws:// URL');
  const name = options.name ?? DEFAULT_SESSION_NAME;
  const idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
  const file = sessionFilePath(home, hubPortNumber, id);
  const settings: SessionSettings = {
    name,
    kid: options.kid ?? 'default',
    scopes: [...(options.scopes ?? DEFAULT_SCOPES)],
    ...(options.dataDir !== undefined && { dataDir: resolve(options.dataDir) }),
    ...(options.tokenFile !== undefined && { tokenFile: resolve(options.tokenFile) }),
  };

  ensureOwnerDir(home);
  if ((await liveSession(home, hubPortNumber, id)) !== undefined) throw new Error(`a session "${id}" is already running for ${hubUrl}`);

  // The hub connection the tools open, kept so that ending the session closes it: the hub
  // then ends the grant and tells the page (SPEC 8).
  let current: ReinsClient | undefined;
  const doConnect = options.connect ?? sdkConnect;
  const server = createReinsMcpServer({
    ...options,
    url: hubUrl,
    name,
    // A program reads the session's answers too: `chat-serve` takes the messages as data.
    chatMeta: true,
    connect: async (co) => {
      const c = await doConnect(co);
      current = c;
      return c;
    },
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'reins-session', version: '0.2.0' });
  await Promise.all([server.connect(a), client.connect(b)]);

  const secret = randomToken(32);
  let port = 0;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let closing: Promise<void> | undefined;
  let ended!: () => void;
  const closed = new Promise<void>((r) => (ended = r));

  const touch = (): void => {
    if (idle !== undefined) clearTimeout(idle);
    idle = setTimeout(() => void close(), idleMs);
    idle.unref();
  };

  /** Chat messages a wait showed and did not take, by the claim its answer carried. */
  const claims = new Map<string, { surface: string; ids: number[]; at: number }>();

  /**
   * `signal`: aborted when whoever asked has gone, so that the tool call ends and takes nothing meant for them.
   * `meta`: the request's `_meta`, for the two steps of a chat wait (CHAT_HOLD_KEY, CHAT_TAKE_KEY).
   */
  const callTool = async (tool: unknown, args: unknown, signal?: AbortSignal, meta?: Record<string, unknown>): Promise<ToolAnswer> => {
    if (typeof tool !== 'string' || !(TOOL_NAMES as readonly string[]).includes(tool)) return { ok: false, text: `error E_BAD_ARGS: unknown tool; the tools are ${TOOL_NAMES.join(', ')}` };
    if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) return { ok: false, text: 'error E_BAD_ARGS: the arguments must be a JSON object' };
    // The MCP layer refuses arguments that do not fit the tool's schema itself, in its own words.
    const refused = (msg: string): ToolAnswer => ({ ok: false, text: `error E_BAD_ARGS: ${msg.replace(/^MCP error -?\d+:\s*/, '').replace(/\s+/g, ' ').slice(0, 400)}` });
    try {
      const r = (await client.callTool({ name: tool, arguments: (args ?? {}) as Record<string, unknown>, ...(meta !== undefined && { _meta: meta }) }, undefined, { timeout: CALL_TIMEOUT_MS, ...(signal !== undefined && { signal }) })) as {
        isError?: boolean;
        content?: Array<{ type: string; text?: string }>;
        _meta?: Record<string, unknown>;
      };
      const text = (r.content ?? []).map((c) => (c.type === 'text' && typeof c.text === 'string' ? c.text : '')).join('\n');
      if (r.isError === true && /^MCP error -?\d+:/.test(text)) return refused(text);
      const chat = r._meta?.[CHAT_META_KEY] as ChatToolMeta | undefined;
      return { ok: r.isError !== true, text, ...(chat !== undefined && { chat }) };
    } catch (e) {
      return refused(e instanceof Error ? e.message : 'invalid call');
    }
  };

  const http = createServer((req, res) => {
    void (async () => {
      // Loopback, this port by name, no browser: a page sends Origin with every request it can make here.
      const host = req.headers.host;
      if (host !== `127.0.0.1:${port}` || req.headers.origin !== undefined) return send(res, 403);
      const auth = req.headers.authorization ?? '';
      if (!auth.startsWith('Bearer ') || !timingSafeEqual(auth.slice(7), secret)) return send(res, 401);
      touch();
      if (req.method === 'GET' && req.url === '/ping') return send(res, 200, { ok: true, pid: process.pid, hub: hubUrl, name, settings });
      if (req.method !== 'POST') return send(res, 405);
      if (req.url === '/stop') {
        send(res, 200, { ok: true });
        void close();
        return;
      }
      if (req.url !== '/call' && req.url !== '/take') return send(res, 404);
      let body: unknown;
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        return send(res, 400);
      }
      // A caller that hangs up before the answer (a timeout, a killed process) gets none: the
      // call is cancelled, so that a chat `wait` does not take a message nobody will read.
      const gone = new AbortController();
      res.on('close', () => {
        if (!res.writableFinished) gone.abort();
      });
      if (req.url === '/take') {
        // The caller has the answer that showed these messages: now they are taken, as far as they still wait.
        const claim = (typeof body === 'object' && body !== null ? (body as { claim?: unknown }).claim : undefined) as unknown;
        const held = typeof claim === 'string' ? claims.get(claim) : undefined;
        if (held === undefined || typeof claim !== 'string') return send(res, 409);
        claims.delete(claim);
        const taken = await callTool('reins_chat', { surface: held.surface, op: 'wait', timeoutMs: 0 }, gone.signal, { [CHAT_TAKE_KEY]: held.ids });
        if (!gone.signal.aborted) send(res, 200, taken);
        return;
      }
      const { tool, args } = (typeof body === 'object' && body !== null ? body : {}) as { tool?: unknown; args?: unknown };
      // A chat wait shows what is waiting and takes nothing: whoever asked may be gone by the
      // time the answer is written, and a message taken for nobody would be lost. The caller
      // takes the messages with the claim, once it has the answer.
      const waits = tool === 'reins_chat' && typeof args === 'object' && args !== null && (args as { op?: unknown }).op === 'wait';
      const answer = await callTool(tool, args, gone.signal, waits ? { [CHAT_HOLD_KEY]: true } : undefined);
      if (gone.signal.aborted) return;
      if (waits && answer.ok && answer.chat !== undefined && Array.isArray(answer.chat.messages) && answer.chat.messages.length > 0) {
        const now = Date.now();
        for (const [k, c] of claims) if (now - c.at > CLAIM_MS || claims.size >= MAX_CLAIMS) claims.delete(k);
        const claim = randomToken(12);
        claims.set(claim, { surface: answer.chat.surface, ids: answer.chat.messages.map((m) => m.id), at: now });
        return send(res, 200, { ...answer, claim });
      }
      send(res, 200, answer);
    })().catch(() => {
      if (!res.headersSent) send(res, 500);
    });
  });

  const close = (): Promise<void> => {
    closing ??= (async () => {
      if (idle !== undefined) clearTimeout(idle);
      try {
        if (readSessionFile(home, hubPortNumber, id)?.secret === secret) unlinkSync(file);
      } catch {
        // gone already
      }
      try {
        current?.close();
      } catch {
        // already closed
      }
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
      await new Promise<void>((r) => {
        http.close(() => r());
        http.closeAllConnections();
      });
      ended();
    })();
    return closing;
  };

  await new Promise<void>((resolveListen, rejectListen) => {
    http.once('error', rejectListen);
    http.listen(0, '127.0.0.1', () => {
      http.off('error', rejectListen);
      resolveListen();
    });
  });
  port = (http.address() as AddressInfo).port;

  try {
    // A file left by a session that is gone: the check above found nothing answering.
    if (existsSync(file)) unlinkSync(file);
    const record: SessionFile = { v: 1, port, pid: process.pid, secret, hub: hubUrl, name, started: new Date().toISOString() };
    writeOwnerOnlyNew(file, `${JSON.stringify(record)}\n`);
  } catch (e) {
    await close();
    throw e;
  }
  touch();
  return { port, file, closed, close };
}
