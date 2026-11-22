// Stand-ins for the parts of Electron that @reins/electron touches, so the Electron
// requirements run without Electron: a MessageChannelMain whose far end behaves as the
// page's MessagePort, ipcMain and ipcRenderer joined in memory, contextBridge, a window
// that delivers postMessage to its own listeners, and a DevTools endpoint that records
// what it is asked.
import type { CdpTransport } from '@reins/electron/adopt';

type Listener = (...args: any[]) => void;

class Emitter {
  #on = new Map<string, Set<Listener>>();
  on(event: string, fn: Listener): this {
    let set = this.#on.get(event);
    if (!set) this.#on.set(event, (set = new Set()));
    set.add(fn);
    return this;
  }
  once(event: string, fn: Listener): this {
    const wrap: Listener = (...a) => {
      this.removeListener(event, wrap);
      fn(...a);
    };
    return this.on(event, wrap);
  }
  removeListener(event: string, fn: Listener): this {
    this.#on.get(event)?.delete(fn);
    return this;
  }
  emit(event: string, ...args: unknown[]): void {
    for (const fn of [...(this.#on.get(event) ?? [])]) fn(...args);
  }
  listenerCount(event: string): number {
    return this.#on.get(event)?.size ?? 0;
  }
}

/** The page's end of a channel, as the renderer sees it: a DOM-style MessagePort. */
export class FakePagePort {
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  closed = false;
  #started = false;
  #held: unknown[] = [];
  constructor(readonly main: FakeMainPort) {}
  /** From the main process. Like a real port, it holds what arrives until it is started. */
  receive(data: unknown): void {
    if (this.closed) return;
    if (this.#started) this.onmessage?.({ data });
    else this.#held.push(data);
  }
  postMessage(data: unknown): void {
    if (!this.closed) queueMicrotask(() => this.main.emit('message', { data }));
  }
  start(): void {
    this.#started = true;
    for (const data of this.#held.splice(0)) this.onmessage?.({ data });
  }
  /** The document went away: Electron tells the main-process end with `close`. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    queueMicrotask(() => this.main.emit('close'));
  }
}

/** `MessagePortMain`: an emitter of `message` and `close`. */
export class FakeMainPort extends Emitter {
  /** The page end of this port's channel (set on `port1`). */
  page: FakePagePort | undefined;
  /** What this port turns into when it is sent to a renderer (set on `port2`). */
  becomes: FakePagePort | undefined;
  closed = false;
  postMessage(data: unknown): void {
    const page = this.page;
    if (!this.closed && page) queueMicrotask(() => page.receive(data));
  }
  start(): void {}
  close(): void {
    this.closed = true;
  }
}

/** `MessageChannelMain`: `port2` is what the main process sends away, and what becomes the page's port. */
export class FakeChannelMain {
  static made = 0;
  port1 = new FakeMainPort();
  port2 = new FakeMainPort();
  constructor() {
    FakeChannelMain.made++;
    this.port1.page = new FakePagePort(this.port1);
    this.port2.becomes = this.port1.page;
  }
}

let frameNodes = 0;

export class FakeFrame {
  /** What the main process posted to this frame's preload: `[channel, message, ports]`. */
  posted: [string, any, unknown[]][] = [];
  renderer: FakeRenderer | undefined;
  /** Where the frame is in its page's frame tree: a different number for every frame. */
  readonly frameTreeNodeId = ++frameNodes;
  constructor(
    public url: string,
    public origin: string | undefined,
    public parent: FakeFrame | null = null,
  ) {}
  postMessage(channel: string, message: unknown, transfer: unknown[] = []): void {
    this.posted.push([channel, message, transfer]);
    // A transferred MessagePortMain arrives in the renderer as the page end of its channel.
    const ports = transfer.map((p) => (p as FakeMainPort).becomes);
    queueMicrotask(() => this.renderer?.ipc.emit(channel, { ports }, message));
  }
}

export class FakeContents extends Emitter {
  destroyed = false;
  /** The window these contents are shown in: set by the window made around them, or by a test that puts a view into one. null: in no window. */
  owner: FakeBrowserWindow | null = null;
  constructor(
    readonly mainFrame: FakeFrame,
    readonly type = 'window',
  ) {
    super();
  }
  getType(): string {
    return this.type;
  }
  getOwnerBrowserWindow(): FakeBrowserWindow | null {
    return this.owner;
  }
  isDestroyed(): boolean {
    return this.destroyed;
  }
  destroy(): void {
    this.destroyed = true;
    this.emit('destroyed');
  }
}

/** A `BrowserWindow`, as far as `reinsMain` asks it: whose contents these are, and whether it is shown. */
export class FakeBrowserWindow extends Emitter {
  constructor(
    readonly webContents: FakeContents,
    public visible = true,
  ) {
    super();
    webContents.owner = this;
  }
  isVisible(): boolean {
    return this.visible;
  }
  show(): void {
    if (this.visible) return;
    this.visible = true;
    this.emit('show');
  }
}

export class FakeIpcMain extends Emitter {}

/** The window of one frame, as far as the preload and the page use it. */
export class FakeWindow {
  top: FakeWindow = this;
  location: { origin: string; href: string };
  #listeners = new Set<(ev: any) => void>();
  /** Everything posted to this window: `[message, targetOrigin]`. */
  posted: [unknown, string][] = [];
  [name: string]: unknown;
  constructor(href: string, origin: string) {
    this.location = { origin, href };
  }
  addEventListener = (type: string, fn: (ev: any) => void): void => {
    if (type === 'message') this.#listeners.add(fn);
  };
  removeEventListener = (type: string, fn: (ev: any) => void): void => {
    if (type === 'message') this.#listeners.delete(fn);
  };
  /** As the window's own code posts: `source` is this window. */
  postMessage = (data: unknown, targetOrigin: string, transfer: unknown[] = []): void => {
    this.posted.push([data, targetOrigin]);
    this.deliver(data, transfer, this);
  };
  /** A message from somewhere else: another window, or a frame inside this one. */
  deliver(data: unknown, ports: unknown[], source: unknown): void {
    queueMicrotask(() => {
      for (const fn of [...this.#listeners]) fn({ data, ports, source });
    });
  }
}

/** One frame's renderer: its window, and the preload's `ipcRenderer` and `contextBridge`. */
export class FakeRenderer {
  readonly ipc = new Emitter();
  readonly window: FakeWindow;
  readonly electron;
  constructor(
    readonly contents: FakeContents,
    readonly frame: FakeFrame,
    ipcMain: FakeIpcMain,
  ) {
    frame.renderer = this;
    this.window = new FakeWindow(frame.url, frame.origin ?? 'null');
    const win = this.window;
    this.electron = {
      ipcRenderer: {
        send: (channel: string, ...args: unknown[]) => queueMicrotask(() => ipcMain.emit(channel, { sender: contents, senderFrame: frame }, ...args)),
        on: (channel: string, fn: Listener) => this.ipc.on(channel, fn),
      },
      contextBridge: {
        exposeInMainWorld: (name: string, api: unknown) => {
          win[name] = api;
        },
      },
    };
  }
}

// ───────────────────────────── a DevTools endpoint ─────────────────────────────

export interface FakeTarget {
  targetId: string;
  type: string;
  url: string;
  title: string;
}

/**
 * The browser end of a debugging connection: answers the commands `adopt` sends and keeps
 * them. `run` is called for every `Runtime.evaluate`, so a test can play the page.
 */
export class FakeBrowser {
  readonly calls: { method: string; params: any; sessionId?: string }[] = [];
  readonly transport: CdpTransport;
  run: (expression: string, contextId: number | undefined, sessionId: string | undefined) => void = () => {};
  #session = 0;
  #context = 100;
  readonly sessions = new Map<string, FakeTarget>();
  /** The name the injector gave its world, as it asked for the binding there. */
  worldName: string | undefined;
  #scripts = 0;

  constructor(readonly targets: FakeTarget[]) {
    const t: CdpTransport = {
      onmessage: null,
      onclose: null,
      send: (text) => queueMicrotask(() => this.#command(JSON.parse(text))),
      close: () => queueMicrotask(() => t.onclose?.()),
    };
    this.transport = t;
  }

  event(method: string, params: object, sessionId?: string): void {
    this.transport.onmessage?.(JSON.stringify({ method, params, ...(sessionId !== undefined && { sessionId }) }));
  }

  /** A page target appears and is attached, as auto-attach does. */
  attach(target: FakeTarget): string {
    const sessionId = `S${++this.#session}`;
    this.sessions.set(sessionId, target);
    this.event('Target.attachedToTarget', { sessionId, targetInfo: target, waitingForDebugger: false });
    return sessionId;
  }

  /** A document's driver world is created: the id of its execution context. Another `name` is some other world of the page. */
  world(sessionId: string, origin: string, name: string = this.worldName ?? 'reins'): number {
    const id = ++this.#context;
    this.event('Runtime.executionContextCreated', { context: { id, origin, name, auxData: { isDefault: false } } }, sessionId);
    return id;
  }

  /** The page's script calls the function that was added to its world. */
  bindingCalled(sessionId: string, contextId: number, name: string, message: object): void {
    this.event('Runtime.bindingCalled', { name, payload: JSON.stringify(message), executionContextId: contextId }, sessionId);
  }

  #command(m: { id: number; method: string; params: any; sessionId?: string }): void {
    this.calls.push({ method: m.method, params: m.params, ...(m.sessionId !== undefined && { sessionId: m.sessionId }) });
    let result: object = {};
    switch (m.method) {
      case 'Target.setAutoAttach':
        for (const t of this.targets) if (![...this.sessions.values()].includes(t)) this.attach(t);
        break;
      case 'Target.getTargets':
        result = { targetInfos: this.targets };
        break;
      case 'Runtime.addBinding':
        this.worldName = m.params.executionContextName;
        break;
      case 'Page.addScriptToEvaluateOnNewDocument':
        result = { identifier: `script-${++this.#scripts}` };
        break;
      case 'Page.getFrameTree':
        result = { frameTree: { frame: { id: 'F1' } } };
        break;
      case 'Page.createIsolatedWorld':
        result = { executionContextId: ++this.#context };
        break;
      case 'Runtime.evaluate':
        this.run(String(m.params.expression), m.params.contextId, m.sessionId);
        break;
    }
    this.transport.onmessage?.(JSON.stringify({ id: m.id, result, ...(m.sessionId !== undefined && { sessionId: m.sessionId }) }));
  }
}
