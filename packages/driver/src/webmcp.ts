/**
 * WebMCP tools as Reins actions, and WebMCP for a browser that has none (SPEC 15,
 * `@reins/driver`: "WebMCP tools").
 *
 * WebMCP is a draft of the W3C Web Machine Learning Community Group: a page registers tools,
 * each a name, a description, a JSON Schema and a function. What a tool says about itself
 * there is a hint. An agent may ask the person before it calls a tool marked
 * `effectHint: "consequential"`; nothing in that API makes it ask. The hints were renamed on
 * 23 December 2026, and both generations of names are read here.
 *
 * The draft changed its shape in December 2026, and both shapes are served here:
 *
 * - The early shape, which Chrome documents: `document.modelContext` with `registerTool`,
 *   `getTools` and `executeTool`.
 * - The current shape, the draft of 23 December 2026: `window.toolManager.registerTool`,
 *   `new ToolSource(window).tools` and `Tool.execute()`.
 *
 * Here the same tools become actions of a Reins surface, and the hint becomes a risk tier
 * that the surface's policy decides on: a tool that changes things asks the person on the
 * page before it runs, a kiosk refuses it, and every call passes the grant, the scopes, the
 * rate limits, Pause and Stop, and the hub's audit log like any other action.
 *
 *   const driver = createDriver({ app, policy: 'guarded' });
 *   await adoptWebMcp(driver);     // every tool on the page is now an action
 *   await driver.connect();
 *
 * Three limits, each said where it applies:
 *
 * - A tool that is registered or withdrawn while the driver is connected comes and goes as an
 *   action (SPEC 7, "Actions that come and go"). With a hub that takes no such change the
 *   actions are fixed: a later tool is reported (`status().late`) and is no action, and a
 *   withdrawn one makes its action fail with `E_NO_TARGET`. With any hub, a tool that comes
 *   back under the same name is an action again only if nothing about it changed.
 * - Reins checks arguments against its own small schema language (`checkSchema`). A JSON
 *   Schema is translated; what cannot be said in it leaves the tool out, with the reason.
 * - A call that reaches a tool another way (the browser's own agent, an extension) does not
 *   pass through Reins, and is held by nothing here.
 *
 * Nothing in this file is imported by the driver: a page that adopts no tools carries none of it.
 */
import { MAX_ACTIONS, MAX_MANIFEST_BYTES, NAME_PATTERN, ReinsError, canonicalJson, checkSchema, schemaSignature, utf8Length } from '@reins/core';
import type { ActionDef, Manifest, Risk, Schema } from '@reins/core';
import type { Driver } from './driver.js';

// ───────────────────────────── the WebMCP interface ─────────────────────────────

/** What running a tool does: nothing but read, a change that is easily undone, or a significant, real-world or irreversible one. */
export type ToolEffect = 'unknown' | 'none' | 'modifies' | 'consequential';
/** Does the author vouch for the data in the tool's output. */
export type ToolOutputTrust = 'unknown' | 'trusted' | 'untrusted';
/** Who the tool is for: a person's agent, or developer tooling. */
export type ToolAudience = 'unknown' | 'user' | 'developer';

/**
 * What a tool says about itself. Every member is a hint. The first three are those of the
 * draft of 23 December 2026, where one that is left out is "unknown". The other four are those
 * of earlier drafts, which Chrome documents, where one that is left out is false.
 */
export interface ToolAnnotations {
  effectHint?: ToolEffect;
  outputTrustHint?: ToolOutputTrust;
  audienceHint?: ToolAudience;
  /** The tool only reads. Now `effectHint: "none"`. */
  readOnlyHint?: boolean;
  /** What the tool returns holds text its author does not vouch for. Now `outputTrustHint: "untrusted"`. */
  untrustedContentHint?: boolean;
  /** Running the tool has a significant, real-world or irreversible effect. Now `effectHint: "consequential"`. */
  consequentialHint?: boolean;
  /** The tool is for developer tooling, not for a person's agent. Now `audienceHint: "developer"`. */
  debugging?: boolean;
}

/** A tool as a page registers it: the `ModelContextTool` dictionary of the draft. */
export interface ModelContextTool {
  name: string;
  title?: string;
  description: string;
  inputSchema?: object;
  outputSchema?: object;
  execute: (input: any, options: { signal: AbortSignal }) => unknown;
  annotations?: ToolAnnotations;
}

export interface RegisterToolOptions {
  /** Origins the tool is exposed to, besides its own. */
  exposedTo?: string[];
  /** Aborting it withdraws the tool. */
  signal?: AbortSignal;
}

/** What describes a tool to an agent, in the current shape: the `NaturalLanguageProperties` dictionary. */
export interface NaturalLanguageProperties {
  title?: string;
  description: string;
  inputSchema: object;
  outputSchema: object;
  annotations?: ToolAnnotations;
}

/** A tool as a page registers it in the current shape: the `ToolManagerTool` dictionary. */
export interface ToolManagerTool {
  name: string;
  /** Without it the tool is for other documents only, and no agent is shown it. */
  naturalLanguageProperties?: NaturalLanguageProperties;
  execute: ModelContextTool['execute'];
}

/** `window.toolManager`: registration in the current shape. */
export interface ToolManagerLike {
  registerTool(tool: ToolManagerTool, options?: RegisterToolOptions): Promise<void>;
  waitForToolsUntil(promise: Promise<unknown>): void;
  addEventListener(type: string, listener: (e: Event) => void): void;
  removeEventListener(type: string, listener: (e: Event) => void): void;
}

/** A `ToolSource`: discovery in the current shape. `tools` is empty at first and is replaced before each `change`. */
export interface ToolSourceLike {
  readonly source: unknown;
  readonly tools: readonly WebMcpTool[];
  addEventListener(type: string, listener: (e: Event) => void): void;
  removeEventListener(type: string, listener: (e: Event) => void): void;
}

type ToolSourceClass = new (source: unknown, options?: { fromOrigins?: string[]; signal?: AbortSignal }) => ToolSourceLike;

/** The part of a window the current shape lives on. */
interface ToolWindow {
  toolManager?: ToolManagerLike;
  ToolSource?: ToolSourceClass;
  ToolExecutionError?: unknown;
}

/** A registered tool as a page finds it: the `Tool` interface of the draft. */
export interface WebMcpTool {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: object | null;
  readonly outputSchema: object | null;
  readonly annotations: ToolAnnotations | null;
  readonly origin: string;
  readonly source: unknown;
  /** Runs the tool, in the current shape: resolves with the result as a value. */
  execute?(input?: object, options?: { signal?: AbortSignal }): Promise<unknown>;
}

/** The part of `ModelContext` this file reads tools through: the browser's own, the one installed here, or one that reads the current shape. */
export interface ModelContextLike {
  registerTool(tool: ModelContextTool, options?: RegisterToolOptions): Promise<void>;
  getTools(options?: { fromOrigins?: string[] }): Promise<WebMcpTool[]>;
  executeTool(tool: WebMcpTool, input?: object, options?: { signal?: AbortSignal }): Promise<string | null>;
  waitForToolsUntil?(promise: Promise<unknown>): void;
  addEventListener(type: string, listener: (e: Event) => void): void;
  removeEventListener(type: string, listener: (e: Event) => void): void;
}

// ───────────────────────────── WebMCP, where there is none ─────────────────────────────

/** A tool name of the draft: 1 to 128 of ASCII letters, digits, `_`, `-` and `.`. */
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
/** How long `waitForToolsUntil` holds the tools back for a promise that does not settle. */
const READY_MS = 10_000;

interface Registered {
  /** Stands for this registration: a tool registered again under the same name has another. */
  id: object;
  name: string;
  title: string;
  description: string;
  /** False for a tool registered without `naturalLanguageProperties`: it takes and returns clones, not JSON. */
  described: boolean;
  /** The schema as JSON, or '' for none. */
  input: string;
  output: string;
  annotations: ToolAnnotations | null;
  execute: ModelContextTool['execute'];
}

function domError(name: string, message: string): Error {
  if (typeof DOMException === 'function') return new DOMException(message, name);
  const e = new Error(message);
  e.name = name;
  return e;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return (typeof v === 'object' && v !== null) || typeof v === 'function';
}

function plain(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** JSON for a schema, as the draft serializes one: a value that has no JSON is a TypeError. */
function schemaJson(v: unknown, what: string): string {
  if (v === undefined) return '';
  if (!isObject(v)) throw new TypeError(`registerTool: ${what} must be an object`);
  const s = JSON.stringify(v);
  if (s === undefined) throw new TypeError(`registerTool: ${what} has no JSON form`);
  return s;
}

/**
 * The annotations of a tool as they are kept and reported: each generation of names the page
 * used, with the members it left out at their default. Annotations that use neither are
 * reported in the earlier names. A value outside the enums is kept as text, for the reader to
 * judge, where a browser would refuse the tool.
 */
function keptAnnotations(a: ToolAnnotations | null): ToolAnnotations {
  const from: ToolAnnotations = a ?? {};
  const { effectHint, outputTrustHint, audienceHint, readOnlyHint, untrustedContentHint, consequentialHint, debugging } = from;
  const said = (...members: unknown[]): boolean => members.some((m) => m !== undefined);
  const text = <T extends string>(v: T | undefined): T => (v === undefined ? 'unknown' : String(v)) as T;
  const current = said(effectHint, outputTrustHint, audienceHint);
  const earlier = !current || said(readOnlyHint, untrustedContentHint, consequentialHint, debugging);
  return {
    ...(current ? { effectHint: text(effectHint), outputTrustHint: text(outputTrustHint), audienceHint: text(audienceHint) } : {}),
    ...(earlier ? { readOnlyHint: readOnlyHint === true, untrustedContentHint: untrustedContentHint === true, consequentialHint: consequentialHint === true, debugging: debugging === true } : {}),
  };
}

/** Is the origin of this URL one a secure page may name: https, or this machine. */
function trustworthyOrigin(text: unknown): boolean {
  if (typeof text !== 'string') return false;
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return false;
  }
  if (u.protocol === 'https:' || u.protocol === 'wss:') return true;
  if (u.protocol !== 'http:' && u.protocol !== 'ws:') return false;
  const h = u.hostname;
  return h === 'localhost' || h.endsWith('.localhost') || h === '127.0.0.1' || h === '[::1]';
}

function toolEvent(type: string, toolName?: string): Event {
  const e = new Event(type);
  if (toolName !== undefined) Object.defineProperty(e, 'toolName', { value: toolName, enumerable: true });
  return e;
}

/**
 * Run `fn` after the caller's own code has finished. The draft queues a task; a timer would
 * do that, and a tab in the background runs a timer once a second at best, so an agent
 * driving such a tab would wait a second for every call. A microtask is not held back.
 */
function later(fn: () => void): void {
  void Promise.resolve().then(fn);
}

/** For the code in this file only: when the tools of a context installed here are ready. */
const READY = new WeakMap<object, () => Promise<void>>();
/** What was put on a window here, to tell it from a browser's own. */
const OURS = new WeakSet<object>();

function originList(v: unknown, method: string, member: string): void {
  if (v === undefined) return;
  if (!Array.isArray(v)) throw new TypeError(`${method}: ${member} must be an array of origins`);
  for (const o of v) if (!trustworthyOrigin(o)) throw domError('SecurityError', `${member} names an origin that is not secure`);
}

/** Fire an event at `target`, its `on...` attribute first. */
function emit(target: EventTarget, type: string, toolName?: string): void {
  const e = toolEvent(type, toolName);
  try {
    const on = (target as unknown as Record<string, unknown>)[`on${type}`];
    if (typeof on === 'function') on.call(target, e);
  } catch (err) {
    console.error(err);
  }
  target.dispatchEvent(e);
}

const MAKE = Symbol('ToolExecutionError');
type ToolExecutionErrorClass = new (key: symbol, message: string, cause: unknown) => Error;
let errorClass: ToolExecutionErrorClass | undefined;

/** `ToolExecutionError` of the current shape: a `DOMException` with a `cause`, which a page cannot construct. */
function toolExecutionError(): ToolExecutionErrorClass {
  return (errorClass ??= class ToolExecutionError extends DOMException {
    readonly cause: unknown;
    constructor(key: symbol, message: string, cause: unknown) {
      if (key !== MAKE) throw new TypeError('Illegal constructor');
      super(message, 'ToolExecutionError');
      this.cause = cause;
    }
  });
}

/** The error for a tool that rejected with `reason`: its message, and a clone of it where it has one. */
function rejection(reason: unknown): Error {
  let message = '';
  try {
    const m: unknown = isObject(reason) ? reason.message : undefined;
    message = String(m === undefined ? reason : m);
  } catch {
    // a message that cannot be read is left out
  }
  let cause: unknown;
  try {
    cause = structuredClone(reason);
  } catch {
    // no clone, no cause
  }
  return new (toolExecutionError())(MAKE, message, cause);
}

/**
 * The shape a tool is registered in: flat on `modelContext`, with its properties in
 * `naturalLanguageProperties` on `toolManager`, or there without them.
 */
type Shape = 'flat' | 'nested' | 'bare';
/** How a call passes its input and result: JSON text out, a JSON value out, or clones both ways. */
type Passing = 'text' | 'value' | 'clone';

/** The tools of one document. Both shapes installed here stand on the same one. */
class Registry {
  readonly #tools = new Map<object, Registered>();
  /** The `Tool` objects handed out, each to the registration it stands for. */
  readonly #ids = new WeakMap<object, object>();
  #pending = 0;
  #waiters: (() => void)[] = [];
  readonly #origin: string;
  readonly window: Window;
  /** Told when a tool was added or withdrawn: the `ToolSource` objects of the page. */
  readonly sources = new Set<() => void>();
  context!: EventTarget;
  manager!: EventTarget;

  constructor(win: Window) {
    this.window = win;
    let origin = 'null';
    try {
      origin = String(win.location?.origin ?? 'null');
    } catch {
      // a document without a location
    }
    this.#origin = origin;
  }

  #named(name: string): boolean {
    for (const t of this.#tools.values()) if (t.name === name) return true;
    return false;
  }

  #tellSources(): void {
    for (const s of [...this.sources]) s();
  }

  add(tool: ModelContextTool, options: RegisterToolOptions, shape: Shape): Promise<void> {
    let reg: Registered;
    const o: RegisterToolOptions = isObject(options) ? options : {};
    const signal = o.signal;
    try {
      const { name, description, execute } = tool;
      if (typeof name !== 'string') throw new TypeError('registerTool: name is required');
      if (typeof description !== 'string') throw new TypeError('registerTool: description is required');
      if (typeof execute !== 'function') throw new TypeError('registerTool: execute must be a function');
      if (this.#named(name)) throw domError('InvalidStateError', `a tool named ${JSON.stringify(name)} is registered already`);
      if (!TOOL_NAME.test(name)) throw domError('InvalidStateError', 'a tool name is 1 to 128 of ASCII letters, digits, "_", "-" and "."');
      if (description === '' && shape !== 'bare') throw domError('InvalidStateError', 'a tool needs a description');
      const input = schemaJson(tool.inputSchema, 'inputSchema');
      const output = schemaJson(tool.outputSchema, 'outputSchema');
      if (shape === 'nested') {
        // The current shape requires both, and each has to be an object as JSON too.
        for (const [json, what] of [[input, 'inputSchema'], [output, 'outputSchema']] as const) {
          if (json === '') throw new TypeError(`registerTool: ${what} is required`);
          if (!isObject(JSON.parse(json))) throw new TypeError(`registerTool: ${what} must be an object`);
        }
      }
      // Serializing a schema can run the page's code (`toJSON`), which may have registered the name meanwhile.
      if (this.#named(name)) throw domError('InvalidStateError', `a tool named ${JSON.stringify(name)} is registered already`);
      if (signal?.aborted) throw signal.reason;
      originList(o.exposedTo, 'registerTool', 'exposedTo');
      const a = tool.annotations;
      reg = {
        id: {},
        name,
        title: typeof tool.title === 'string' ? tool.title : '',
        description,
        described: shape !== 'bare',
        input,
        output,
        annotations: a === undefined ? null : keptAnnotations(a),
        execute,
      };
    } catch (e) {
      return Promise.reject(e);
    }
    this.#tools.set(reg.id, reg);
    return new Promise<void>((resolve, reject) => {
      signal?.addEventListener(
        'abort',
        () => {
          // Withdrawn: a call that has started goes on, as in the draft.
          this.#tools.delete(reg.id);
          reject(signal.reason);
          emit(this.context, 'toolchange');
          later(() => this.#tellSources());
        },
        { once: true },
      );
      later(() => {
        // Before the page learns that the tool is registered, every source lists it.
        this.#tellSources();
        resolve();
        if (this.#tools.has(reg.id)) emit(this.context, 'toolchange');
      });
    });
  }

  wait(promise: Promise<unknown>): void {
    this.#pending += 1;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      clearTimeout(timer);
      this.#pending -= 1;
      if (this.#pending === 0) for (const w of this.#waiters.splice(0)) w();
    };
    const timer = setTimeout(release, READY_MS);
    Promise.resolve(promise).then(release, release);
  }

  ready(): Promise<void> {
    if (this.#pending === 0) return Promise.resolve();
    return new Promise((resolve) => this.#waiters.push(resolve));
  }

  /** The registrations now, by name. */
  registered(): Registered[] {
    return [...this.#tools.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  /** A `Tool` for a registration. Only one that a `ToolSource` lists has `execute()`. */
  tool(t: Registered, executable: boolean): WebMcpTool {
    const tool: WebMcpTool = Object.freeze({
      name: t.name,
      title: t.title,
      description: t.description,
      inputSchema: t.input === '' ? null : (JSON.parse(t.input) as object),
      outputSchema: t.output === '' ? null : (JSON.parse(t.output) as object),
      annotations: t.annotations === null ? null : Object.freeze({ ...t.annotations }),
      origin: this.#origin,
      source: this.window,
      ...(executable ? { execute: (input?: object, options?: { signal?: AbortSignal }) => this.run(tool, input, options, t.described ? 'value' : 'clone') } : {}),
    });
    this.#ids.set(tool, t.id);
    return tool;
  }

  run(tool: WebMcpTool, input: object | undefined, options: { signal?: AbortSignal } | undefined, passing: Passing): Promise<unknown> {
    const method = passing === 'text' ? 'executeTool' : 'execute';
    const id = isObject(tool) ? this.#ids.get(tool) : undefined;
    if (id === undefined) return Promise.reject(new TypeError('executeTool: not a tool that getTools() returned'));
    if (input !== undefined && !isObject(input)) return Promise.reject(new TypeError(`${method}: the input must be an object`));
    let args: unknown;
    try {
      args = passing === 'clone' ? structuredClone(input ?? {}) : JSON.stringify(input ?? {});
      if (args === undefined) throw new TypeError(`${method}: the input has no JSON form`);
      if (passing === 'value' && !isObject(JSON.parse(args as string))) throw new TypeError('execute: the input must be an object as JSON');
    } catch (e) {
      return Promise.reject(e);
    }
    const signal = isObject(options) ? (options as { signal?: AbortSignal }).signal : undefined;
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise<unknown>((resolve, reject) => {
      let over = false;
      let controller: AbortController | undefined;
      const onAbort = (): void => {
        if (over) return;
        over = true;
        reject(signal!.reason);
        if (controller) {
          controller.abort(signal!.reason);
          this.#activity('toolcancel', tool.name);
        }
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const end = (): void => {
        over = true;
        signal?.removeEventListener('abort', onAbort);
      };
      later(() => {
        if (over) return;
        const reg = this.#tools.get(id);
        if (!reg) {
          end();
          reject(domError('NotFoundError', 'the tool is no longer registered'));
          return;
        }
        const inputObject: unknown = passing === 'clone' ? args : JSON.parse(args as string);
        if (passing === 'text' && !plain(inputObject)) {
          end();
          reject(domError('DataError', 'the input is not an object'));
          return;
        }
        controller = new AbortController();
        let running: Promise<unknown>;
        try {
          running = Promise.resolve(reg.execute(inputObject, { signal: controller.signal }));
        } catch (e) {
          running = Promise.reject(e);
        }
        running.then(
          (v) => {
            if (over) return;
            end();
            try {
              if (passing === 'clone') return resolve(structuredClone(v));
              const s = v === undefined ? 'null' : JSON.stringify(v);
              if (s !== undefined) return resolve(passing === 'text' ? s : JSON.parse(s));
            } catch {
              // no JSON form, or no clone
            }
            reject(domError('OperationError', passing === 'clone' ? 'the result of the tool cannot be cloned' : 'the result of the tool has no JSON form'));
          },
          (r) => {
            if (over) return;
            end();
            console.warn(`[webmcp] the tool ${reg.name} failed:`, r);
            // In the early shape the caller learns that it failed, never why. In the current
            // one the draft hands the reason over, as the tool gave it.
            reject(passing === 'text' ? domError('OperationError', 'the tool failed') : rejection(r));
          },
        );
        this.#activity('toolactivated', reg.name);
      });
    });
  }

  #activity(type: 'toolactivated' | 'toolcancel', toolName: string): void {
    emit(this.context, type, toolName);
    emit(this.manager, type, toolName);
  }
}

/**
 * `document.modelContext` for one document, after the draft as it stood in early December
 * 2026: `registerTool`, `getTools`, `executeTool`, `waitForToolsUntil` and the events
 * `toolchange`, `toolactivated` and `toolcancel`.
 *
 * It serves the document it is installed in. Frames are not gathered: `exposedTo` and
 * `fromOrigins` are checked as the draft checks them and change nothing. A tool that
 * returns nothing resolves as `"null"`.
 */
class PageModelContext extends EventTarget implements ModelContextLike {
  readonly #registry: Registry;
  ontoolchange: ((e: Event) => void) | null = null;
  ontoolactivated: ((e: Event) => void) | null = null;
  ontoolcancel: ((e: Event) => void) | null = null;

  constructor(registry: Registry) {
    super();
    this.#registry = registry;
    registry.context = this;
    READY.set(this, () => registry.ready());
  }

  registerTool(tool: ModelContextTool, options: RegisterToolOptions = {}): Promise<void> {
    if (!isObject(tool)) return Promise.reject(new TypeError('registerTool: a tool is required'));
    return this.#registry.add(tool, options, 'flat');
  }

  waitForToolsUntil(promise: Promise<unknown>): void {
    this.#registry.wait(promise);
  }

  getTools(options: { fromOrigins?: string[] } = {}): Promise<WebMcpTool[]> {
    try {
      originList(isObject(options) ? (options as { fromOrigins?: unknown }).fromOrigins : undefined, 'getTools', 'fromOrigins');
    } catch (e) {
      return Promise.reject(e);
    }
    return new Promise((resolve) => {
      later(() => resolve(this.#registry.registered().map((t) => this.#registry.tool(t, false))));
    });
  }

  executeTool(tool: WebMcpTool, input?: object, options: { signal?: AbortSignal } = {}): Promise<string | null> {
    return this.#registry.run(tool, input, options, 'text') as Promise<string>;
  }
}

/** `window.toolManager` for one document, after the draft of 23 December 2026. */
class PageToolManager extends EventTarget implements ToolManagerLike {
  readonly #registry: Registry;
  ontoolactivated: ((e: Event) => void) | null = null;
  ontoolcancel: ((e: Event) => void) | null = null;

  constructor(registry: Registry) {
    super();
    this.#registry = registry;
    registry.manager = this;
  }

  registerTool(tool: ToolManagerTool, options: RegisterToolOptions = {}): Promise<void> {
    if (!isObject(tool)) return Promise.reject(new TypeError('registerTool: a tool is required'));
    const { name, execute, naturalLanguageProperties: nlp } = tool;
    if (nlp === undefined) return this.#registry.add({ name, execute, description: '' }, options, 'bare');
    if (!isObject(nlp)) return Promise.reject(new TypeError('registerTool: naturalLanguageProperties must be an object'));
    const { title, description, inputSchema, outputSchema, annotations } = nlp;
    return this.#registry.add({ name, execute, title, description, inputSchema, outputSchema, annotations }, options, 'nested');
  }

  waitForToolsUntil(promise: Promise<unknown>): void {
    this.#registry.wait(promise);
  }
}

/**
 * `ToolSource` for one document, after the draft of 23 December 2026. It lists the tools of
 * the window it was installed in, and nothing for any other window.
 */
function toolSourceClass(registry: Registry): ToolSourceClass {
  const none: readonly WebMcpTool[] = Object.freeze([]);
  return class ToolSource extends EventTarget implements ToolSourceLike {
    readonly #source: unknown;
    #listed: Registered[] = [];
    #tools = none;
    onchange: ((e: Event) => void) | null = null;

    constructor(source: unknown, options: { fromOrigins?: string[]; signal?: AbortSignal } = {}) {
      super();
      if (!isObject(source)) throw new TypeError('ToolSource: a window is required');
      const o: { fromOrigins?: string[]; signal?: AbortSignal } = isObject(options) ? options : {};
      originList(o.fromOrigins, 'ToolSource', 'fromOrigins');
      this.#source = source;
      const signal = o.signal;
      if (signal?.aborted || (source as unknown) !== registry.window) return;
      const update = (): void => {
        if (!registry.sources.has(update)) return;
        const now = registry.registered();
        if (now.length === this.#listed.length && now.every((t, i) => t === this.#listed[i])) return;
        this.#listed = now;
        this.#tools = Object.freeze(now.map((t) => registry.tool(t, true)));
        emit(this, 'change');
      };
      registry.sources.add(update);
      signal?.addEventListener(
        'abort',
        () => {
          registry.sources.delete(update);
          if (this.#tools.length === 0) return;
          this.#tools = none;
          later(() => emit(this, 'change'));
        },
        { once: true },
      );
      later(update);
    }

    get source(): unknown {
      return this.#source;
    }

    get tools(): readonly WebMcpTool[] {
      return this.#tools;
    }
  };
}

// ───────────────────────────── the current shape, read as the early one ─────────────────────────────

/** How long to wait for a new `ToolSource` to list something. It says nothing when there is nothing. */
const SOURCE_MS = 1000;

/**
 * The current shape of a browser or a polyfill, through the methods of the early one. The
 * page never sees this object: `toolManager` and `ToolSource` stay as they are.
 */
class CurrentContext implements ModelContextLike {
  readonly #window: Window;
  readonly #manager: ToolManagerLike;
  readonly #Source: ToolSourceClass;
  #watched: ToolSourceLike | undefined;
  #first: Promise<void> | undefined;

  constructor(win: Window, manager: ToolManagerLike, Source: ToolSourceClass) {
    this.#window = win;
    this.#manager = manager;
    this.#Source = Source;
  }

  /** The one source this context follows. */
  #source(): ToolSourceLike {
    return (this.#watched ??= new this.#Source(this.#window));
  }

  #listed(source: ToolSourceLike): Promise<void> {
    if (source.tools.length > 0) return Promise.resolve();
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        source.removeEventListener('change', done);
        resolve();
      };
      const timer = setTimeout(done, SOURCE_MS);
      source.addEventListener('change', done);
    });
  }

  registerTool(tool: ModelContextTool, options: RegisterToolOptions = {}): Promise<void> {
    if (!isObject(tool)) return Promise.reject(new TypeError('registerTool: a tool is required'));
    const { name, execute, title, description, inputSchema, outputSchema, annotations } = tool;
    // The current shape requires both schemas. These two say what leaving them out said.
    const nlp: NaturalLanguageProperties = { description, inputSchema: inputSchema ?? { type: 'object', properties: {} }, outputSchema: outputSchema ?? {} };
    if (title !== undefined) nlp.title = title;
    if (annotations !== undefined) nlp.annotations = annotations;
    return this.#manager.registerTool({ name, execute, naturalLanguageProperties: nlp }, options);
  }

  async getTools(options: { fromOrigins?: string[] } = {}): Promise<WebMcpTool[]> {
    if (options.fromOrigins !== undefined && options.fromOrigins.length > 0) {
      const stop = new AbortController();
      const source = new this.#Source(this.#window, { fromOrigins: options.fromOrigins, signal: stop.signal });
      await this.#listed(source);
      const tools = [...source.tools];
      stop.abort();
      return tools;
    }
    const source = this.#source();
    await (this.#first ??= this.#listed(source));
    return [...source.tools];
  }

  async executeTool(tool: WebMcpTool, input: object = {}, options: { signal?: AbortSignal } = {}): Promise<string | null> {
    if (typeof tool.execute !== 'function') throw new TypeError('executeTool: not a tool of a ToolSource');
    const v = await tool.execute(input, options);
    return v === undefined ? 'null' : JSON.stringify(v);
  }

  waitForToolsUntil(promise: Promise<unknown>): void {
    this.#manager.waitForToolsUntil(promise);
  }

  addEventListener(type: string, listener: (e: Event) => void): void {
    if (type === 'toolchange') this.#source().addEventListener('change', listener);
    else this.#manager.addEventListener(type, listener);
  }

  removeEventListener(type: string, listener: (e: Event) => void): void {
    if (type === 'toolchange') this.#watched?.removeEventListener('change', listener);
    else this.#manager.removeEventListener(type, listener);
  }
}

/** One per `toolManager`, so that it follows one source. */
const CURRENT = new WeakMap<object, CurrentContext>();

/** The `toolManager` of this window, unless it was installed here. */
function ownManager(win: Window): ToolManagerLike | undefined {
  const m = (win as unknown as ToolWindow).toolManager;
  return isObject(m) && !OURS.has(m) && typeof m.registerTool === 'function' ? (m as unknown as ToolManagerLike) : undefined;
}

/** The current shape of the browser or of the page's polyfill, or undefined where it is not whole. */
function currentContext(doc: Document): ModelContextLike | undefined {
  const win = doc.defaultView;
  const manager = win ? ownManager(win) : undefined;
  const Source = (win as unknown as ToolWindow | null)?.ToolSource;
  if (!win || !manager || typeof Source !== 'function') return undefined;
  let c = CURRENT.get(manager);
  if (!c) CURRENT.set(manager, (c = new CurrentContext(win, manager, Source)));
  return c;
}

function define(target: object, name: string, value: unknown, enumerable: boolean): void {
  try {
    Object.defineProperty(target, name, { value, configurable: true, enumerable, writable: false });
  } catch {
    // an object that takes no new property: the page has document.modelContext
  }
}

/**
 * WebMCP for this document: the browser's own where it has one, in either shape, else one
 * installed here, in plain script. Call it before the page registers its tools.
 *
 * Where there is none, both shapes are installed on the same tools: `document.modelContext`,
 * and `toolManager`, `ToolSource` and `ToolExecutionError` on the window. A name the page
 * uses for something else is left alone, and the current shape is then not installed. `navigator.modelContext`, the name earlier drafts
 * used, is the same object as `document.modelContext`.
 *
 * Where the browser has one shape, the other is not added: a page that looks for it would
 * register its tools where the browser's own agent does not see them. In a browser that has
 * the current shape alone, what is returned registers and reads through that.
 */
export function installModelContext(doc: Document = globalThis.document): ModelContextLike {
  const win = doc?.defaultView;
  if (!win) throw new Error('installModelContext needs a browser document');
  const d = doc as unknown as { modelContext?: ModelContextLike };
  if (isObject(d.modelContext)) return d.modelContext;
  const current = currentContext(doc);
  if (current) return current;
  // A `toolManager` without `ToolSource`: its tools cannot be found, and `adoptWebMcp` says so.
  const manager = ownManager(win);
  if (manager) return manager as unknown as ModelContextLike;

  const registry = new Registry(win);
  const ctx = new PageModelContext(registry);
  const toolManager = new PageToolManager(registry);
  Object.defineProperty(doc, 'modelContext', { value: ctx, configurable: true, enumerable: true, writable: false });
  const nav = win.navigator as unknown as { modelContext?: unknown } | undefined;
  if (nav && !isObject(nav.modelContext)) define(nav, 'modelContext', ctx, true);
  const w = win as unknown as Record<string, unknown>;
  const free = (name: string): boolean => w[name] === undefined || (isObject(w[name]) && OURS.has(w[name]));
  // One without the other is of no use, so both names have to be free.
  if (free('toolManager') && free('ToolSource')) {
    const Source = toolSourceClass(registry);
    const Failure = toolExecutionError();
    for (const o of [toolManager, Source, Failure]) OURS.add(o);
    define(win, 'toolManager', toolManager, true);
    define(win, 'ToolSource', Source, false);
    if (free('ToolExecutionError')) define(win, 'ToolExecutionError', Failure, false);
  }
  return ctx;
}

/** Was this context installed by `installModelContext`, and not the browser's own. */
export function isInstalledModelContext(ctx: unknown): boolean {
  return isObject(ctx) && READY.has(ctx);
}

// ───────────────────────────── JSON Schema to the schema of an action ─────────────────────────────

/** Characters of a tool's description that reach the manifest. Chrome's guidance recommends this budget; here it is kept. */
export const TOOL_DESCRIPTION_CHARS = 500;
/** Characters of a parameter's description that reach the manifest. */
export const PARAM_DESCRIPTION_CHARS = 150;
const RETURNS_CHARS = 200;
const MAX_SCHEMA_DEPTH = 16;
const PROP_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype']);

/** Keywords that say nothing about which values are accepted. Left out, silently. */
const ANNOTATIONS = new Set(['title', 'default', 'examples', '$schema', '$id', '$comment', '$anchor', '$defs', 'definitions', 'deprecated', 'readOnly', 'writeOnly', 'contentEncoding', 'contentMediaType', 'contentSchema']);
/** Constraints the schema of an action cannot say. Left out, and noted: the tool has to check them itself, as under WebMCP. */
const UNCHECKED = new Set(['format', 'multipleOf', 'exclusiveMinimum', 'exclusiveMaximum', 'uniqueItems', 'minProperties', 'maxProperties', 'dependentRequired', 'propertyNames']);
const HANDLED: Record<string, readonly string[]> = {
  string: ['type', 'description', 'enum', 'const', 'oneOf', 'anyOf', 'minLength', 'maxLength', 'pattern'],
  number: ['type', 'description', 'minimum', 'maximum'],
  integer: ['type', 'description', 'minimum', 'maximum'],
  boolean: ['type', 'description'],
  array: ['type', 'description', 'items', 'minItems', 'maxItems'],
  object: ['type', 'description', 'properties', 'required', 'additionalProperties'],
};

class Refused extends Error {}
function refuse(path: string, why: string): never {
  throw new Refused(`${path}: ${why}`);
}

function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  let cut = s.slice(0, max - 3);
  // Never half of a surrogate pair.
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return `${cut}...`;
}

function child(path: string, key: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
}

/** The strings a list of `{const}` or `{enum}` members allows, or undefined when it is anything else. */
function constList(members: unknown): string[] | undefined {
  if (!Array.isArray(members) || members.length === 0) return undefined;
  const out: string[] = [];
  for (const m of members) {
    if (!plain(m)) return undefined;
    for (const k of Object.keys(m)) if (k !== 'const' && k !== 'enum' && k !== 'type' && k !== 'description' && !ANNOTATIONS.has(k)) return undefined;
    if (m.type !== undefined && m.type !== 'string') return undefined;
    if (typeof m.const === 'string') out.push(m.const);
    else if (Array.isArray(m.enum) && m.enum.length > 0 && m.enum.every((x) => typeof x === 'string')) out.push(...(m.enum as string[]));
    else return undefined;
  }
  return out;
}

function typeOf(s: Record<string, unknown>, path: string, notes: string[]): string {
  let type = s.type;
  if (Array.isArray(type)) {
    const rest = type.filter((t) => t !== 'null');
    if (rest.length !== 1) refuse(path, 'more than one type');
    if (rest.length !== type.length) notes.push(`${path}: null is not accepted`);
    type = rest[0];
  }
  if (type === undefined) {
    if (plain(s.properties)) type = 'object';
    else if (s.items !== undefined) type = 'array';
    else if (typeof s.const === 'string' || (Array.isArray(s.enum) && s.enum.every((x) => typeof x === 'string')) || constList(s.oneOf) || constList(s.anyOf)) type = 'string';
    else refuse(path, 'no type');
  }
  if (typeof type !== 'string' || !Object.prototype.hasOwnProperty.call(HANDLED, type)) refuse(path, `type ${JSON.stringify(type)} is not supported`);
  return type;
}

function lite(s: unknown, path: string, notes: string[], depth: number): Schema {
  if (depth > MAX_SCHEMA_DEPTH) refuse(path, 'nested too deeply');
  if (!plain(s)) refuse(path, 'not a schema object');
  const type = typeOf(s, path, notes);
  const handled = HANDLED[type]!;
  for (const k of Object.keys(s)) {
    if (handled.includes(k) || ANNOTATIONS.has(k)) continue;
    if (UNCHECKED.has(k) || ((k === 'enum' || k === 'const') && type !== 'string')) notes.push(`${path}: ${k} is not checked`);
    else refuse(path, `keyword ${JSON.stringify(k)} is not supported`);
  }
  const out: Record<string, unknown> = { type };
  if (typeof s.description === 'string' && s.description.trim() !== '') out.description = clip(s.description, PARAM_DESCRIPTION_CHARS);
  switch (type) {
    case 'string': {
      let allowed: string[] | undefined;
      if (s.enum !== undefined) {
        if (!Array.isArray(s.enum) || !s.enum.every((x) => typeof x === 'string')) refuse(path, 'enum holds a value that is not a string');
        allowed = s.enum as string[];
      }
      if (s.const !== undefined) {
        if (typeof s.const !== 'string') refuse(path, 'const is not a string');
        const c = s.const;
        allowed = allowed ? allowed.filter((x) => x === c) : [c];
      }
      for (const k of ['oneOf', 'anyOf'] as const) {
        if (s[k] === undefined) continue;
        const list = constList(s[k]);
        if (!list) refuse(path, `${k} is supported only as a list of string constants`);
        allowed = allowed ? allowed.filter((x) => list.includes(x)) : list;
      }
      if (allowed) {
        const unique = [...new Set(allowed)];
        if (unique.length === 0) refuse(path, 'no value is allowed');
        out.enum = unique;
      }
      if (s.minLength !== undefined) out.minLength = s.minLength;
      if (s.maxLength !== undefined) out.maxLength = s.maxLength;
      if (s.pattern !== undefined) {
        let ok = typeof s.pattern === 'string';
        if (ok) {
          try {
            new RegExp(s.pattern as string, 'u');
          } catch {
            ok = false;
          }
        }
        if (ok) out.pattern = s.pattern;
        else notes.push(`${path}: pattern is not checked`);
      }
      break;
    }
    case 'number':
    case 'integer':
      if (s.minimum !== undefined) out.minimum = s.minimum;
      if (s.maximum !== undefined) out.maximum = s.maximum;
      break;
    case 'boolean':
      break;
    case 'array':
      if (!plain(s.items)) refuse(path, 'an array needs a schema for its items');
      out.items = lite(s.items, `${path}[]`, notes, depth + 1);
      if (s.minItems !== undefined) out.minItems = s.minItems;
      if (s.maxItems !== undefined) out.maxItems = s.maxItems;
      break;
    case 'object': {
      const props = s.properties === undefined ? {} : s.properties;
      if (!plain(props)) refuse(path, 'properties is not an object');
      const outProps: Record<string, unknown> = {};
      for (const k of Object.keys(props)) {
        if (FORBIDDEN.has(k) || !PROP_NAME.test(k)) refuse(path, `the property name ${JSON.stringify(k)} cannot be used`);
        Object.defineProperty(outProps, k, { value: lite(props[k], child(path, k), notes, depth + 1), enumerable: true, writable: true, configurable: true });
      }
      out.properties = outProps;
      if (s.required !== undefined) {
        if (!Array.isArray(s.required) || !s.required.every((x) => typeof x === 'string')) refuse(path, 'required is not a list of names');
        const req = [...new Set(s.required as string[])];
        for (const r of req) if (!Object.prototype.hasOwnProperty.call(outProps, r)) refuse(path, `requires ${JSON.stringify(r)}, which it does not declare`);
        if (req.length > 0) out.required = req;
      }
      if (s.additionalProperties !== undefined && s.additionalProperties !== false) notes.push(`${path}: properties the schema does not declare are refused`);
      break;
    }
  }
  return out as unknown as Schema;
}

/**
 * A JSON Schema as the schema of an action (SPEC 7, "schema-lite"), which is what Reins
 * checks arguments against before a handler runs. `notes` lists what the result does not
 * say that the input did (one line each, `path: what`); `error` says why there is no result.
 *
 * Reins refuses a property the schema does not declare, so a tool that takes free-form
 * objects is narrowed to what it declares. Constraints with no counterpart (`format`,
 * `multipleOf`, ...) are left to the tool, which has to check its input itself anyway:
 * WebMCP validates none of it.
 */
export function toSchemaLite(schema: unknown): { schema: Schema; notes: string[] } | { error: string } {
  const notes: string[] = [];
  try {
    const out = lite(schema, '$', notes, 0);
    if (out.type !== 'object') return { error: '$: the input of a tool must be an object' };
    const err = checkSchema(out);
    if (err) return { error: err };
    return { schema: out, notes };
  } catch (e) {
    if (e instanceof Refused) return { error: e.message };
    throw e;
  }
}

// ───────────────────────────── tools as actions ─────────────────────────────

const RISKS: readonly Risk[] = ['safe', 'sensitive', 'dangerous'];
const MAX_NAME_LEN = 64;
/** Names listed in the state, at most. */
const MAX_LISTED = 32;
/** Room left in the manifest for what the app declares besides. */
const MANIFEST_MARGIN = 2048;

export interface AdoptOptions {
  /** The context to read the tools from. Default: the current shape where the browser has it, else `installModelContext()`. */
  context?: ModelContextLike;
  /**
   * The risk tier of a tool that does not say what it does: `effectHint` is "unknown" or left
   * out, and it carries neither `readOnlyHint` nor `consequentialHint`.
   * Default `sensitive`: a tool that does not say it only reads is taken to change things.
   */
  unhinted?: Risk;
  /**
   * The risk tier of a tool, by its WebMCP name or from a function, whatever its hints say.
   * A function that returns undefined leaves the tool to its hints.
   */
  risk?: Record<string, Risk> | ((tool: WebMcpTool) => Risk | undefined);
  /** Leave out the tools for which this returns false. */
  filter?: (tool: WebMcpTool) => boolean;
  /** Adopt tools marked `audienceHint: "developer"` or `debugging` too. Default false. */
  debugging?: boolean;
  /** A prefix for the action names: `'webmcp'` makes `get_weather` the action `webmcp.get_weather`. Default none. */
  prefix?: string;
  /** Wait for this promise before the tools are read, for a page that registers them late. */
  ready?: Promise<unknown>;
  /** How long to wait for `ready`, and for `waitForToolsUntil`, at most. Default 10 000 ms. */
  readyMs?: number;
  /**
   * The name of the state field that says which adopted actions cannot run now and which
   * tools came too late. Default `webmcp`; false declares none.
   */
  state?: string | false;
}

export interface AdoptedTool {
  /** The name the page registered. */
  tool: string;
  /** The action it became. */
  action: string;
  risk: Risk;
  /** What the action's schema does not say that the tool's JSON Schema did, and hints that disagree or have no known value. */
  notes: string[];
}

export interface SkippedTool {
  tool: string;
  reason: string;
}

export interface WebMcpStatus {
  /** Actions whose tool is registered, as it was adopted. */
  ready: string[];
  /** Actions whose tool the page has withdrawn, or registered again as something else. A call fails with `E_NO_TARGET`. */
  withdrawn: string[];
  /** Tools that are registered and are no actions, because the hub takes none after `connect()` or refused this one. */
  late: string[];
}

export interface WebMcpBridge {
  /** Every tool that became an action, also one that is withdrawn now. Later tools are added at the end. */
  readonly adopted: readonly AdoptedTool[];
  /** The tools of the page that are left out, as of the last reading. */
  readonly skipped: readonly SkippedTool[];
  status(): WebMcpStatus;
  /** Stop following the page's tools. Every adopted action then fails with `E_NO_TARGET`, and calls in flight are aborted. */
  close(): void;
}

/**
 * A WebMCP tool name as an action name (SPEC 7): camel case and `-` become `_`, letters are
 * lowered, and a part that would start with a digit or `_` gets `t_` in front. Undefined
 * where no action name comes of it.
 */
export function actionName(tool: string, prefix = ''): string | undefined {
  const parts = tool.split('.').map((p) => {
    let s = p
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
      .replace(/-/g, '_')
      .toLowerCase();
    if (/^[0-9_]/.test(s)) s = `t_${s.replace(/^_+/, '')}`;
    return s;
  });
  const name = (prefix === '' ? parts : [prefix, ...parts]).join('.');
  return name.length <= MAX_NAME_LEN && NAME_PATTERN.test(name) ? name : undefined;
}

/** What a tool's annotations say, in either generation of names. */
interface Hints {
  /** The tier the hints give, or undefined where they do not say what the tool does. */
  risk: 'safe' | 'sensitive' | undefined;
  untrusted: boolean;
  developer: boolean;
  notes: string[];
}

const EFFECTS: readonly string[] = ['unknown', 'none', 'modifies', 'consequential'] satisfies ToolEffect[];
const TRUSTS: readonly string[] = ['unknown', 'trusted', 'untrusted'] satisfies ToolOutputTrust[];
const AUDIENCES: readonly string[] = ['unknown', 'user', 'developer'] satisfies ToolAudience[];

/**
 * Read both generations of names. Where a tool carries both and they disagree, the stricter
 * reading counts and `notes` says so. An earlier hint that is false says nothing: false was
 * the default, so it cannot be told from one that was left out.
 */
function hintsOf(tool: WebMcpTool): Hints {
  const a: ToolAnnotations = tool.annotations ?? {};
  const notes: string[] = [];
  const read = (member: 'effectHint' | 'outputTrustHint' | 'audienceHint', values: readonly string[]): string => {
    const v: unknown = a[member];
    if (v === undefined) return 'unknown';
    if (typeof v === 'string' && values.includes(v)) return v;
    notes.push(`annotations: ${member} ${clip(JSON.stringify(String(v)), 40)} is not a known value, read as "unknown"`);
    return 'unknown';
  };
  const disagree = (member: string, value: string, earlier: string): void => void notes.push(`annotations: ${member} "${value}" and ${earlier} disagree, the stricter one counts`);

  const effect = read('effectHint', EFFECTS);
  const now = effect === 'unknown' ? undefined : effect === 'none' ? 'safe' : 'sensitive';
  // The stricter hint wins where a tool carries both of the earlier ones.
  const before = a.consequentialHint === true ? 'sensitive' : a.readOnlyHint === true ? 'safe' : undefined;
  if (now !== undefined && before !== undefined && now !== before) disagree('effectHint', effect, before === 'safe' ? 'readOnlyHint' : 'consequentialHint');

  const trust = read('outputTrustHint', TRUSTS);
  if (trust === 'trusted' && a.untrustedContentHint === true) disagree('outputTrustHint', trust, 'untrustedContentHint');

  const audience = read('audienceHint', AUDIENCES);
  if (audience === 'user' && a.debugging === true) disagree('audienceHint', audience, 'debugging');

  return {
    risk: now === 'sensitive' || before === 'sensitive' ? 'sensitive' : (now ?? before),
    untrusted: trust === 'untrusted' || a.untrustedContentHint === true,
    developer: audience === 'developer' || a.debugging === true,
    notes,
  };
}

function riskOf(tool: WebMcpTool, hints: Hints, o: AdoptOptions): Risk {
  let r: Risk | undefined;
  if (typeof o.risk === 'function') r = o.risk(tool);
  else if (plain(o.risk) && Object.prototype.hasOwnProperty.call(o.risk, tool.name)) r = (o.risk as Record<string, Risk>)[tool.name];
  if (r === undefined) r = hints.risk ?? o.unhinted ?? 'sensitive';
  if (!RISKS.includes(r)) throw new ReinsError('E_BAD_ARGS', `adoptWebMcp: ${JSON.stringify(r)} is no risk tier (safe, sensitive, dangerous)`);
  return r;
}

/** One line for the prompt card on what the tool returns, from its output schema and its hints. */
function returnsOf(tool: WebMcpTool, untrusted: boolean): string | undefined {
  let sig = '';
  if (tool.outputSchema !== null) {
    // Only an output that is an object has a schema here; anything else is left unsaid.
    const t = toSchemaLite(tool.outputSchema);
    if ('schema' in t) sig = `{${schemaSignature(t.schema).slice(1, -1)}}`;
  }
  const text = untrusted ? (sig === '' ? 'untrusted content' : `untrusted content, ${sig}`) : sig;
  return text === '' ? undefined : clip(text, RETURNS_CHARS);
}

/** What makes a tool the tool that was adopted: all an agent was shown of it, and what its risk came from. */
function fingerprint(tool: WebMcpTool): string {
  return canonicalJson({ d: tool.description, i: tool.inputSchema, o: tool.outputSchema, a: tool.annotations });
}

function result(out: unknown): unknown {
  if (out === null || out === undefined) return undefined;
  if (typeof out !== 'string') return out;
  try {
    const v: unknown = JSON.parse(out);
    return v === null ? undefined : v;
  } catch {
    return out;
  }
}

/**
 * Run a tool: `executeTool()`, or `Tool.execute()` where the context has no such method, as
 * in the drafts of 18 to 23 December 2026. Those gave JSON text first and a value later, which
 * `result` tells apart as well as it can: text that is no JSON is the result as it is.
 */
function execute(context: ModelContextLike, tool: WebMcpTool, input: object, signal: AbortSignal): Promise<unknown> {
  return typeof context.executeTool === 'function' ? context.executeTool(tool, input, { signal }) : tool.execute!(input, { signal });
}

type AdoptDriver = Pick<Driver, 'action' | 'removeAction' | 'state' | 'notify' | 'manifest'>;

interface Entry {
  tool: string;
  action: string;
  /** The fingerprint of the tool as it was adopted. */
  print: string;
  /** Declares the action, again after it was withdrawn. */
  declare(): void;
}

/**
 * Declare each of `tools` as an action of `driver`, before `driver.connect()` or, with a hub
 * that takes actions later, after it. From then on the actions follow the page's tools. They are
 * those `context.getTools()` returned, or the `tools` of a `ToolSource` with the context that
 * `installModelContext()` returned. `adoptWebMcp` is this, after reading the tools.
 */
export function adoptTools(driver: AdoptDriver, context: ModelContextLike, tools: readonly WebMcpTool[], options: AdoptOptions = {}): WebMcpBridge {
  const prefix = options.prefix ?? '';
  if (prefix !== '' && (prefix.length > MAX_NAME_LEN || !NAME_PATTERN.test(prefix))) throw new ReinsError('E_BAD_ARGS', 'adoptWebMcp: options.prefix is no action name');
  const manifest = driver.manifest;
  /** Names, size and number of the driver's actions, read again before each pass. */
  let taken!: Set<string>;
  let bytes = 0;
  let count = 0;
  const measure = (m: Manifest): void => {
    taken = new Set([...m.actions.map((a) => a.name), ...entries.map((e) => e.action)]);
    bytes = utf8Length(canonicalJson(m));
    count = m.actions.length;
  };

  const entries: Entry[] = [];
  const adopted: AdoptedTool[] = [];
  const skipped: SkippedTool[] = [];
  /** By tool name: the registration an adopted action calls now. */
  const bound = new Map<string, WebMcpTool>();
  let late: string[] = [];
  let closed = false;
  const abort = new AbortController();

  /** Declare this tool as an action, or list it in `skipped` with the reason. Throws where the driver takes no action. */
  function adopt(tool: WebMcpTool): void {
    const skip = (reason: string): void => void skipped.push({ tool: tool.name, reason });
    const hints = hintsOf(tool);
    if (hints.developer && options.debugging !== true) {
      skip('a debugging tool');
      return;
    }
    // Registered without `naturalLanguageProperties`: WebMCP itself shows such a tool to no agent.
    if (tool.description === '') {
      skip('it has no description, so it is not for agents');
      return;
    }
    if (options.filter && !options.filter(tool)) {
      skip('left out by options.filter');
      return;
    }
    const action = actionName(tool.name, prefix);
    if (action === undefined) {
      skip('its name gives no action name');
      return;
    }
    if (taken.has(action)) {
      skip(`the action name ${action} is taken`);
      return;
    }
    let params: Schema | undefined;
    let notes: string[] = [];
    if (tool.inputSchema !== null) {
      const t = toSchemaLite(tool.inputSchema);
      if ('error' in t) {
        skip(`its input schema: ${t.error}`);
        return;
      }
      params = t.schema;
      notes = t.notes;
    }
    notes.push(...hints.notes);
    const risk = riskOf(tool, hints, options);
    const def: ActionDef = { name: action, description: clip(tool.description, TOOL_DESCRIPTION_CHARS), risk };
    if (tool.description.length > TOOL_DESCRIPTION_CHARS) notes.push(`description cut to ${TOOL_DESCRIPTION_CHARS} characters`);
    if (params !== undefined) def.params = params;
    const returns = returnsOf(tool, hints.untrusted);
    if (returns !== undefined) def.returns = returns;
    // The `returns` line says it as well: on a link of protocol 0.1 the field is left out.
    if (hints.untrusted) def.untrusted = true;
    const size = utf8Length(canonicalJson(def)) + 1;
    if (count >= MAX_ACTIONS || bytes + size > MAX_MANIFEST_BYTES - MANIFEST_MARGIN) {
      skip('the manifest is full');
      return;
    }
    const entry: Entry = { tool: tool.name, action, print: fingerprint(tool), declare: () => void driver.action(def, run) };
    const run = async (args: unknown): Promise<unknown> => {
      const live = closed ? undefined : bound.get(entry.tool);
      if (!live) throw new ReinsError('E_NO_TARGET', closed ? 'this page no longer offers its WebMCP tools' : 'the page has withdrawn this tool, or changed it since the agent was shown it');
      let out: unknown;
      try {
        out = await execute(context, live, (args ?? {}) as object, abort.signal);
      } catch (e) {
        if ((e as { name?: unknown } | null)?.name === 'NotFoundError') {
          // Withdrawn between the last reading and this call.
          bound.delete(entry.tool);
          refresh();
          throw new ReinsError('E_NO_TARGET', 'the page has withdrawn this tool');
        }
        if (closed) throw new ReinsError('E_NO_TARGET', 'this page no longer offers its WebMCP tools');
        // Why it failed stays with the page, also where a `ToolExecutionError` carries the tool's
        // own message: a tool reports to the agent in what it returns.
        throw new ReinsError('E_INTERNAL', 'the tool failed');
      }
      return result(out);
    };
    entry.declare();
    taken.add(action);
    bytes += size;
    count += 1;
    entries.push(entry);
    adopted.push({ tool: tool.name, action, risk, notes });
    bound.set(tool.name, tool);
  }

  measure(manifest);
  for (const tool of tools) adopt(tool);

  const status = (): WebMcpStatus => {
    const ready: string[] = [];
    const withdrawn: string[] = [];
    // An action the hub refused is none of the driver's any more, though its tool is there.
    const refused: string[] = [];
    const actions = new Set(driver.manifest.actions.map((a) => a.name));
    for (const e of entries) {
      if (closed || !bound.has(e.tool)) withdrawn.push(e.action);
      else if (actions.has(e.action)) ready.push(e.action);
      else refused.push(e.tool);
    }
    return { ready, withdrawn, late: [...late, ...refused.filter((t) => !late.includes(t))] };
  };

  let stateName: string | undefined;
  if (options.state !== false && adopted.length > 0) {
    const name = options.state ?? 'webmcp';
    if (manifest.state.some((s) => s.name === name)) throw new ReinsError('E_BAD_ARGS', `adoptWebMcp: the state ${name} is declared already (options.state names another, or false declares none)`);
    const declare = (): unknown => driver.state(
      name,
      () => {
        const s = status();
        return { withdrawn: s.withdrawn.slice(0, MAX_LISTED), late: s.late.slice(0, MAX_LISTED) };
      },
      'WebMCP tools of this page: actions that cannot run now (withdrawn), and tools registered too late to be actions (late)',
    );
    try {
      declare();
      stateName = name;
    } catch (e) {
      // A connected driver takes later actions, and no later state: the actions do without it.
      if (e instanceof ReinsError) throw e;
    }
  }

  /**
   * Bring the actions to the tools the page has now. All of it happens in one task, so the
   * driver tells the hub in one request.
   */
  function follow(now: readonly WebMcpTool[]): void {
    const byName = new Map(now.map((t) => [t.name, t]));
    const mine = new Set(entries.map((e) => e.tool));
    const waiting: string[] = [];
    skipped.length = 0;
    /** Do it; what the driver refuses for the tool itself is a reason, and any other failure means that it takes no change. */
    const attempt = (tool: string, fn: () => void): void => {
      try {
        fn();
      } catch (e) {
        if (e instanceof ReinsError) skipped.push({ tool, reason: e.message });
        else waiting.push(tool);
      }
    };
    for (const e of entries) {
      const t = byName.get(e.tool);
      // The same tool again runs again. Another one under its name does not: the person may
      // have set a rule for what the agent was shown, and that was something else.
      if (t && fingerprint(t) === e.print) bound.set(e.tool, t);
      else {
        bound.delete(e.tool);
        if (t) skipped.push({ tool: e.tool, reason: 'registered again as something else: a tool keeps its definition as long as the page is open' });
        try {
          driver.removeAction(e.action);
        } catch {
          // This hub takes no change: the action stays, and answers E_NO_TARGET.
        }
      }
    }
    measure(driver.manifest);
    const there = new Set(driver.manifest.actions.map((a) => a.name));
    for (const e of entries) if (bound.has(e.tool) && !there.has(e.action)) attempt(e.tool, e.declare);
    for (const t of now) if (!mine.has(t.name)) attempt(t.name, () => adopt(t));
    late = waiting;
  }

  // One reading at a time, and one more when the tools changed while it ran.
  let reading = false;
  let again = false;
  function refresh(): void {
    if (closed) return;
    if (reading) {
      again = true;
      return;
    }
    reading = true;
    context
      .getTools()
      .then((now) => {
        if (closed) return;
        follow(now);
      })
      .catch(() => {
        // The context could not be read: what is bound stays, and a call finds out.
      })
      .finally(() => {
        reading = false;
        if (stateName !== undefined) driver.notify(stateName);
        if (again) {
          again = false;
          refresh();
        }
      });
  }
  const onChange = (): void => refresh();
  context.addEventListener('toolchange', onChange);

  return {
    adopted,
    skipped,
    status,
    close(): void {
      if (closed) return;
      closed = true;
      context.removeEventListener('toolchange', onChange);
      abort.abort(domError('AbortError', 'the bridge was closed'));
      if (stateName !== undefined) driver.notify(stateName);
    },
  };
}

function within<T>(p: Promise<T>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    const done = (): void => {
      clearTimeout(timer);
      resolve();
    };
    p.then(done, done);
  });
}

/**
 * Make every WebMCP tool of this page an action of `driver`, and keep the actions to the tools
 * as the page registers and withdraws them. Call it before `driver.connect()`: a hub that takes
 * no actions later knows the tools there are then.
 *
 * - `effectHint: "modifies"` or `"consequential"`, and the earlier `consequentialHint`, become
 *   the tier `sensitive`: under `guarded` the person approves each call on the page, under
 *   `kiosk` it is refused. Not a hint any more.
 * - `effectHint: "none"`, and the earlier `readOnlyHint`, become `safe`. A tool that says
 *   neither is `sensitive` (`options.unhinted`).
 * - `options.risk` sets a tier by name, `dangerous` included.
 * - A tool marked `audienceHint: "developer"`, or `debugging`, is left out.
 *
 * Returns what was adopted and what was left out, each with its reason.
 */
export async function adoptWebMcp(driver: AdoptDriver, options: AdoptOptions = {}): Promise<WebMcpBridge> {
  const installed = options.context ?? installModelContext();
  const usable = (c: ModelContextLike): boolean => isObject(c) && typeof c.getTools === 'function';
  // Where the browser or a polyfill has the current shape beside the early one, it is read first.
  const context = (options.context === undefined && !isInstalledModelContext(installed) ? currentContext(globalThis.document) : undefined) ?? installed;
  const earlier = (): ReinsError => new ReinsError('E_BAD_ARGS', 'adoptWebMcp: this modelContext has no getTools() and executeTool(): it is an earlier draft of WebMCP');
  if (!usable(context)) throw earlier();
  const ms = options.readyMs ?? READY_MS;
  if (options.ready !== undefined) await within(Promise.resolve(options.ready), ms);
  const ready = READY.get(context);
  if (ready) await within(ready(), ms);
  const read = async (c: ModelContextLike): Promise<WebMcpTool[]> => {
    const tools = await c.getTools();
    if (typeof c.executeTool !== 'function' && !(tools.length > 0 && tools.every((t) => typeof t.execute === 'function'))) throw earlier();
    return tools;
  };
  const tools = await read(context);
  // Two registries on one page (the browser's early shape and a polyfill of the current one):
  // tools that are only in the early one are still found.
  if (tools.length === 0 && context !== installed && usable(installed)) return adoptTools(driver, installed, await read(installed), options);
  return adoptTools(driver, context, tools, options);
}
