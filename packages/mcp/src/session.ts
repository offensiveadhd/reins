/**
 * A shell session (Node only): the adapter's eight tools for an agent that has a shell and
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
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { connect as sdkConnect } from '@reins/agent';
import type { ReinsClient } from '@reins/agent';
import { DEFAULT_PORT, SESSION_ID_PATTERN, hubPort, parseSessionFile, randomToken, sessionFileName, timingSafeEqual } from '@reins/core';
import type { SessionFile } from '@reins/core';
import { ensureOwnerDir, pidAlive, reinsHome, writeOwnerOnlyNew } from '@reins/hub';
import { createReinsMcpServer } from './index.js';
import type { ReinsMcpOptions } from './index.js';

/** The tools a session serves: the stdio adapter's, by the same names. */
export const TOOL_NAMES = ['reins_surfaces', 'reins_attach', 'reins_observe', 'reins_act', 'reins_ui', 'reins_cursor', 'reins_show', 'reins_batch'] as const;
export const DEFAULT_SESSION_ID = 'default';
export const DEFAULT_SESSION_NAME = 'shell-agent';
/** A session nobody has called for this long ends, and its grant with it. */
export const DEFAULT_IDLE_MS = 30 * 60_000;
/** Longer than a consent prompt may stay up (60 s), with room for the page to answer. */
export const CALL_TIMEOUT_MS = 180_000;
const MAX_BODY_BYTES = 1024 * 1024;

export interface SessionOptions extends ReinsMcpOptions {
  /** Tells two sessions on one hub apart. Default `default`. */
  id?: string;
  /** The user's Reins folder. Default `REINS_HOME`, else `~/.reins`. */
  home?: string;
  /** End after this long without a call. Default 30 minutes. */
  idleMs?: number;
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

/** Ask a session something. Rejects when it does not answer; resolves with its JSON otherwise. */
export async function askSession<T>(s: SessionFile, path: '/ping' | '/call' | '/stop', body?: unknown, timeoutMs = CALL_TIMEOUT_MS + 10_000): Promise<T> {
  const res = await fetch(`http://127.0.0.1:${s.port}${path}`, {
    method: body === undefined && path === '/ping' ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${s.secret}`, ...(body !== undefined && { 'content-type': 'application/json' }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`the session answered ${res.status}`);
  return (await res.json()) as T;
}

/** The session for this hub and id when it is running and answers, else undefined. */
export async function liveSession(home: string, port: number, id: string): Promise<SessionFile | undefined> {
  const s = readSessionFile(home, port, id);
  if (s === undefined || !pidAlive(s.pid)) return undefined;
  try {
    const pong = await askSession<{ ok?: boolean; pid?: number }>(s, '/ping', undefined, 3_000);
    return pong.ok === true && pong.pid === s.pid ? s : undefined;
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
    connect: async (co) => {
      const c = await doConnect(co);
      current = c;
      return c;
    },
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'reins-session', version: '0.1.0' });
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

  const callTool = async (tool: unknown, args: unknown): Promise<ToolAnswer> => {
    if (typeof tool !== 'string' || !(TOOL_NAMES as readonly string[]).includes(tool)) return { ok: false, text: `error E_BAD_ARGS: unknown tool; the tools are ${TOOL_NAMES.join(', ')}` };
    if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) return { ok: false, text: 'error E_BAD_ARGS: the arguments must be a JSON object' };
    // The MCP layer refuses arguments that do not fit the tool's schema itself, in its own words.
    const refused = (msg: string): ToolAnswer => ({ ok: false, text: `error E_BAD_ARGS: ${msg.replace(/^MCP error -?\d+:\s*/, '').replace(/\s+/g, ' ').slice(0, 400)}` });
    try {
      const r = (await client.callTool({ name: tool, arguments: (args ?? {}) as Record<string, unknown> }, undefined, { timeout: CALL_TIMEOUT_MS })) as { isError?: boolean; content?: Array<{ type: string; text?: string }> };
      const text = (r.content ?? []).map((c) => (c.type === 'text' && typeof c.text === 'string' ? c.text : '')).join('\n');
      if (r.isError === true && /^MCP error -?\d+:/.test(text)) return refused(text);
      return { ok: r.isError !== true, text };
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
      if (req.method === 'GET' && req.url === '/ping') return send(res, 200, { ok: true, pid: process.pid, hub: hubUrl, name });
      if (req.method !== 'POST') return send(res, 405);
      if (req.url === '/stop') {
        send(res, 200, { ok: true });
        void close();
        return;
      }
      if (req.url !== '/call') return send(res, 404);
      let body: unknown;
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        return send(res, 400);
      }
      const { tool, args } = (typeof body === 'object' && body !== null ? body : {}) as { tool?: unknown; args?: unknown };
      send(res, 200, await callTool(tool, args));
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
