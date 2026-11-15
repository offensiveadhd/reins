/**
 * Test harness for the end-to-end suite: the real broker, the real in-page driver, the
 * real agent SDK, all joined by in-memory links. No sockets, no timers of our own.
 */
import { linkPair, randomToken } from '@reins/core';
import type { Link, PolicyInput, Scope } from '@reins/core';
import { Broker, memoryAudit } from '@reins/hub/broker';
import type { BrokerConfig } from '@reins/hub/broker';
import { createDriver } from '@reins/driver';
import type { ConsentRequest, Driver } from '@reins/driver';
import { connect } from '@reins/agent';
import type { ReinsClient, SurfaceHandle } from '@reins/agent';

export const ORIGIN = 'http://kiosk.test';

export const sleep = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Poll a condition every millisecond until it holds. */
export async function until(cond: () => boolean, what = 'condition', ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(1);
  }
}

/** Resolve to 'ok' or the error code of a rejected promise. */
export function code(p: Promise<unknown>): Promise<string> {
  return p.then(
    () => 'ok',
    (e: { code?: string }) => e?.code ?? 'throw',
  );
}

// ───────────────────────────── the page and its app ─────────────────────────────

export interface App {
  count: number;
  size: string;
  name: string;
  notes: string[];
  panel: string[];
  wipes: number;
  /** Names of the action handlers that ran, in order. */
  calls: string[];
  clicks: number;
  /** DOM events seen on the controls, e.g. `input:name`, `change:size`. */
  events: string[];
}

export const PAGE = `
<main data-reins-id="app" aria-label="Kiosk shop">
  <h1>Kiosk shop</h1>
  <button data-reins-id="btn.inc">Add</button>
  <button data-reins-id="btn.dec">Remove</button>
  <button id="plain">Plain help</button>
  <label for="name">Your name</label>
  <input id="name" data-reins-id="field.name" type="text">
  <label for="pw">Secret code</label>
  <input id="pw" data-reins-id="field.pw" type="password">
  <select data-reins-id="sel.size" aria-label="Size">
    <option value="s">Small</option>
    <option value="l">Large</option>
  </select>
  <section data-reins-id="region.status" aria-label="Order status">
    <p role="status" data-reins-id="status">Count 0</p>
  </section>
  <div data-reins="private" id="pin" data-reins-id="region.pin">PIN 4242</div>
  <div data-reins="ignore" id="hidden-zone">
    <button data-reins-id="x.secret">Secret admin</button>
  </div>
</main>
<footer>Footer outside any annotated region</footer>`;

export function mountPage(): App {
  document.body.innerHTML = PAGE;
  document.title = 'Kiosk';
  const app: App = { count: 0, size: 's', name: '', notes: [], panel: [], wipes: 0, calls: [], clicks: 0, events: [] };
  const $ = (id: string) => document.querySelector(`[data-reins-id="${id}"]`) as HTMLElement;
  const paint = () => {
    $('status').textContent = `Count ${app.count}`;
  };
  $('btn.inc').addEventListener('click', () => {
    app.clicks++;
    app.count++;
    paint();
  });
  $('btn.dec').addEventListener('click', () => {
    app.clicks++;
    app.count--;
    paint();
  });
  const name = $('field.name') as HTMLInputElement;
  for (const t of ['input', 'change']) name.addEventListener(t, () => (app.events.push(`${t}:name`), (app.name = name.value)));
  const size = $('sel.size') as HTMLSelectElement;
  size.addEventListener('change', () => (app.events.push('change:size'), (app.size = size.value)));
  (app as App & { paint: () => void }).paint = paint;
  return app;
}

export function el(id: string): HTMLElement {
  return document.querySelector(`[data-reins-id="${id}"]`) as HTMLElement;
}

// ───────────────────────────── the stack ─────────────────────────────

export interface StackOptions {
  /** The app's own policy. Default `open`. */
  surface?: PolicyInput;
  /** The hub's policy. Default `open`. */
  hub?: PolicyInput;
  /** Extra broker config (limits, agent caps ...). */
  broker?: Partial<BrokerConfig>;
  /** Agents beyond the first, by name. */
  agents?: string[];
}

export interface Consent {
  seen: ConsentRequest[];
  /** What the person says. A function can decide per request. */
  answer: boolean | ((r: ConsentRequest) => boolean);
}

export interface Stack {
  broker: Broker;
  audit: ReturnType<typeof memoryAudit>;
  driver: Driver;
  app: App;
  consent: Consent;
  /** The first agent's client and credential. */
  client: ReinsClient;
  key: string;
  kid: string;
  surfaceId: string;
  /** A second (third ...) agent, by position in `agents`. */
  extra: ReinsClient[];
  /** A fresh agent link already accepted by the broker, for code that calls `connect` itself. */
  agentLink(): Link;
  /** Attach a client to the surface. Default scopes: the SDK's. */
  attach(c?: ReinsClient, opts?: { scopes?: Scope[]; reason?: string }): Promise<SurfaceHandle>;
  /** Wait until the audit log has stopped growing, then return it. */
  settled(): Promise<typeof audit.records>;
  track(c: ReinsClient): ReinsClient;
}

let active: Stack | undefined;

export async function buildStack(o: StackOptions = {}): Promise<Stack> {
  (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(`${ORIGIN}/`);
  const app = mountPage();
  const key = randomToken(32);
  const kid = 'agent1';
  const extraNames = o.agents ?? [];
  const creds = [{ kid, key, name: 'alpha' }, ...extraNames.map((n, i) => ({ kid: `agent${i + 2}`, key: randomToken(32), name: n }))];
  const audit = memoryAudit();
  const broker = new Broker({ agents: creds, surfaces: { origins: [ORIGIN] }, policy: o.hub ?? 'open', audit, ...o.broker });

  const clients: ReinsClient[] = [];
  const agentLinkFor = (): Link => {
    const [a, b] = linkPair();
    broker.accept(b, {});
    return a;
  };

  // The page: actions at three risk tiers, one view, one piece of state.
  const consent: Consent = { seen: [], answer: true };
  const driver = createDriver({
    app: { id: 'shop', name: 'Kiosk Shop', version: '1.0.0', description: 'A tiny counter shop.' },
    link: (() => {
      const [a, b] = linkPair();
      broker.accept(b, { origin: ORIGIN });
      return a;
    })(),
    policy: o.surface ?? 'open',
    consent: async (r) => {
      consent.seen.push(r);
      return typeof consent.answer === 'function' ? consent.answer(r) : consent.answer;
    },
  });
  driver
    .action(
      { name: 'counter.add', description: 'Add to the counter', risk: 'safe', returns: 'new count', params: { type: 'object', properties: { n: { type: 'integer', minimum: 1, maximum: 9 } }, required: ['n'] } },
      (args: { n: number }) => {
        app.calls.push('counter.add');
        app.count += args.n;
        (app as App & { paint: () => void }).paint();
        return { count: app.count };
      },
    )
    .action(
      { name: 'note.add', description: 'Store a note', risk: 'safe', params: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
      (args: { text: string }) => {
        app.calls.push('note.add');
        app.notes.push(args.text);
        return { notes: app.notes.length };
      },
    )
    .action({ name: 'counter.reset', description: 'Reset the counter', risk: 'sensitive', returns: 'new count' }, () => {
      app.calls.push('counter.reset');
      app.count = 0;
      (app as App & { paint: () => void }).paint();
      return { count: 0 };
    })
    .action({ name: 'admin.wipe', description: 'Wipe all data', risk: 'dangerous' }, () => {
      app.calls.push('admin.wipe');
      app.wipes++;
      return 'wiped';
    })
    .view({ name: 'panel', description: 'Show a text panel', params: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }, (d: { text: string }) => {
      app.panel.push(d.text);
      return { shown: true };
    })
    .state('counter', () => ({ count: app.count, size: app.size }), 'count and size');

  await driver.connect();

  const first = await connect({ link: agentLinkFor(), kid, key, name: 'alpha' });
  clients.push(first);
  const extra: ReinsClient[] = [];
  for (const [i, n] of extraNames.entries()) {
    const c = await connect({ link: agentLinkFor(), kid: creds[i + 1]!.kid, key: creds[i + 1]!.key, name: n });
    clients.push(c);
    extra.push(c);
  }
  const list = await (async () => {
    for (let i = 0; i < 2000; i++) {
      const l = await first.surfaces();
      if (l.length) return l;
      await sleep(1);
    }
    throw new Error('surface never appeared');
  })();
  const surfaceId = list[0]!.s;

  const stack: Stack = {
    broker,
    audit,
    driver,
    app,
    consent,
    client: first,
    key,
    kid,
    surfaceId,
    extra,
    agentLink: agentLinkFor,
    attach: (c = first, opts = {}) => c.attach(surfaceId, opts),
    async settled() {
      let last = -1;
      let stable = 0;
      for (let i = 0; i < 400 && stable < 4; i++) {
        await sleep(2);
        if (audit.records.length === last) stable++;
        else {
          stable = 0;
          last = audit.records.length;
        }
      }
      return audit.records;
    },
    track(c) {
      clients.push(c);
      return c;
    },
  };
  active = stack;
  (stack as Stack & { _clients: ReinsClient[] })._clients = clients;
  return stack;
}

/** Disconnect the driver, close every client and the broker, clear the DOM. */
export function teardown(): void {
  const s = active as (Stack & { _clients?: ReinsClient[] }) | undefined;
  active = undefined;
  if (!s) return;
  for (const c of s._clients ?? []) {
    try {
      c.close();
    } catch {
      /* already closed */
    }
  }
  try {
    s.driver.disconnect();
  } catch {
    /* already closed */
  }
  try {
    s.broker.close();
  } catch {
    /* already closed */
  }
  document.body.replaceChildren();
}
