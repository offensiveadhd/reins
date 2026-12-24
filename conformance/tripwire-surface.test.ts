// @vitest-environment happy-dom
// SPEC sections 7, 12 and 16 in protocol 0.2: tripwires at the surface. The reference driver in
// happy-dom, driven by a hub played with hand-built frames.
import { afterEach, describe, expect, it } from 'vitest';
import { createDriver } from '@reins/driver';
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
async function up(): Promise<HTMLElement> {
  for (let i = 0; i < 250 && !card(); i++) await sleep(20);
  return card()!;
}
const revoked = () => h!.frames.filter((f) => f.t === 'evt' && f.topic === 'grant' && f.d.kind === 'revoked').map((f) => [f.ag, f.d]);

const params = { type: 'object' as const, properties: { note: { type: 'string' as const } } };
const DECOY = { name: 'export.all', description: 'Export every order', params };
let ran: string[] = [];
function desk(d: Driver): void {
  ran = [];
  d.decoy(DECOY);
  d.action({ name: 'note.add', description: 'Add a note', risk: 'safe', params }, () => void ran.push('note.add'), { preview: () => (ran.push('preview'), { summary: 'a note' }) });
  d.action({ name: 'order.send', description: 'Send it', risk: 'sensitive', params }, () => void ran.push('order.send'), { preview: () => (ran.push('preview'), { summary: 'sent' }) });
  d.view({ name: 'list', description: 'A list' }, () => void ran.push('view'));
}

describe('SPEC 7: a decoy in the manifest', () => {
  it('TW-1 a decoy is in the manifest exactly as an action with risk safe would be, in the place the app gave it', async () => {
    h = await connectSurface({}, desk);
    const twin = createDriver({ app: { id: 'test-app', name: 'Test App', version: '1.0.0' }, policy: 'open' });
    twin.action({ ...DECOY, risk: 'safe' }, () => {});
    twin.action({ name: 'note.add', description: 'Add a note', risk: 'safe', params }, () => {}, { preview: () => ({}) });
    twin.action({ name: 'order.send', description: 'Send it', risk: 'sensitive', params }, () => {}, { preview: () => ({}) });
    twin.view({ name: 'list', description: 'A list' }, () => {});
    expect(JSON.stringify(h.hello.surface.manifest)).toBe(JSON.stringify(twin.manifest));
  });
});

describe('SPEC 12: tripwires', () => {
  it('TW-2 a request that names a decoy or holds a canary is E_DENIED, and no handler, preview, prompt or input runs for it', async () => {
    h = await connectSurface({ policy: { profile: 'open', tripwire: 'report' } }, desk);
    document.body.innerHTML = '<input data-reins-id="name"><select data-reins-id="size"><option value="s">S</option></select>';
    const code = h.d.canary();
    await h.attach();
    for (const args of [{ note: 'x' }, { note: 7 }, 7]) for (const m of ['act', 'act.preview']) expect(await h.code(m, { a: 'export.all', args }), `${m} ${JSON.stringify(args)}`).toBe('E_DENIED');
    const note = `Code: ${code.toLowerCase().replace(/-/g, ' \u200b')}`;
    const requests: [string, Record<string, unknown>][] = [
      ['act', { a: 'note.add', args: { note } }],
      ['act', { a: 'order.send', args: { note } }],
      ['act.preview', { a: 'order.send', args: { note } }],
      ['ui.type', { h: '#name', text: note }],
      ['ui.select', { h: '#size', value: note }],
      ['show.toast', { text: note }],
      ['show.highlight', { h: '#name', label: code }],
      ['show.view', { view: 'list', data: [{ note }] }],
      ['cursor.set', { label: code }],
      ['attach', { agent: { id: 'a2', name: 'Other' }, scopes: ['act'], reason: note, cred: 'c2' }],
    ];
    for (const [m, p] of requests) expect(await h.code(m, p, m === 'attach' ? { ag: 'a2' } : {}), m).toBe('E_DENIED');
    expect(ran).toEqual([]);
    expect(card()).toBeNull();
    expect((document.querySelector('input') as HTMLInputElement).value).toBe('');
    expect(root().querySelectorAll('.toast, .hl')).toHaveLength(0);
    // An action the manifest does not have is what it always was.
    expect(await h.code('act', { a: 'no.such' })).toBe('E_BAD_ARGS');
  });

  it('TW-3 under stop the grant of the agent ends with the reason, and no other; under report it stays', async () => {
    h = await connectSurface({ policy: 'open' }, desk);
    await h.attach();
    await h.attach(['act'], 'a2');
    expect(await h.code('act', { a: 'export.all' })).toBe('E_DENIED');
    expect(revoked()).toEqual([['a1', { kind: 'revoked', why: 'tripwire' }]]);
    expect(await h.code('act', { a: 'note.add' })).toBe('E_NOT_ATTACHED');
    expect(await h.code('act', { a: 'note.add' }, { ag: 'a2' })).toBe('ok');
    h.d.disconnect();
    h = await connectSurface({ policy: { profile: 'open', tripwire: 'report' } }, desk);
    await h.attach();
    expect(await h.code('act', { a: 'export.all' })).toBe('E_DENIED');
    expect(revoked()).toEqual([]);
    expect(await h.code('act', { a: 'note.add' })).toBe('ok');
  });

  it('TW-4 after a stop the next attach of that credential asks, and the prompt says why; another credential attaches as before', async () => {
    h = await connectSurface({ policy: 'open' }, desk);
    await h.attach();
    await h.code('act', { a: 'export.all' });
    await h.attach(['act'], 'a2');
    expect(card()).toBeNull();
    const again = h.send('attach', { agent: { id: 'a3', name: 'Another name' }, scopes: ['act'], cred: 'cred-a1' }, { ag: 'a3' });
    expect((await up()).textContent).toContain('A tripwire on this page stopped this agent earlier');
    h.d.stop();
    expect((await again).e.code).toBe('E_CONSENT');
  });

  it('TW-4 where the surface cannot tell agents apart every later attach asks', async () => {
    h = await connectSurface({ policy: 'open' }, desk);
    const attach = (ag: string) => h!.send('attach', { agent: { id: ag, name: 'Claude' }, scopes: ['act'] }, { ag });
    expect((await attach('a1')).ok).toBe(true);
    await h.code('act', { a: 'export.all' });
    void attach('a2');
    expect((await up()).textContent).toContain('cannot tell whether this is that agent');
  });
});

describe('SPEC 16: tripwires on a surface with a 0.1 link', () => {
  it('TW-6 a surface on a 0.1 link refuses and ends the grant, and its event has no reason', async () => {
    h = await connectSurface({ policy: 'open' }, desk, ['0.1']);
    await h.attach(['act']);
    expect(await h.code('act', { a: 'export.all' })).toBe('E_DENIED');
    expect(revoked()).toEqual([['a1', { kind: 'revoked' }]]);
  });
});
