// @vitest-environment happy-dom
// SPEC sections 9 and 12 in protocol 0.2: `act.preview`, and "What the app says it will do".
// The reference driver in happy-dom, driven by a hub played with hand-built frames. The
// person is played as in waiting-surface.test.ts: through `shadowOf`, with events marked
// trusted.
import { afterEach, describe, expect, it } from 'vitest';
import type { Driver } from '@reins/driver';
import { shadowOf } from '../packages/driver/src/overlay.js';
import { connectSurface } from './lib/surface-hub.js';
import type { HubSide } from './lib/surface-hub.js';

let h: HubSide | undefined;
afterEach(() => {
  h?.d.disconnect();
  h = undefined;
  document.body.replaceChildren();
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const root = (): ShadowRoot => shadowOf(Array.from(document.querySelectorAll('*')).find((e) => shadowOf(e) !== undefined)!)!;
const card = () => root().querySelector('.card') as HTMLElement | null;
function press(el: Element): void {
  const ev = new MouseEvent('click', { bubbles: true });
  Object.defineProperty(ev, 'isTrusted', { value: true });
  el.dispatchEvent(ev);
}
const button = (text: string) => Array.from(card()!.querySelectorAll('button')).find((b) => b.textContent === text && !b.hidden)!;
/** Wait for a prompt to be up, at most 5 s. */
async function up(): Promise<HTMLElement> {
  for (let i = 0; i < 250 && !card(); i++) await sleep(20);
  return card()!;
}
/** Press a button that approves, once it has armed. */
async function approve(text = 'Allow'): Promise<void> {
  for (let i = 0; i < 250 && button(text).classList.contains('wait'); i++) await sleep(20);
  press(button(text));
}

let seats = 3;
let ran = 0;
function desk(d: Driver): void {
  seats = 3;
  ran = 0;
  const params = { type: 'object' as const, properties: { n: { type: 'integer' as const } } };
  const preview = ({ n = 1 }: { n?: number }) => {
    if (n === 0) throw new Error('internal detail');
    if (n > 50) return { summary: '' };
    return { summary: `Books ${n}`, changes: [{ label: 'Seats left', from: String(seats), to: String(seats - n) }] };
  };
  d.action({ name: 'seat.book', description: 'Book seats', risk: 'sensitive', params }, () => void ran++, { preview });
  d.action({ name: 'seat.wipe', description: 'Remove all seats', risk: 'dangerous', params }, () => void ran++, { preview });
  d.action({ name: 'seat.hold', description: 'Hold seats', risk: 'sensitive', params }, () => void ran++, { preview, previewFor: 'person' });
  d.action({ name: 'seat.list', description: 'List seats', risk: 'safe' }, () => void ran++);
}
const POLICY = { profile: 'open', consent: { remember: 'never' }, actions: { 'seat.wipe': 'deny' } } as const;

describe('SPEC 9: act.preview', () => {
  it('PV-1 act.preview answers what the call would change; the action does not run, no prompt shows, and the next act still asks', async () => {
    h = await connectSurface({ policy: POLICY }, desk);
    await h.attach();
    const r = await h.ok('act.preview', { a: 'seat.book', args: { n: 2 } });
    expect(r.preview).toEqual({ summary: 'Books 2', changes: [{ label: 'Seats left', from: '3', to: '1' }] });
    expect(r.rev).toBeTypeOf('number');
    expect([ran, card()]).toEqual([0, null]);
    const act = h.code('act', { a: 'seat.book', args: { n: 2 } });
    await up();
    press(button('Deny'));
    expect(await act).toBe('E_CONSENT');
    expect(ran).toBe(0);
  });

  it('PV-1 act.preview meets the checks of act: scope, action, schema, policy, Block, Pause, and an action without a preview for agents is E_BAD_ARGS', async () => {
    h = await connectSurface({ policy: POLICY }, desk);
    expect(await h.code('act.preview', { a: 'seat.book' })).toBe('E_NOT_ATTACHED');
    await h.attach(['observe'], 'a2');
    expect(await h.code('act.preview', { a: 'seat.book' }, { ag: 'a2' })).toBe('E_SCOPE');
    await h.attach();
    expect(await h.code('act.preview', { a: 'seat.none' })).toBe('E_BAD_ARGS');
    expect(await h.code('act.preview', { a: 'seat.book', args: { n: 'two' } })).toBe('E_BAD_ARGS');
    expect(await h.code('act.preview', { a: 'seat.list' })).toBe('E_BAD_ARGS');
    expect(await h.code('act.preview', { a: 'seat.hold' })).toBe('E_BAD_ARGS');
    expect(await h.code('act.preview', { a: 'seat.wipe' })).toBe('E_DENIED');
    h.d.pause();
    expect(await h.code('act.preview', { a: 'seat.book' })).toBe('E_PAUSED');
    h.d.resume();
    // The person blocks the action in the panel.
    press(root().querySelector('.pill .open')!);
    const block = Array.from(root().querySelectorAll('[data-k]')).find((e) => e.getAttribute('data-k') === 'rule:a1:seat.book:deny')!;
    press(block);
    expect(await h.code('act.preview', { a: 'seat.book' })).toBe('E_CONSENT');
    expect([ran, card()]).toEqual([0, null]);
  });
});

describe('SPEC 12: what the app says it will do', () => {
  it('PV-2 the prompt shows the preview below the arguments; a preview that fails refuses the request and shows no prompt', async () => {
    h = await connectSurface({ policy: POLICY }, desk);
    await h.attach();
    expect(await h.code('act', { a: 'seat.book', args: { n: 0 } })).toBe('E_INTERNAL');
    expect(await h.code('act', { a: 'seat.book', args: { n: 51 } })).toBe('E_INTERNAL');
    expect([ran, card()]).toEqual([0, null]);
    const act = h.code('act', { a: 'seat.hold', args: { n: 1 } });
    const text = (await up()).textContent!;
    expect(text).toContain('Seats left: 3 → 2');
    expect(text.indexOf('Books 1')).toBeGreaterThan(text.indexOf('"n": 1'));
    press(button('Deny'));
    expect(await act).toBe('E_CONSENT');
  });

  it('PV-3 an approved action runs when the preview is still the same, and is E_BUSY without running when it differs', async () => {
    h = await connectSurface({ policy: { ...POLICY, consent: { remember: 'session' } } }, desk);
    await h.attach();
    const changed = h.code('act', { a: 'seat.book', args: { n: 1 } });
    await up();
    seats = 2;
    await approve();
    expect(await changed).toBe('E_BUSY');
    expect(ran).toBe(0);
    // Nothing was remembered: the same request asks again.
    const same = h.code('act', { a: 'seat.book', args: { n: 1 } });
    expect((await up()).textContent).toContain('Seats left: 2 → 1');
    await approve();
    expect(await same).toBe('ok');
    expect(ran).toBe(1);
  }, 15_000);

  it('PV-3 an approval from the waiting list holds for the preview Review showed, and a difference uses it up', async () => {
    h = await connectSurface({ policy: POLICY }, desk);
    await h.ok('attach', { agent: { id: 'a1', name: 'Claude' }, scopes: ['observe', 'act'], levels: ['strict', 'ask'], decisions: { 'seat.book': 'allow' }, cred: 'c1', v: '0.2' }, { ag: 'a1' });
    const wait = async (n: number): Promise<string> => {
      const p = h!.send('act', { a: 'seat.book', args: { n } }, { ag: 'a1' });
      await up();
      press(button('Later'));
      return (await p).e.data.tk;
    };
    const review = async (): Promise<string> => {
      if ((root().querySelector('.panel') as HTMLElement).hidden) press(root().querySelector('.pill .open')!);
      press(Array.from(root().querySelectorAll('[data-k]')).find((e) => /^wait:\d+:review$/.test(e.getAttribute('data-k')!))!);
      const text = (await up()).textContent!;
      await approve();
      await sleep(50);
      return text;
    };
    const tk = await wait(1);
    seats = 9;
    expect(await review()).toContain('Seats left: 9 → 8');
    expect(await h.code('act', { a: 'seat.book', args: { n: 1 }, tk }, { ag: 'a1' })).toBe('ok');
    expect(ran).toBe(1);
    await sleep(2100);
    const tk2 = await wait(2);
    await review();
    seats = 5;
    expect(await h.code('act', { a: 'seat.book', args: { n: 2 }, tk: tk2 }, { ag: 'a1' })).toBe('E_BUSY');
    expect(ran).toBe(1);
    // The ticket names nothing any more: the request asks.
    const again = h.code('act', { a: 'seat.book', args: { n: 2 }, tk: tk2 }, { ag: 'a1' });
    await up();
    press(button('Deny'));
    expect(await again).toBe('E_CONSENT');
  }, 20_000);
});

describe('SPEC 16: a surface on a 0.1 link', () => {
  it('PV-5 a surface on a 0.1 link leaves the preview field out of its manifest and answers act.preview with E_UNKNOWN_METHOD', async () => {
    h = await connectSurface({ policy: POLICY }, desk, ['0.1']);
    expect(h.hello.surface.manifest.actions.some((a: object) => 'preview' in a)).toBe(false);
    await h.attach();
    expect(await h.code('act.preview', { a: 'seat.book' })).toBe('E_UNKNOWN_METHOD');
    h.d.disconnect();
    h = await connectSurface({ policy: POLICY }, desk);
    expect(h.hello.surface.manifest.actions.filter((a: { preview?: boolean }) => a.preview === true).map((a: { name: string }) => a.name)).toEqual(['seat.book', 'seat.wipe']);
  });
});
