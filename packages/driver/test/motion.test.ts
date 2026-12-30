// The command queue's timing (SPEC 11, command batching), against a clock, a task queue and
// animation frames that the test drives, so that no result depends on the speed of the machine.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandQueue, FRAME_BUDGET_MS, FRAME_MS, Frames } from '../src/motion.js';

const realImmediate = setImmediate;
/** Let every pending microtask run. */
const settle = () => new Promise<void>((r) => realImmediate(r));

interface Task {
  at: number;
  id: number;
  run: () => void;
}

/** A page with its own time: tasks run in order of time, frames every FRAME_MS while it paints. */
class Page {
  t = 0;
  #id = 0;
  #tasks: Task[] = [];
  #rafs: { id: number; run: () => void }[] = [];
  painting = true;
  visibilityState = 'visible';
  /** Delays of the timers set, and the number of messages posted. */
  timers: number[] = [];
  messages = 0;

  task = (run: () => void, ms = 0): number => {
    this.#tasks.push({ at: this.t + ms, id: ++this.#id, run });
    return this.#id;
  };
  get framesWanted(): number {
    return this.#rafs.length;
  }
  readonly win: Window;

  constructor() {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const page = this;
    this.win = {
      document: {
        get visibilityState() {
          return page.visibilityState;
        },
      },
      requestAnimationFrame: (run: () => void) => {
        this.#rafs.push({ id: ++this.#id, run });
        return this.#id;
      },
      cancelAnimationFrame: (id: number) => {
        this.#rafs = this.#rafs.filter((r) => r.id !== id);
      },
      MessageChannel: class {
        port1 = { onmessage: null as (() => void) | null, close() {} };
        port2 = {
          postMessage: () => {
            page.messages++;
            page.task(() => this.port1.onmessage?.());
          },
        };
      },
    } as unknown as Window;
    vi.stubGlobal('performance', { now: () => this.t });
    vi.stubGlobal('setTimeout', (run: () => void, ms = 0) => {
      this.timers.push(ms);
      return this.task(run, ms);
    });
    vi.stubGlobal('clearTimeout', (id: number) => {
      this.#tasks = this.#tasks.filter((x) => x.id !== id);
    });
  }

  /** Run what falls due up to `until`. A task that takes time makes the later ones late. */
  async run(until: number): Promise<void> {
    await settle();
    let frame = Math.ceil(this.t / FRAME_MS) * FRAME_MS;
    for (;;) {
      const next = [...this.#tasks].sort((a, b) => a.at - b.at || a.id - b.id)[0];
      const paint = this.painting && this.visibilityState === 'visible' && this.#rafs.length > 0;
      if (paint) frame = Math.max(frame, Math.ceil(this.t / FRAME_MS) * FRAME_MS);
      if (paint && (!next || frame <= next.at)) {
        if (frame > until) break;
        this.t = Math.max(this.t, frame);
        for (const r of this.#rafs.splice(0)) r.run();
        frame += FRAME_MS;
      } else if (next) {
        if (next.at > until) break;
        this.#tasks = this.#tasks.filter((x) => x !== next);
        this.t = Math.max(this.t, next.at);
        next.run();
      } else break;
      await settle();
    }
    this.t = Math.max(this.t, until);
  }
}

let page: Page;
let queue: CommandQueue;
let started: { name: string; at: number }[];
/** Queue a command that keeps the page busy for `cost` ms. */
const push = (name: string, eager: boolean, cost = 0) =>
  void queue.push(
    () => {
      started.push({ name, at: page.t });
      page.t += cost;
    },
    { eager },
  );
const act = (name = 'act', cost = 0) => push(name, true, cost);
const ui = (name = 'ui', cost = 0) => push(name, false, cost);
const at = (name: string) => started.find((s) => s.name === name)?.at;
/** The most commands of 1 ms that started within any FRAME_MS. */
const densest = () => Math.max(...started.map((s) => started.filter((x) => x.at >= s.at && x.at < s.at + FRAME_MS).length));
/** Let a ui command run into the 50 ms fallback, which is how the queue learns that no frame comes. */
async function stall(): Promise<void> {
  page.painting = false;
  ui('first');
  await page.run(page.t + 60);
  expect(at('first')).toBeDefined();
  started = [];
}

beforeEach(() => {
  page = new Page();
  queue = new CommandQueue(new Frames(page.win));
  started = [];
  page.t = 101; // between two frames: 96 and 112
});
afterEach(() => vi.unstubAllGlobals());

describe('command queue: when a command starts', () => {
  it('an eager command does not run synchronously inside push, also while a window is open', async () => {
    act('one');
    expect(started).toEqual([]);
    await settle();
    expect(at('one')).toBe(101);
    act('two');
    expect(at('two')).toBeUndefined();
    await settle();
    expect(at('two')).toBe(101);
  });

  it('a lone act starts without the 50 ms wait in a visible page that paints no frames', async () => {
    page.painting = false;
    act();
    await settle();
    expect(at('act')).toBe(101);
    expect(page.timers).toEqual([]);
  });

  it('in a painting page a lone act does not wait for the frame, and a lone ui command does', async () => {
    act();
    await page.run(150);
    expect(at('act')).toBe(101);
    ui();
    await page.run(200);
    expect(at('ui')).toBe(160);
  });

  it('order is arrival order: an act behind a ui command waits for it', async () => {
    ui();
    act();
    await settle();
    expect(started).toEqual([]);
    await page.run(150);
    expect(started).toEqual([
      { name: 'ui', at: 112 },
      { name: 'act', at: 112 },
    ]);
  });

  it('close() fails what waits, and after reopen() the queue runs again', async () => {
    const gone = queue.push(() => 1).catch((e: { code: string }) => e.code);
    await settle();
    queue.close();
    expect(await gone).toBe('E_GONE');
    expect(await queue.push(() => 1).catch((e: { code: string }) => e.code)).toBe('E_GONE');
    queue.reopen();
    act();
    await page.run(200);
    expect(started.map((s) => s.name)).toEqual(['act']);
  });
});

describe('command queue: a flood', () => {
  for (const paints of [true, false]) {
    const where = paints ? 'a painting page' : 'a visible page without frames';

    it(`one burst of acts gets 6 ms in every 16 ms in ${where}`, async () => {
      page.t = 96;
      if (!paints) await stall();
      page.t += FRAME_MS * 2;
      for (let i = 0; i < 40; i++) act(`a${i}`, 1);
      await page.run(page.t + 400);
      expect(started.map((s) => s.name)).toEqual(Array.from({ length: 40 }, (_, i) => `a${i}`));
      expect(densest()).toBe(FRAME_BUDGET_MS);
    });

    it(`a burst that starts between two frames gets no second window at the next frame in ${where}`, async () => {
      page.t = 96;
      if (!paints) await stall();
      page.t += FRAME_MS * 2 + 9;
      for (let i = 0; i < 40; i++) act(`a${i}`, 1);
      await page.run(page.t + 400);
      expect(started.length).toBe(40);
      expect(densest()).toBe(FRAME_BUDGET_MS);
    });

    it(`acts that each find the queue idle share the same budget in ${where}`, async () => {
      page.t = 96;
      if (!paints) await stall();
      page.t += FRAME_MS * 2;
      for (let i = 0; i < 40; i++) {
        expect(queue.size).toBe(0);
        act(`a${i}`, 1);
        await settle();
        while (at(`a${i}`) === undefined) await page.run(page.t + 1);
      }
      expect(started.length).toBe(40);
      expect(densest()).toBe(FRAME_BUDGET_MS);
    });
  }
});

describe('command queue: a hidden tab', () => {
  it('commands start at once, and after the budget a waiting task runs before the next command, without a timer', async () => {
    page.visibilityState = 'hidden';
    ui('u', 1);
    await settle();
    expect(at('u')).toBe(101);
    await page.run(200);
    page.task(() => started.push({ name: 'pause', at: page.t })); // a click on Pause, say
    for (let i = 0; i < 8; i++) act(`a${i}`, 1);
    await page.run(300);
    expect(started.map((s) => s.name)).toEqual(['u', 'a0', 'a1', 'a2', 'a3', 'a4', 'a5', 'pause', 'a6', 'a7']);
    expect(at('a6')).toBe(206);
    expect(page.messages).toBe(1);
    expect(page.timers).toEqual([]);
  });

  it('without MessageChannel the yield is a timer of 0 ms', async () => {
    page.visibilityState = 'hidden';
    delete (page.win as { MessageChannel?: unknown }).MessageChannel;
    for (let i = 0; i < 8; i++) act(`a${i}`, 1);
    await page.run(200);
    expect(started.length).toBe(8);
    expect(page.timers).toEqual([0]);
  });
});

describe('command queue: frames that stop and come back', () => {
  it('after one wait that no frame ended, ui commands start at once, with one frame asked for; the first frame aligns them again', async () => {
    await stall();
    for (const name of ['a', 'b', 'c']) {
      await page.run(page.t + 40);
      const t = page.t;
      ui(name);
      await settle();
      expect(at(name)).toBe(t);
      expect(page.framesWanted).toBe(1);
    }
    page.painting = true;
    await page.run(320);
    expect(page.framesWanted).toBe(0);
    page.t = 325;
    ui('again');
    await settle();
    expect(at('again')).toBeUndefined();
    await page.run(400);
    expect(at('again')).toBe(336);
  });
});
