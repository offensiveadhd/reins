// The attention signal of an app built with @reins/electron: the page reports two numbers,
// the main process flashes the window's taskbar button and counts on the app's icon while
// the window is not in front. Electron is played by the stand-ins of the conformance suite.
import { afterEach, describe, expect, it } from 'vitest';
import type { Link } from '@reins/core';
import { FakeBrowserWindow, FakeChannelMain, FakeContents, FakeFrame, FakeIpcMain, FakeRenderer } from '../../../conformance/lib/electron.js';
import { ATTENTION_MAX, exposeReins } from '../src/bridge.js';
import type { ReinsElectronBridge } from '../src/bridge.js';
import { ATTENTION_SETTLE_MS, reinsMain } from '../src/main.js';
import type { AttentionOptions } from '../src/main.js';
import { electronAttention, electronLink } from '../src/renderer.js';

const tick = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** Long enough for counts that went to zero to count as over. */
const settled = (): Promise<void> => tick(ATTENTION_SETTLE_MS + 80);
const closers: (() => void)[] = [];
afterEach(() => {
  for (const c of closers.splice(0)) c();
});

/** A window that says whether it is in front, and keeps what was asked of its taskbar button. */
class Win extends FakeBrowserWindow {
  focused = false;
  flashes: boolean[] = [];
  isFocused(): boolean {
    return this.focused;
  }
  isDestroyed(): boolean {
    return false;
  }
  flashFrame(flag: boolean): void {
    this.flashes.push(flag);
  }
  /** The person comes to the window. */
  focus(): void {
    this.focused = true;
    this.emit('focus');
  }
}

function app(attention: boolean | AttentionOptions | undefined) {
  const ipcMain = new FakeIpcMain();
  const accepted: Link[] = [];
  const badges: number[] = [];
  const bounces: string[] = [];
  const electronApp = { setBadgeCount: (n: number) => (badges.push(n), true), dock: { bounce: (type?: string) => (bounces.push(type ?? ''), 1) } };
  const main = reinsMain({
    ipcMain,
    MessageChannelMain: FakeChannelMain,
    accept: (link) => void accepted.push(link),
    ...(attention !== undefined && { attention: attention === true ? { app: electronApp } : attention }),
  });
  closers.push(() => main.close());
  /** A window showing the app's page, with the preload run in its top frame; registered and linked unless told otherwise. */
  const open = async (o: { register?: boolean; link?: boolean } = {}) => {
    const frame = new FakeFrame('app://notes/index.html', 'app://notes');
    const contents = new FakeContents(frame);
    const renderer = new FakeRenderer(contents, frame, ipcMain);
    exposeReins(renderer.electron, renderer.window as never);
    const window = new Win(contents);
    if (o.register !== false) main.allow(window);
    if (o.register !== false && o.link !== false) await electronLink({ window: renderer.window as never, timeoutMs: 500 });
    const bridge = renderer.window['reinsElectron'] as ReinsElectronBridge;
    /** What the page's driver reports. */
    const report = async (asking: unknown, waiting: unknown) => {
      bridge.attention!(asking as number, waiting as number);
      await tick();
    };
    return { window, contents, frame, renderer, bridge, report };
  };
  return { ipcMain, main, open, badges, bounces };
}

describe('attention: a request waits in a window the person is not looking at', () => {
  it('flashes the taskbar button once and counts on the icon while something asks or waits, and stops when nothing does', async () => {
    const a = app(true);
    const w = await a.open();
    // A card comes up.
    await w.report(1, 0);
    expect(w.window.flashes).toEqual([true]);
    expect(a.badges.at(-1)).toBe(1);
    expect(a.bounces).toEqual(['informational']);
    // Nobody answers: it goes to the waiting list. For an instant the page counts neither;
    // it is the same stretch, and the button is let be.
    await w.report(0, 0);
    await w.report(0, 1);
    await settled();
    expect(w.window.flashes).toEqual([true]);
    expect(a.bounces).toEqual(['informational']);
    // A second request waits too: the count follows, the button is flashing already.
    await w.report(0, 2);
    expect(w.window.flashes).toEqual([true]);
    expect(a.badges.at(-1)).toBe(2);
    // Both are answered.
    await w.report(0, 0);
    await settled();
    expect(w.window.flashes).toEqual([true, false]);
    expect(a.badges.at(-1)).toBe(0);
  });

  it('does nothing for a window that is in front, and stops as soon as the person comes to the window', async () => {
    const a = app(true);
    const w = await a.open();
    w.window.focused = true;
    await w.report(1, 0);
    expect(w.window.flashes).toEqual([]);
    expect(a.badges.every((n) => n === 0)).toBe(true);

    // They go elsewhere, and another request comes up.
    w.window.focused = false;
    await w.report(1, 1);
    expect(w.window.flashes).toEqual([true]);
    expect(a.badges.at(-1)).toBe(2);
    // Back at the window: the flashing stops and the count is cleared, though the requests still wait.
    w.window.focus();
    expect(w.window.flashes).toEqual([true, false]);
    expect(a.badges.at(-1)).toBe(0);
    // Nothing new happens while they look: nothing starts again.
    await w.report(1, 1);
    expect(w.window.flashes).toEqual([true, false]);
  });

  it('never asks the window for the focus: the only things it calls are flashFrame, the badge and one bounce of the dock icon', async () => {
    const a = app(true);
    const w = await a.open();
    const called: string[] = [];
    const proxy = new Proxy(w.window, {
      get(target, name, receiver) {
        const v = Reflect.get(target, name, receiver);
        if (typeof v === 'function' && typeof name === 'string') called.push(name);
        return v;
      },
    });
    // The same registration through an object that records every method the library touches.
    a.main.allow(proxy);
    await electronLink({ window: w.renderer.window as never, timeoutMs: 500 });
    called.length = 0;
    await w.report(1, 0);
    await w.report(0, 0);
    await settled();
    expect([...new Set(called)].sort()).toEqual(['flashFrame', 'isDestroyed', 'isFocused', 'on']);
  });

  it('takes two small numbers from the top page of a registered window that holds a link, and from nobody else', async () => {
    const a = app(true);
    const w = await a.open();
    // What is not a count is no count.
    for (const bad of ['1', 1.5, -1, null, undefined, {}, Number.NaN]) await w.report(bad, bad);
    expect(w.window.flashes).toEqual([]);
    // A huge number is capped where it is sent and where it is taken.
    await w.report(1e9, 0);
    expect(a.badges.at(-1)).toBe(ATTENTION_MAX);
    await w.report(0, 0);
    await settled();

    // A window that was never registered, and one that is registered and has no link.
    const stranger = await a.open({ register: false });
    await stranger.report(3, 3);
    const unlinked = await a.open({ link: false });
    await unlinked.report(3, 3);
    expect(stranger.window.flashes).toEqual([]);
    expect(unlinked.window.flashes).toEqual([]);
    expect(a.badges.at(-1)).toBe(0);

    // A frame inside the registered page.
    const inner = new FakeFrame('app://notes/frame.html', 'app://notes', w.frame);
    a.ipcMain.emit('reins:attention', { sender: w.contents, senderFrame: inner }, { asking: 2, waiting: 0 });
    await tick();
    expect(w.window.flashes).toEqual([true, false]);
    expect(a.badges.at(-1)).toBe(0);
  });

  it('forgets what waited in a page whose link ends, and is off unless the app turns it on', async () => {
    const a = app(true);
    const w = await a.open();
    await w.report(0, 1);
    expect(a.badges.at(-1)).toBe(1);
    // The window goes away.
    w.contents.destroy();
    expect(a.badges.at(-1)).toBe(0);
    expect(w.window.flashes).toEqual([true, false]);

    const off = app(undefined);
    const quiet = await off.open();
    await quiet.report(1, 1);
    expect(quiet.window.flashes).toEqual([]);
    expect(off.ipcMain.listenerCount('reins:attention')).toBe(0);

    // Flashing can be left out and the badge kept.
    const badgeOnly = app({ flash: false, app: { setBadgeCount: () => true } });
    const b = await badgeOnly.open();
    await b.report(1, 0);
    expect(b.window.flashes).toEqual([]);
  });

  it('in the page, electronAttention passes the driver\'s counts on and nothing else, and takes them back when it stops', async () => {
    const a = app(true);
    const w = await a.open();
    let listener: ((n: { asking: number; waiting: number }) => void) | undefined;
    const driver = { on: (_e: 'attention', fn: (n: { asking: number; waiting: number }) => void) => ((listener = fn), () => (listener = undefined)) };
    const stop = electronAttention(driver, { window: w.renderer.window as never });
    listener!({ asking: 0, waiting: 1, ...({ text: 'an agent wrote this' } as object) });
    await tick();
    expect(w.window.flashes).toEqual([true]);
    expect(a.badges.at(-1)).toBe(1);
    stop();
    await settled();
    expect(listener).toBeUndefined();
    expect(w.window.flashes).toEqual([true, false]);
    // A window whose preload is older has no such function: nothing happens, and nothing throws.
    expect(() => electronAttention(driver, { window: { reinsElectron: { connect() {} } } as never })()).not.toThrow();
  });
});
