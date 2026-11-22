// @vitest-environment happy-dom
// SPEC sections 3 and 15, `reins-electron`: how long the driver of an adopted page lives, and
// what it takes its hub for. The real page glue (packages/electron/src/page.ts) with the real
// driver runs in this happy-dom window, against the real injector and a real broker. The
// browser between them is the stand-in of lib/electron.ts: it runs here what the injector
// evaluates in the page.
import { afterEach, describe, expect, it } from 'vitest';
import { linkPair, randomToken } from '@reins/core';
import type { Link } from '@reins/core';
import { connect } from '@reins/agent';
import type { ReinsClient } from '@reins/agent';
import { Broker } from '@reins/hub/broker';
import { BINDING, Cdp, DELIVER, adopt } from '@reins/electron/adopt';
import type { PageConfig } from '@reins/electron/adopt';
import { allowWhenArmed, overlay } from '../packages/driver/test/fake-hub.js';
import { start } from '../packages/electron/src/page.js';
import { FakeBrowser } from './lib/electron.js';

const g = globalThis as unknown as Record<string | symbol, any>;
const RealWebSocket = g['WebSocket'];
const closers: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  // The document's driver ends, whatever became of its command: the next test starts with a clean page.
  try {
    g[DELIVER]?.({ op: 'stop', why: 'the test is over' });
  } catch {
    // it had stopped already
  }
  for (const c of closers.splice(0).reverse()) await c();
  delete g[Symbol.for('reins.adopt.started')];
  delete g[BINDING];
  delete g[DELIVER];
  delete g['ReinsAdopt'];
  g['WebSocket'] = RealWebSocket;
  document.body.innerHTML = '';
});

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, what: string, ms = 8000): Promise<void> => {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (cond()) return;
    await sleep(20);
  }
  throw new Error(`timed out waiting for ${what}`);
};
const outcome = (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => 'ok',
    (e) => String((e as { code?: string })?.code ?? e),
  );

interface PageOptions {
  leaseMs?: number;
  /**
   * `pipe` (default): the injector hosts the broker and vouches for the page. `port`: the
   * same over a debugging port, so nothing is vouched for. `socket`: a hub elsewhere, which
   * the page reaches over a socket of its own.
   */
  how?: 'pipe' | 'port' | 'socket';
  /** No timer the page glue starts ever fires: what a page script does when it clears every timer id of its document. */
  deadTimers?: boolean;
}

/**
 * An adopted page: this window is the page, the injector's script runs here, and a broker
 * takes the page's link. `cut()` is the command dying without a word: from then on nothing
 * it would send reaches the page, and nothing the page says reaches it. `mend()` undoes it.
 */
async function adoptedPage(options: PageOptions = {}) {
  const how = options.how ?? 'pipe';
  (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL('app://notes/index.html');
  document.body.innerHTML = '<h1>Notes</h1><button data-reins-id="note.add">Add</button>';
  const key = randomToken(32);
  // Two credentials: the hub forwards one attach at a time for each.
  const broker = new Broker({ agents: [{ kid: 'default', key }, { kid: 'other', key }], surfaces: { origins: ['app://notes'] }, policy: 'guarded' });
  closers.push(() => broker.close());
  const browser = new FakeBrowser([{ targetId: 'T1', type: 'page', url: 'app://notes/index.html', title: 'Notes' }]);
  let session = '';
  let context = 0;
  let alive = true;
  /** What the page sent the injector, by `op`. */
  const fromPage: string[] = [];
  /** Frames the page's own socket sent the hub. */
  const socket = { sent: 0 };
  if (how === 'socket') {
    // The page's own WebSocket to a hub elsewhere: here, a link to the broker under the page's origin.
    g['WebSocket'] = class {
      readyState = 0;
      bufferedAmount = 0;
      binaryType = 'arraybuffer';
      onopen: ((e: unknown) => void) | null = null;
      onmessage: ((e: { data: unknown }) => void) | null = null;
      onclose: ((e: unknown) => void) | null = null;
      onerror: ((e: unknown) => void) | null = null;
      #me: Link;
      constructor() {
        const [hubEnd, mine] = linkPair();
        this.#me = mine;
        mine.onmessage = (d) => this.onmessage?.({ data: d });
        mine.onclose = () => {
          this.readyState = 3;
          this.onclose?.({});
        };
        setTimeout(() => {
          this.readyState = 1;
          this.onopen?.({});
          // A socket carries nothing before it is open: the hub's first frame comes after.
          broker.accept(hubEnd, { origin: 'app://notes' });
        }, 0);
      }
      send(d: string | Uint8Array): void {
        socket.sent++;
        this.#me.send(d);
      }
      close(): void {
        this.#me.close();
      }
    };
  }
  browser.run = (expression) => {
    if (!alive) return;
    if (context === 0) {
      session = [...browser.sessions.keys()][0]!;
      context = browser.world(session, 'app://notes');
      g[BINDING] = (payload: string) => {
        const m = JSON.parse(payload);
        fromPage.push(m.op === 'status' ? `status ${m.text}` : m.op);
        if (alive) browser.bindingCalled(session, context, BINDING, m);
      };
    }
    (0, eval)(expression);
  };
  g['ReinsAdopt'] = {
    start(cfg: PageConfig): void {
      if (!options.deadTimers) return start(cfg);
      // The two clocks the glue starts for its lease never tick in this document.
      const interval = g['setInterval'];
      const Signal = g['AbortSignal'] as { timeout?: unknown } | undefined;
      const timeout = Signal?.timeout;
      g['setInterval'] = () => 0;
      if (Signal) Signal.timeout = () => new AbortController().signal;
      try {
        start(cfg);
      } finally {
        g['setInterval'] = interval;
        if (Signal) Signal.timeout = timeout;
      }
    },
  };
  const cdp = new Cdp(browser.transport);
  const adoption = await adopt({
    cdp,
    pageSource: '',
    app: { id: 'notes-app', name: 'Notes app' },
    connect: how === 'socket' ? { hub: 'ws://127.0.0.1:7346', transport: 'ws' } : { link: (link, page) => (broker.accept(link, how === 'pipe' ? { origin: page.origin, vouched: true } : { origin: page.origin }), true) },
    exclusive: how === 'pipe',
    ...(options.leaseMs !== undefined && { leaseMs: options.leaseMs }),
  });
  closers.push(() => {
    adoption.close();
    cdp.close();
  });
  await until(() => broker.info().surfaces === 1, 'the page to become a surface');
  await until(() => fromPage.includes('status ready'), 'the page to say ready');
  /** An agent at the broker, on a link of its own: in this one realm the page's socket class is everybody's. */
  const agent = async (name: string, kid = 'default'): Promise<ReinsClient> => {
    const [a, b] = linkPair();
    broker.accept(b);
    const client = await connect({ link: a, key, kid, name });
    closers.push(() => client.close());
    return client;
  };
  return { broker, adoption, fromPage, socket, agent, cut: () => (alive = false), mend: () => (alive = true) };
}

/** The helper that presses Allow looks at the page once more after its request was answered: let it, before the page goes. */
const settle = (): Promise<void> => sleep(80);

/** The text of the consent prompt that is showing, or '' when none is. */
const promptText = (): string => {
  const root = overlay().root;
  return root ? Array.from(root.querySelectorAll('.card')).map((c) => c.textContent ?? '').join(' ') : '';
};

describe('SPEC 15: the driver of an adopted page lives no longer than the command', () => {
  it('EL-11 a document that is told to stop ends its driver for good and connects no more', async () => {
    const p = await adoptedPage();
    await p.adoption.stop();
    await until(() => p.broker.info().surfaces === 0, 'the surface to go');
    expect(p.fromPage.at(-1)).toBe('status stopped: the command that adopted this app has stopped');
    // The page's glue retries a lost link after half a second. A stopped one does not.
    const opens = p.fromPage.filter((x) => x === 'open').length;
    await sleep(1500);
    expect(p.broker.info().surfaces).toBe(0);
    expect(p.fromPage.filter((x) => x === 'open')).toHaveLength(opens);
    // Nor does a second script in the same document start it again.
    start({ binding: BINDING, deliver: DELIVER, app: { id: 'notes-app', name: 'Notes app' }, mode: 'link' });
    await sleep(300);
    expect(p.broker.info().surfaces).toBe(0);
  });

  it('EL-11 a document that no longer hears the command asks once, and then stops by itself', async () => {
    const p = await adoptedPage({ leaseMs: 1000 });
    // While the command runs and says so, the lease never runs out.
    await sleep(2600);
    expect(p.broker.info().surfaces).toBe(1);
    expect(p.fromPage).not.toContain('ping');

    // The command is killed: no goodbye, no more signs of life.
    p.cut();
    await until(() => p.fromPage.includes('ping'), 'the page to ask whether the command is there', 4000);
    await until(() => p.fromPage.some((x) => x.startsWith('status stopped')), 'the page to stop by itself', 4000);
    expect(p.fromPage.at(-1)).toBe('status stopped: the command that adopted this app is gone');
    const opens = p.fromPage.filter((x) => x === 'open').length;
    await sleep(1200);
    expect(p.fromPage.filter((x) => x === 'open')).toHaveLength(opens);
  });

  it('EL-15 no timer has to fire: with every timer of the lease dead, a frame that arrives after the lease ran out is not handed to the driver, and the next one after the command stayed silent stops the driver for good', async () => {
    // The page has a socket of its own to the hub, so its frames do not pass the command.
    const p = await adoptedPage({ leaseMs: 1000, how: 'socket', deadTimers: true });
    const first = await p.agent('First agent');
    const second = await p.agent('Second agent', 'other');
    const [s] = await first.surfaces();

    // The command is killed, and the lease runs out. Nothing in the document looks at a clock: no timer of the lease is left.
    p.cut();
    await sleep(1400);
    expect(p.fromPage).not.toContain('ping');
    expect(p.broker.info().surfaces).toBe(1);

    // An agent attaches now. The request reaches the page over its own socket.
    const sent = p.socket.sent;
    const attach = outcome(first.attach(s!.s, { scopes: ['observe', 'ui'], reason: 'the command is gone' }));
    await sleep(400);
    // The frame made the document look at the clock: it asks the command, and the driver gets nothing.
    expect(p.fromPage).toContain('ping');
    expect(promptText()).toBe('');
    expect(p.socket.sent).toBe(sent);

    // The command stays silent. Whatever arrives next finds that out, and the driver ends.
    await sleep(1100);
    expect(p.fromPage.some((x) => x.startsWith('status stopped'))).toBe(false);
    void outcome(second.attach(s!.s, { scopes: ['observe'], reason: 'another frame' }));
    await until(() => p.fromPage.some((x) => x.startsWith('status stopped')), 'the page to stop');
    expect(p.fromPage.at(-1)).toBe('status stopped: the command that adopted this app is gone');
    await until(() => p.broker.info().surfaces === 0, 'the surface to leave the hub');
    expect(await attach).not.toBe('ok');
    expect(promptText()).toBe('');
    // And it stays gone.
    await sleep(800);
    expect(p.broker.info().surfaces).toBe(0);
  });

  it('EL-15 a command that answers in time loses nothing: frames that waited while it was asked are handed on, in order', async () => {
    const p = await adoptedPage({ leaseMs: 1000, how: 'socket', deadTimers: true });
    const agent = await p.agent('Patient agent');
    const [s] = await agent.surfaces();

    // The command is not heard for longer than the lease: a long task, a busy machine.
    p.cut();
    await sleep(1400);
    const attach = agent.attach(s!.s, { scopes: ['observe'], reason: 'while the command is asked' });
    void allowWhenArmed(attach, 'wants to control this page');
    await sleep(300);
    expect(p.fromPage).toContain('ping');
    expect(promptText()).toBe('');

    // It is heard again within the time it is given: the request that waited is asked of the person.
    p.mend();
    const page = await attach;
    expect(page.grant.scopes).toEqual(['observe']);
    expect(p.fromPage.some((x) => x.startsWith('status stopped'))).toBe(false);
    expect(p.broker.info().surfaces).toBe(1);
    await settle();
  });
});

describe('SPEC 3: what an adopted page and its hub take each other for', () => {
  it('EL-16 over a debugging pipe the hub lists an adopted page as verified, and the page takes its hub as verified', async () => {
    const p = await adoptedPage({ how: 'pipe' });
    const agent = await p.agent('Agent on a pipe');
    const [s] = await agent.surfaces();
    expect(s).toMatchObject({ origin: 'app://notes', verified: true });
    const attach = agent.attach(s!.s, { scopes: ['observe'], reason: 'over the pipe' });
    await until(() => promptText().includes('wants to control this page'), 'the prompt');
    expect(promptText()).not.toMatch(/Unverified hub/i);
    void allowWhenArmed(attach, 'wants to control this page');
    await attach;
    await settle();
  });

  it('EL-16 through a debugging port neither does: the hub lists the page as unverified, and its prompt says "Unverified hub"', async () => {
    // The same app behind a debugging port, which every local program can use.
    const p = await adoptedPage({ how: 'port' });
    expect(p.fromPage.some((x) => /other programs can use too: the hub counts as unverified/.test(x))).toBe(true);
    const agent = await p.agent('Agent on a port');
    const [s] = await agent.surfaces();
    expect(s).toMatchObject({ origin: 'app://notes', verified: false });
    const attach = agent.attach(s!.s, { scopes: ['observe'], reason: 'through the port' });
    await until(() => promptText().includes('wants to control this page'), 'the prompt');
    expect(promptText()).toMatch(/Unverified hub/i);
    void allowWhenArmed(attach, 'wants to control this page');
    await attach;
    await settle();
  });
});
