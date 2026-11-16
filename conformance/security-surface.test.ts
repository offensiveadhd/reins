// @vitest-environment happy-dom
// SPEC section 14, the rules the surface (driver) carries: 6 to 12.
//
// Rules 10 and 11 concern the driver's overlay, which lives in a closed shadow root that
// page script cannot reach. These tests open it through `shadowOf`, a test hook of the
// reference driver (packages/driver/src/overlay.ts); another implementation needs its
// own way to inspect its overlay.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { shadowOf } from '../packages/driver/src/overlay.js';
import { connectSurface } from './lib/surface-hub.js';
import type { HubSide } from './lib/surface-hub.js';

let h: HubSide | undefined;
afterEach(() => {
  h?.d.disconnect();
  h = undefined;
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function overlayRoot(): { host: Element; root: ShadowRoot } {
  const host = Array.from(document.querySelectorAll('*')).find((e) => shadowOf(e) !== undefined);
  if (!host) throw new Error('no overlay host');
  return { host, root: shadowOf(host)! };
}

describe('SPEC 14: security requirements (surface)', () => {
  it('S14.6 the surface applies its own policy even when the hub forwards without c:1', async () => {
    let ran = false;
    h = await connectSurface({ policy: 'guarded', consent: async () => true }, (d) =>
      d.action({ name: 'admin.wipe', description: 'Wipe', risk: 'dangerous' }, () => {
        ran = true;
      }),
    );
    await h.attach(['act']);
    expect(await h.code('act', { a: 'admin.wipe' })).toBe('E_DENIED');
    expect(ran).toBe(false);
  });

  it('S14.7 arguments are validated against the schema before the handler runs; undeclared properties are rejected', async () => {
    const calls: unknown[] = [];
    h = await connectSurface({}, (d) =>
      d.action({ name: 'note.add', description: 'Add', risk: 'safe', params: { type: 'object', properties: { text: { type: 'string', maxLength: 10 } }, required: ['text'] } }, (a) => void calls.push(a)),
    );
    await h.attach(['act']);
    for (const args of [{ text: 'ok', extra: true }, { text: 'x'.repeat(11) }, {}, { text: 5 }, ['text'], 'text']) {
      expect(await h.code('act', { a: 'note.add', args: args as any }), JSON.stringify(args)).toBe('E_BAD_ARGS');
    }
    expect(calls).toEqual([]);
  });

  it('S14.8 agent text, toasts and colours never become markup, code or style', async () => {
    (window as any).__pwned = false;
    h = await connectSurface();
    await h.attach();
    const payload = '<img src=x onerror="window.__pwned=true"><script>window.__pwned=true</script><b>bold</b>';
    await h.ok('show.toast', { text: payload });
    const { root } = overlayRoot();
    expect(root.querySelector('img, script, b')).toBeNull();
    expect(root.textContent).toContain('<img src=x');
    expect(document.querySelector('img, script')).toBeNull();
    expect(await h.code('cursor.set', { color: 'red;background:url(javascript:alert(1))' })).toBe('E_BAD_ARGS');
    expect(await h.code('cursor.set', { label: '<b>x</b>' })).toBe('ok');
    expect(root.querySelector('b')).toBeNull();
    expect((window as any).__pwned).toBe(false);
  });

  it('S14.9 private fields are never read and, by default, never written', async () => {
    document.body.innerHTML = '<label>Password <input type="password" data-reins-id="pw" value="hunter2"></label><input aria-label="otp" autocomplete="one-time-code" data-reins-id="otp" value="9911">';
    h = await connectSurface();
    await h.attach();
    const seen = JSON.stringify([await h.ok('observe'), await h.ok('read'), await h.send('read', { h: '#pw' })]);
    expect(seen).not.toMatch(/hunter2|9911/);
    for (const [m, p] of [
      ['ui.type', { h: '#pw', text: 'x' }],
      ['ui.click', { h: '#pw' }],
      ['ui.key', { key: 'Backspace', h: '#otp' }],
      ['ui.type', { h: '#otp', text: '0000' }],
    ] as const) {
      expect(await h.code(m, p), m).toBe('E_DENIED');
    }
    expect((document.querySelector('[data-reins-id="otp"]') as HTMLInputElement).value).toBe('9911');
    h.d.disconnect();
    h = await connectSurface({ policy: { profile: 'open', privateInput: true } });
    await h.attach();
    expect(await h.code('ui.type', { h: '#otp', text: '0000', clear: true })).toBe('ok');
    expect((document.querySelector('[data-reins-id="otp"]') as HTMLInputElement).value).toBe('0000');
  });

  it('S14.9 commands that would change a private control they do not target are refused: clear on an editable holding one, a radio of its group, a form reset', async () => {
    document.body.innerHTML =
      '<div contenteditable="true" data-reins-id="ed" aria-label="notes">x <input type="password" value="hunter2"></div>' +
      '<form><input type="radio" name="r" value="a" data-reins-id="r1" aria-label="A"><span data-reins="private"><input type="radio" name="r" value="b" checked></span></form>' +
      '<form><input type="password" value="hunter2"><button type="reset" data-reins-id="rs">Reset</button></form>';
    h = await connectSurface();
    await h.attach();
    expect(await h.code('ui.type', { h: '#ed', text: 'y', clear: true })).toBe('E_DENIED');
    expect(await h.code('ui.click', { h: '#r1' })).toBe('E_DENIED');
    expect(await h.code('ui.click', { h: '#rs' })).toBe('E_DENIED');
    expect((document.querySelector('input[value="b"]') as HTMLInputElement).checked).toBe(true);
  });

  it('S14.9 a text field swapped in for a private one stays private', async () => {
    document.body.innerHTML = '<form><input type="password" id="pw" name="pw" aria-label="Password" data-reins-id="pw" value="hunter2"></form>';
    h = await connectSurface();
    await h.attach();
    await h.ok('observe');
    const shown = document.createElement('input');
    shown.type = 'text';
    shown.id = 'pw';
    shown.name = 'pw';
    shown.setAttribute('aria-label', 'Password');
    shown.setAttribute('data-reins-id', 'pw');
    shown.value = 'hunter2';
    document.querySelector('#pw')!.replaceWith(shown);
    const o = await h.ok('observe');
    const n = (o.nodes as any[]).find((x) => x.id === 'pw');
    expect(n.st).toContain('private');
    expect(n.val).toBeUndefined();
    expect(JSON.stringify(o)).not.toContain('hunter2');
    expect(await h.code('ui.type', { h: '#pw', text: 'x' })).toBe('E_DENIED');
  });

  it('S14.9 private text never names another node, and a node in a private subtree is named only by data-reins-label', async () => {
    document.body.innerHTML =
      '<span id="secret" data-reins="private">hunter2</span><button aria-labelledby="secret" data-reins-id="b1">Go</button>' +
      '<div data-reins="private"><button data-reins-id="b2">hunter2</button><button data-reins-id="b3" data-reins-label="Reveal">hunter2</button></div>';
    h = await connectSurface();
    await h.attach();
    const o = await h.ok('observe');
    expect(JSON.stringify(o)).not.toContain('hunter2');
    expect((o.nodes as any[]).find((x) => x.id === 'b3').name).toBe('Reveal');
  });

  it('S14.10 the consent card sits in a closed shadow root and ignores untrusted clicks', async () => {
    h = await connectSurface({ policy: 'guarded' });
    const attach = h.code('attach', { agent: { id: 'a1', name: 'Claude' }, scopes: ['observe'] });
    let allow: HTMLElement | undefined;
    await vi.waitFor(() => {
      const { host, root } = overlayRoot();
      expect((host as HTMLElement).shadowRoot).toBeNull();
      allow = Array.from(root.querySelectorAll('button')).find((b) => b.textContent === 'Allow') as HTMLElement | undefined;
      expect(allow).toBeDefined();
    });
    // Wait out the 500 ms arming time, then click from script: an untrusted event.
    await new Promise((r) => setTimeout(r, 700));
    allow!.click();
    allow!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 100));
    expect(h.d.status).not.toBe('controlled');
    h.d.stop();
    expect(await attach).toBe('E_CONSENT');
  });

  it('S14.11 while an agent is attached an indicator names it, and Stop works without the hub', async () => {
    h = await connectSurface();
    await h.attach(['observe', 'show'], 'a1', { name: 'Helper Bot' });
    await vi.waitFor(() => expect(overlayRoot().root.textContent).toContain('Helper Bot'));
    const buttons = Array.from(overlayRoot().root.querySelectorAll('button')).map((b) => b.textContent);
    expect(buttons).toEqual(expect.arrayContaining(['Pause', 'Stop']));
    // The hub here never acts on the revocation; the surface refuses on its own.
    h.d.stop();
    expect(await h.code('show.toast', { text: 'still here?' })).toBe('E_NOT_ATTACHED');
    expect(await h.code('observe')).toBe('E_NOT_ATTACHED');
  });

  it('S14.11 Pause holds page-changing commands without the hub', async () => {
    h = await connectSurface();
    await h.attach();
    h.d.pause();
    expect(await h.code('show.toast', { text: 'x' })).toBe('E_PAUSED');
    expect((await h.ok('observe')).paused).toBe(true);
  });

  it('S14.12 handler failures carry no internals and observations are size-bounded', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    document.body.innerHTML = Array.from({ length: 4000 }, (_, i) => `<button aria-label="${'b'.repeat(150)}${i}">x</button>`).join('');
    h = await connectSurface({}, (d) =>
      d.action({ name: 'fail', description: 'f', risk: 'safe' }, () => {
        throw new TypeError(`Cannot read properties of undefined at C:\\app\\src\\cart.ts:12 ${'x'.repeat(500)}`);
      }),
    );
    await h.attach();
    const err = (await h.send('act', { a: 'fail' })).e;
    expect(err.code).toBe('E_INTERNAL');
    expect(err.msg).not.toMatch(/cart\.ts|C:\\|Cannot read/);
    const res = await h.send('observe');
    expect(new TextEncoder().encode(JSON.stringify(res)).length).toBeLessThanOrEqual(256 * 1024);
  });
});
