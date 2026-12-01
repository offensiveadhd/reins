/** The hub process: loopback HTTP server plus WebSocket upgrade (SPEC 3). Node only. */
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import { DEFAULT_LIMITS, DEFAULT_PORT, PASS_SUBPROTOCOL_PREFIX, SEAL_MAC_BYTES, SEAL_MAC_TEXT_LENGTH, WS_SUBPROTOCOL, carriedOrigin, originAllowed, wsLink } from '@reins/core';
import type { WebSocketLike } from '@reins/core';
import { Broker } from './broker.js';
import type { BrokerConfig } from './broker.js';
import { fileAudit } from './file-audit.js';
import { PassBook } from './pass.js';

export interface HubOptions extends BrokerConfig {
  /** `127.0.0.1` (default), `::1` or `localhost`. Anything else is refused. */
  host?: string;
  /** Default 7346. 0 picks a free port. */
  port?: number;
  /** Append the audit log to this file, unless `audit` is given. */
  auditFile?: string;
  /**
   * Default true. With false the socket takes agents only: every surface of this hub is
   * linked in-process (`hub.broker.accept(link, { origin })`, as an Electron app does for
   * its windows), and a `hello` with role `surface` on the socket is refused with `E_ORIGIN`.
   */
  surfaceSockets?: boolean;
  /**
   * The key that signs passes (SPEC 3, "A page with a pass"), at least 32 characters. With
   * it, a page of the web that presents a pass made under this key (`reins-tab paste`) is
   * admitted whatever `surfaces.origins` lists. Without it no pass is taken.
   */
  pasteKey?: string;
}

export interface Hub {
  broker: Broker;
  port: number;
  url: string;
  close(): Promise<void>;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** Is `addr` a loopback socket address (IPv4 127/8, `::1`, or IPv4-mapped 127/8). */
export function isLoopbackAddress(addr: string | undefined): boolean {
  if (typeof addr !== 'string') return false;
  const a = addr.toLowerCase();
  if (a === '::1' || a === '0:0:0:0:0:0:0:1') return true;
  const v4 = a.startsWith('::ffff:') ? a.slice(7) : a;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4);
}

function reject(socket: Duplex, status: number, text: string): void {
  socket.once('finish', () => socket.destroy());
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function header(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return typeof v === 'string' ? v : undefined;
}

export async function startHub(opts: HubOptions): Promise<Hub> {
  const host = opts.host ?? '127.0.0.1';
  if (!LOOPBACK_HOSTS.has(host)) throw new Error(`refusing to listen on ${host}: the hub binds loopback only (127.0.0.1, ::1, localhost)`);
  const bindHost = host === '[::1]' ? '::1' : host;
  const port = opts.port ?? DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error('port must be an integer from 0 to 65535');

  const { host: _host, port: _port, auditFile, surfaceSockets, pasteKey, ...config } = opts;
  const agentsOnly = surfaceSockets === false;
  // A hub whose socket takes no surface takes no pass either. A malformed key is an error, never "none".
  const passes = pasteKey !== undefined ? new PassBook(pasteKey, config.now) : undefined;
  const audit = config.audit ?? (auditFile !== undefined ? fileAudit(auditFile, config.auditKey !== undefined ? { key: config.auditKey } : {}) : undefined);
  const broker = new Broker(audit ? { ...config, audit } : config);
  const limits = { ...DEFAULT_LIMITS, ...(opts.limits ?? {}) };

  // With no surface on the socket, a surface origin is no reason to let an upgrade through.
  const surfaceOrigins = agentsOnly ? [] : [...opts.surfaces.origins];
  const agentOrigins = opts.agents.flatMap((a) => (Array.isArray(a.origins) ? a.origins : []));
  // Browser extensions that may carry a tab here (SPEC 3, "Carried socket"). The broker has checked the list.
  const carriers = agentsOnly ? [] : [...(opts.surfaces.carriers ?? [])];

  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    // Sealed frames carry a MAC on top of the frame limits: 43 characters and a `.` on text, 32 bytes on binary.
    maxPayload: Math.max(limits.maxText + SEAL_MAC_TEXT_LENGTH + 1, limits.maxBinary + SEAL_MAC_BYTES),
    handleProtocols: (protocols) => (protocols.has(WS_SUBPROTOCOL) ? WS_SUBPROTOCOL : false),
  });

  const server = createServer((_req, res) => {
    res.writeHead(426, { 'Content-Length': '0', Connection: 'close' });
    res.end();
  });

  let allowedHosts = new Set<string>();

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => {});
    const remote = (socket as Duplex & { remoteAddress?: string }).remoteAddress;
    if (!isLoopbackAddress(remote)) return reject(socket, 403, 'Forbidden');
    const hostHeader = header(req, 'host')?.toLowerCase();
    if (hostHeader === undefined || !allowedHosts.has(hostHeader)) return reject(socket, 403, 'Forbidden');
    const protocols = (header(req, 'sec-websocket-protocol') ?? '').split(',').map((p) => p.trim());
    if (!protocols.includes(WS_SUBPROTOCOL)) return reject(socket, 400, 'Bad Request');
    const origin = header(req, 'origin');
    // A carried socket: a listed extension opened it for a tab and states the tab's origin in
    // the request target. Who the extension is, the browser says in `Origin`; no page and no
    // other extension can send that header. What it states is taken only from a listed one.
    const carried = carriedOrigin(req.url);
    if (carried !== undefined) {
      if (carried === null || origin === undefined || !carriers.includes(origin)) return reject(socket, 403, 'Forbidden');
      wss.handleUpgrade(req, socket, head, (ws) => {
        wsLink(ws as unknown as WebSocketLike).then(
          (link) => broker.accept(link, { origin: carried, remote, role: 'surface', carrier: origin }),
          () => {},
        );
      });
      return;
    }
    // A page with a pass: it offers the pass as a second subprotocol. A pass that is good,
    // from the origin the browser states, admits the page whatever the allowlist names; one
    // that is not good changes nothing, and the page is held to the allowlist like any other.
    const offered = protocols.find((p) => p.startsWith(PASS_SUBPROTOCOL_PREFIX));
    if (offered !== undefined && passes !== undefined && !agentsOnly && origin !== undefined && passes.take(offered.slice(PASS_SUBPROTOCOL_PREFIX.length), origin).ok) {
      wss.handleUpgrade(req, socket, head, (ws) => {
        wsLink(ws as unknown as WebSocketLike).then(
          (link) => broker.accept(link, { origin, remote, role: 'surface', pass: true }),
          () => {},
        );
      });
      return;
    }
    // An origin no role could ever accept is refused before the upgrade.
    if (origin !== undefined && !originAllowed(origin, surfaceOrigins) && !originAllowed(origin, agentOrigins)) return reject(socket, 403, 'Forbidden');
    wss.handleUpgrade(req, socket, head, (ws) => {
      wsLink(ws as unknown as WebSocketLike).then(
        (link) => broker.accept(link, { ...(origin !== undefined && { origin }), remote, ...(agentsOnly && { role: 'agent' as const }) }),
        () => {},
      );
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, bindHost, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  const actual = (server.address() as AddressInfo).port;
  allowedHosts = new Set([`127.0.0.1:${actual}`, `localhost:${actual}`, `[::1]:${actual}`]);
  if (actual === 80) for (const h of ['127.0.0.1', 'localhost', '[::1]']) allowedHosts.add(h);
  const urlHost = bindHost === '::1' ? '[::1]' : bindHost;

  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      broker.close();
      // Let the bye frames and close handshakes go out, then force what is left.
      for (let i = 0; i < 30 && wss.clients.size > 0; i++) await new Promise((r) => setTimeout(r, 10));
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
      await new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      });
      // Let the last records (disconnects) reach the sink, but do not hang on a failing one.
      await Promise.race([broker.flushAudit(), new Promise((r) => setTimeout(r, 2_000).unref())]);
    })();
    return closing;
  };

  return { broker, port: actual, url: `ws://${urlHost}:${actual}/`, close };
}
