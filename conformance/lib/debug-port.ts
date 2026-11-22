// A stand-in for the debugging port of an Electron app (`--remote-debugging-port`): the HTTP
// endpoint that names the browser, and the browser's WebSocket, which answers the few
// commands `reins-electron` sends and keeps what it was asked. Real sockets on loopback.
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createNetServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

export interface FakeDebugPortOptions {
  port?: number;
  /** The browser's id in its WebSocket URL. Default: a new one. */
  id?: string;
  product?: string;
  userAgent?: string;
  /** Does `Browser.close` end this browser? Default true. False: it answers and stays. */
  obedient?: boolean;
}

let made = 0;

export class FakeDebugPort {
  /** Every command received on the browser's socket, by method. */
  readonly commands: string[] = [];
  running = true;
  readonly #http: Server;
  readonly #wss: WebSocketServer;
  readonly #sockets = new Set<Socket>();

  private constructor(
    readonly port: number,
    readonly id: string,
    readonly product: string,
    readonly userAgent: string,
    obedient: boolean,
    http: Server,
  ) {
    this.#http = http;
    http.on('connection', (s) => {
      this.#sockets.add(s);
      s.once('close', () => this.#sockets.delete(s));
    });
    http.on('request', (req, res) => {
      if (req.url === '/json/version') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ Browser: product, 'User-Agent': userAgent, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/${id}` }));
      } else {
        res.statusCode = 404;
        res.end();
      }
    });
    this.#wss = new WebSocketServer({ server: http, path: `/devtools/browser/${id}` });
    this.#wss.on('connection', (ws: WebSocket) => {
      ws.on('message', (data) => {
        let m: { id: number; method: string };
        try {
          m = JSON.parse(String(data));
        } catch {
          return;
        }
        this.commands.push(m.method);
        const result = m.method === 'Target.getTargets' ? { targetInfos: [] } : m.method === 'Browser.getVersion' ? { product } : {};
        ws.send(JSON.stringify({ id: m.id, result }));
        if (m.method === 'Browser.close' && obedient) void this.stop();
      });
    });
  }

  static start(options: FakeDebugPortOptions = {}): Promise<FakeDebugPort> {
    return new Promise((resolve, reject) => {
      const http = createServer();
      http.once('error', reject);
      http.listen(options.port ?? 0, '127.0.0.1', () => {
        const { port } = http.address() as AddressInfo;
        resolve(new FakeDebugPort(port, options.id ?? `browser-${++made}-${Date.now().toString(36)}`, options.product ?? 'Chrome/1.0', options.userAgent ?? 'Fake/1.0 Notes/0.1', options.obedient !== false, http));
      });
    });
  }

  /** The browser goes away: its port answers nothing more. */
  stop(): Promise<void> {
    if (!this.running) return Promise.resolve();
    this.running = false;
    for (const ws of this.#wss.clients) ws.terminate();
    for (const s of this.#sockets) s.destroy();
    return new Promise((done) => this.#wss.close(() => this.#http.close(() => done())));
  }
}

/** What `child_process.spawn` returns, as far as `reins-electron` uses it with a debugging port. */
export class FakeChild extends EventEmitter {
  readonly pid = 4242;
  readonly stdio = [null, null, null] as const;
  killed = 0;
  exited = false;
  kill(): boolean {
    this.killed++;
    return false;
  }
  /** The process ends by itself. */
  exit(code = 0): void {
    if (this.exited) return;
    this.exited = true;
    this.emit('exit', code);
  }
}
