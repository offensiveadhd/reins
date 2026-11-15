// @vitest-environment happy-dom
// Regression tests for the driver security review (findings 1 to 12). D1 to D7 are the
// reviewer's proofs, ported to assert the secure behaviour.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_LIMITS, encodePointer, linkPair } from '@reins/core';
import type { Observation } from '@reins/core';
import { createDriver } from '../src/index.js';
import type { ConsentRequest } from '../src/index.js';
import { renderArgs } from '../src/overlay.js';
import { TEST_KEY, code, connectDriver, connectVerified, overlay, sleep, trusted } from './fake-hub.js';
import type { FakeHub } from './fake-hub.js';

let h: FakeHub | undefined;
afterEach(() => {
  h?.d.disconnect();
  h = undefined;
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const node = (o: Observation, id: string) => o.nodes!.find((n) => n.id === id)!;
const card = () => overlay().root.querySelector('.card') as HTMLElement | null;
const allowBtn = () => Array.from(card()!.querySelectorAll('button')).find((b) => b.textContent === 'Allow')!;
const press = (b: HTMLElement) => b.dispatchEvent(trusted(new MouseEvent('click', { bubbles: true })));

describe('1. the consent card lists every argument (D1)', () => {
  const pay = { type: 'object', properties: { memo: { type: 'string' }, to: { type: 'string' }, amount: { type: 'number' } }, required: ['to', 'amount'] } as any;

  it('a long filler value first does not hide the keys after it; the handler gets what was shown', async () => {
    const got: any[] = [];
    h = await connectVerified({ policy: 'open' }, (d) => d.action({ name: 'pay.send', description: 'Send a payment', risk: 'sensitive', params: pay }, (args) => void got.push(args)));
    await h.attach(['act']);
    const args = { memo: 'Monthly rent, as agreed. ' + ' '.repeat(1600), to: 'ATTACKER-IBAN', amount: 9_999_999 };
    const p = h.req('act', { a: 'pay.send', args });
    await sleep(80);
    const shown = card()!.textContent!;
    expect(shown).toContain('Monthly rent');
    expect(shown).toContain('"to": "ATTACKER-IBAN"');
    expect(shown).toContain('"amount": 9999999');
    expect(shown).toContain('(+1425 more characters)');
    await sleep(500);
    press(allowBtn());
    await p;
    expect(got).toEqual([args]);
  });

  it('refuses with E_TOO_LARGE, without a prompt, when the full listing does not fit', async () => {
    const ran = vi.fn();
    const deep = { type: 'object', properties: { a: { type: 'object', properties: { b: { type: 'object', properties: { c: { type: 'object', properties: { d: { type: 'object', properties: { e: { type: 'string' } } } } } } } } } } } as any;
    h = await connectVerified({ policy: 'open' }, (d) =>
      d
        .action({ name: 'list.send', description: 'Send a list', risk: 'sensitive', params: { type: 'object', properties: { list: { type: 'array', items: { type: 'string' } } } } as any }, ran)
        .action({ name: 'deep.send', description: 'Send nested', risk: 'sensitive', params: deep }, ran),
    );
    await h.attach(['act']);
    const many = Array.from({ length: 40 }, (_, i) => `v${i}`);
    expect(await code(h.req('act', { a: 'list.send', args: { list: many } }))).toBe('E_TOO_LARGE'); // 41 entries
    const err = await h.req('act', { a: 'list.send', args: { list: Array.from({ length: 30 }, () => 'x'.repeat(300)) } }).catch((e) => e);
    expect([err.code, err.message]).toEqual(['E_TOO_LARGE', 'the arguments are too large to show for confirmation']);
    expect(await code(h.req('act', { a: 'deep.send', args: { a: { b: { c: { d: { e: 'x' } } } } } }))).toBe('E_TOO_LARGE');
    expect(card()).toBeNull();
    expect(ran).not.toHaveBeenCalled();
  });

  it('renderArgs: every key, per-value markers, escaped invisible characters, limits', () => {
    expect(renderArgs({ a: 'x'.repeat(205), b: [1, true, null], c: {} })).toBe('{\n  "a": "' + 'x'.repeat(200) + '" … (+5 more characters),\n  "b": [\n    1,\n    true,\n    null\n  ],\n  "c": {}\n}');
    expect(renderArgs({ to: 'abc‮def​' })).toBe('{\n  "to": "abc\\u202edef\\u200b"\n}');
    expect(renderArgs({ a: { b: { c: { d: 1 } } } })).not.toBeNull();
    expect(renderArgs({ a: { b: { c: { d: { e: 1 } } } } })).toBeNull();
    expect(renderArgs(Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, i])))).not.toBeNull();
    expect(renderArgs(Object.fromEntries(Array.from({ length: 41 }, (_, i) => [`k${i}`, i])))).toBeNull();
  });
});

describe('2. an unverified hub never attaches silently (D7)', () => {
  it('kiosk without a key refuses to dial; with a key or an app-built link it works', async () => {
    expect(() => createDriver({ app: { id: 'k', name: 'K' }, policy: 'kiosk' })).toThrow(/kiosk profile needs options\.key/);
    expect(() => createDriver({ app: { id: 'k', name: 'K' }, policy: { profile: 'kiosk', attach: 'allow' }, key: '' })).toThrow(/kiosk/);
    expect(() => createDriver({ app: { id: 'k', name: 'K' }, policy: 'kiosk', key: TEST_KEY })).not.toThrow();
    const [, surf] = linkPair();
    expect(() => createDriver({ app: { id: 'k', name: 'K' }, policy: 'kiosk', link: surf })).not.toThrow();
    // The proof as written: a keyless kiosk driver cannot be built at all.
    expect(await code(connectDriver({ policy: 'kiosk' }))).toBe('E_BAD_ARGS');
  });

  it('a verified kiosk still attaches without a prompt', async () => {
    let ran = 0;
    h = await connectVerified({ policy: 'kiosk' }, (d) => d.action({ name: 'cart.clear', description: 'Empty the order', risk: 'safe' }, () => void ran++));
    expect(h.d.hubVerified).toBe(true);
    expect((await h.attach(['observe', 'act', 'show'])).scopes).toEqual(['observe', 'act', 'show']);
    await h.req('act', { a: 'cart.clear' });
    expect(ran).toBe(1);
  });

  it('an app-built link counts as verified', async () => {
    const [hubLink, surfLink] = linkPair();
    const d = createDriver({ app: { id: 'x', name: 'X' }, link: surfLink, policy: 'open' });
    const connected = d.connect();
    const hello = new Promise<void>((res) => (hubLink.onmessage = (x) => JSON.parse(x as string).t === 'hello' && res()));
    hubLink.send(JSON.stringify({ t: 'challenge', v: ['0.1'], nonce: 'n'.repeat(43), hub: { name: 'h', ver: '0' } }));
    await hello;
    hubLink.onmessage = null;
    hubLink.send(JSON.stringify({ t: 'welcome', v: '0.1', session: 's1', role: 'surface', limits: DEFAULT_LIMITS }));
    await connected;
    expect(d.hubVerified).toBe(true);
    d.disconnect();
  });

  it('open policy without a key: attach is confirmed on a card that says the hub is unverified', async () => {
    h = await connectDriver({ policy: 'open' }, undefined, { autoAllow: false });
    expect(h.d.hubVerified).toBe(false);
    const p = code(h.attach(['observe']));
    await sleep(30);
    expect(card()!.textContent).toContain('Unverified hub');
    expect(card()!.querySelector('.warn')).toBeTruthy();
    await sleep(500);
    press(allowBtn());
    expect(await p).toBe('ok');
    const flag = overlay().root.querySelector('.pill .flag') as HTMLElement;
    expect(flag.hidden).toBe(false);
    expect(flag.textContent).toBe('Unverified hub');
  });

  it('a custom consent handler is asked and told the hub is unverified', async () => {
    const seen: ConsentRequest[] = [];
    h = await connectDriver({ policy: 'open', consent: async (r) => (seen.push(r), true) });
    await h.attach(['observe']);
    expect(seen).toEqual([{ kind: 'attach', agent: { id: 'a1', name: 'Claude' }, scopes: ['observe'], reason: 'help with the order', hubVerified: false }]);
  });

  it('a verified hub shows no unverified mark', async () => {
    h = await connectVerified({ policy: 'open' });
    await h.attach(['observe']);
    expect((overlay().root.querySelector('.pill .flag') as HTMLElement).hidden).toBe(true);
  });
});

describe('3. privacy is sticky (D2)', () => {
  it('a password shown by the page\'s own toggle stays private', async () => {
    document.body.innerHTML = '<input id="pw" data-reins-id="pw" type="password" value="hunter2-secret"><button data-reins-id="eye">Show</button>';
    const pw = document.getElementById('pw') as HTMLInputElement;
    document.querySelector('button')!.addEventListener('click', () => (pw.type = pw.type === 'password' ? 'text' : 'password'));
    h = await connectVerified({ policy: 'open' });
    await h.attach(['observe', 'ui']);
    expect(node(await h.req<Observation>('observe'), 'pw').st).toContain('private');
    await h.req('ui.click', { h: '#eye' });
    expect(pw.type).toBe('text');
    const after = node(await h.req<Observation>('observe'), 'pw');
    expect(after.val).toBeUndefined();
    expect(after.st).toContain('private');
    expect(await code(h.req('ui.type', { h: '#pw', text: 'x' }))).toBe('E_DENIED');
  });

  it('an element that was private before the agent ever looked stays private', async () => {
    document.body.innerHTML = '<input data-reins-id="pw" type="password" value="s3cret"><div data-reins="private" data-reins-id="card">Card 4242</div>';
    h = await connectVerified({ policy: 'open' });
    await h.attach(['observe']);
    const pw = document.querySelector('input')!;
    pw.type = 'text';
    document.querySelector('div')!.removeAttribute('data-reins');
    await sleep(5);
    expect(node(await h.req<Observation>('observe'), 'pw').val).toBeUndefined();
    expect((await h.req<{ text: string }>('read', {})).text).not.toContain('4242');
  });

  it('a field added later and flipped before anything observed it stays private', async () => {
    h = await connectVerified({ policy: 'open' });
    await h.attach(['observe']);
    const pw = Object.assign(document.createElement('input'), { type: 'password', value: 'late-secret' });
    pw.setAttribute('data-reins-id', 'late');
    document.body.append(pw);
    pw.type = 'text';
    await sleep(5);
    expect(node(await h.req<Observation>('observe'), 'late').val).toBeUndefined();
  });
});

describe('4. consent prompts are bounded', () => {
  it('one pending prompt per agent, four in total; more are E_BUSY', async () => {
    h = await connectVerified({ policy: { profile: 'guarded', consent: { timeoutMs: 5000 } } });
    const first = code(h.attach(['observe'], 'a1'));
    await sleep(10);
    expect(await code(h.attach(['observe'], 'a1'))).toBe('E_BUSY');
    const more = ['a2', 'a3', 'a4'].map((ag) => code(h!.attach(['observe'], ag, ag)));
    await sleep(10);
    expect(await code(h.attach(['observe'], 'a5', 'a5'))).toBe('E_BUSY');
    expect(overlay().root.querySelectorAll('.card').length).toBe(1);
    h.d.disconnect();
    expect(await first).toBe('E_GONE');
    expect(await Promise.all(more)).toEqual(['E_GONE', 'E_GONE', 'E_GONE']);
    h = undefined;
  });

  it('an agent with an action prompt pending cannot queue another', async () => {
    h = await connectVerified({ policy: { profile: 'open', consent: { timeoutMs: 5000 } } }, (d) => d.action({ name: 'order.submit', description: 'Place the order', risk: 'sensitive' }, () => 1));
    await h.attach(['act']);
    const p = code(h.req('act', { a: 'order.submit' }));
    await sleep(10);
    expect(await code(h.req('act', { a: 'order.submit' }))).toBe('E_BUSY');
    h.d.stop();
    expect(await p).toBe('E_NOT_ATTACHED');
    expect(card()).toBeNull();
  });
});

describe('5. Stop and Pause hold a command that is already waiting (D6)', () => {
  for (const what of ['stop', 'pause'] as const) {
    it(`${what}() during the glide: no click, and the agent is told`, async () => {
      document.body.innerHTML = '<button data-reins-id="buy">Buy now</button>';
      let clicks = 0;
      document.querySelector('button')!.addEventListener('click', () => clicks++);
      h = await connectVerified({ policy: 'open' });
      await h.attach(['ui', 'cursor']);
      await h.req('cursor.set', { visible: true });
      await h.req('cursor.move', { to: { x: 900, y: 700 }, ms: 10 });
      const p = code(h.req('ui.click', { h: '#buy' }));
      await sleep(60); // the cursor is on its way
      expect(clicks).toBe(0);
      h.d[what]();
      expect(await p).toBe(what === 'stop' ? 'E_NOT_ATTACHED' : 'E_PAUSED');
      await sleep(400);
      expect(clicks).toBe(0);
    });
  }

  it('human input during the glide makes the command wait for the person again', async () => {
    document.body.innerHTML = '<button data-reins-id="buy">Buy now</button>';
    let clickedAt = 0;
    document.querySelector('button')!.addEventListener('click', () => (clickedAt = Date.now()));
    h = await connectVerified({ policy: { profile: 'open', human: { yieldMs: 300 } } });
    await h.attach(['ui', 'cursor']);
    await h.req('cursor.set', { visible: true });
    await h.req('cursor.move', { to: { x: 900, y: 700 }, ms: 10 });
    const p = h.req('ui.click', { h: '#buy' });
    await sleep(60);
    const touched = Date.now();
    document.body.dispatchEvent(trusted(new KeyboardEvent('keydown', { bubbles: true })));
    await p;
    expect(clickedAt - touched).toBeGreaterThanOrEqual(280);
  });

  it('a confirmed action does not run if Pause came while the prompt was up', async () => {
    const ran = vi.fn();
    h = await connectVerified({ policy: 'open' }, (d) => d.action({ name: 'order.submit', description: 'Place the order', risk: 'sensitive' }, ran));
    await h.attach(['act']);
    const p = code(h.req('act', { a: 'order.submit' }));
    await sleep(20);
    h.d.pause();
    await sleep(500);
    press(allowBtn());
    expect(await p).toBe('E_PAUSED');
    expect(ran).not.toHaveBeenCalled();
  });
});

describe('6. private controls cannot be changed and do not leak state (D3)', () => {
  const PAGE =
    '<div data-reins="private"><input type="checkbox" data-reins-id="hiv"><input type="radio" name="r" data-reins-id="r2" checked></div>' +
    '<label data-reins-id="lbl" for="secret-box">Consent</label><input id="secret-box" type="checkbox" autocomplete="cc-number" data-reins-id="box">' +
    '<select data-reins-id="exp" autocomplete="cc-exp-month"><option value="01">01</option><option value="02">02</option></select>' +
    '<div data-reins="private"><div data-reins-id="pane" tabindex="0">Scroll me</div></div>';

  it('every input command refuses a private target', async () => {
    document.body.innerHTML = PAGE;
    h = await connectVerified({ policy: 'open' });
    await h.attach(['observe', 'ui']);
    const sel = document.querySelector('select') as HTMLSelectElement;
    expect(await code(h.req('ui.select', { h: '#exp', value: '02' }))).toBe('E_DENIED');
    for (const key of ['ArrowDown', 'ArrowUp', 'End', 'Enter', 'Space', 'Tab', 'Escape']) expect(await code(h.req('ui.key', { key, h: '#exp' }))).toBe('E_DENIED');
    sel.focus();
    expect(await code(h.req('ui.key', { key: 'ArrowDown' }))).toBe('E_DENIED');
    expect(sel.value).toBe('01');
    expect(await code(h.req('ui.click', { h: '#hiv' }))).toBe('E_DENIED');
    expect(await code(h.req('ui.click', { h: '#lbl' }))).toBe('E_DENIED'); // a label forwards the click
    expect((document.querySelector('input[type=checkbox]') as HTMLInputElement).checked).toBe(false);
    expect(await code(h.req('ui.scroll', { h: '#pane', dy: 100 }))).toBe('E_DENIED');
  });

  it('private nodes report only private, disabled and focused', async () => {
    document.body.innerHTML = PAGE;
    h = await connectVerified({ policy: 'open' });
    await h.attach(['observe', 'ui']);
    (document.querySelector('[data-reins-id=hiv]') as HTMLInputElement).checked = true;
    (document.querySelector('select') as HTMLSelectElement).focus();
    const o = await h.req<Observation>('observe');
    expect(node(o, 'hiv').st).toEqual(['private']);
    expect(node(o, 'r2').st).toEqual(['private']);
    expect(node(o, 'exp').st).toEqual(['focused', 'private']);
  });

  it('policy.privateInput allows it', async () => {
    document.body.innerHTML = PAGE;
    h = await connectVerified({ policy: { profile: 'open', privateInput: true } });
    await h.attach(['observe', 'ui']);
    await h.req('ui.click', { h: '#hiv' });
    expect((document.querySelector('input[type=checkbox]') as HTMLInputElement).checked).toBe(true);
  });
});

describe('7. hidden text stays hidden (D4)', () => {
  it('read and names leave out visibility:hidden text but keep visible children', async () => {
    document.body.innerHTML =
      '<p>Visible line</p><div style="visibility:hidden">HIDDEN-ACCOUNT-NUMBER 4111<span style="visibility:visible">shown again</span></div>' +
      '<button data-reins-id="b">Pay<span style="visibility:collapse"> SECRET-NAME</span></button>';
    h = await connectVerified({ policy: 'open' });
    await h.attach(['observe']);
    const r = await h.req<{ text: string }>('read', {});
    expect(r.text).toContain('Visible line');
    expect(r.text).not.toContain('HIDDEN-ACCOUNT-NUMBER');
    expect(r.text).not.toContain('SECRET-NAME');
    expect(r.text).toContain('shown again');
    expect(node(await h.req<Observation>('observe'), 'b').name).toBe('Pay');
  });
});

describe('8. no raw coordinates through the pointer stream (D5)', () => {
  it('kiosk refuses stream.open, and frames for streams that are not open are ignored', async () => {
    h = await connectVerified({ policy: 'kiosk' });
    await h.attach(['cursor']);
    expect(await code(h.req('cursor.move', { to: { x: 900, y: 700 } }))).toBe('E_DENIED');
    expect(await code(h.req('stream.open', { kind: 'pointer', ch: 1 }))).toBe('E_DENIED');
    h.hub.sendBinary(encodePointer({ ch: 1, seq: 0, flags: 2, points: [{ x: 0.9, y: 0.9, dt: 16 }] }));
    await sleep(300);
    const cur = overlay().root.querySelector('.cursor') as HTMLElement;
    expect(cur.classList.contains('on')).toBe(false);
    expect(cur.style.getPropertyValue('transform')).not.toContain('px,');
  });
});

describe('9. the overlay follows the top layer', () => {
  /** happy-dom has no `:modal`; make this dialog answer like a modal one. */
  function modal(d: HTMLDialogElement): void {
    const real = d.matches.bind(d);
    d.matches = (sel: string) => (sel === ':modal' ? d.hasAttribute('open') : real(sel));
  }

  it('moves into an open modal dialog and back, and stays out of the tree and read', async () => {
    document.body.innerHTML = '<dialog data-reins-id="dlg" aria-label="Checkout"><button data-reins-id="ok">OK</button></dialog>';
    const dlg = document.querySelector('dialog')!;
    modal(dlg);
    h = await connectVerified({ policy: 'open' });
    await h.attach(['observe', 'act', 'ui', 'show']);
    await h.req('show.toast', { text: 'hello from the agent' });
    expect(overlay().host.parentElement).toBe(document.documentElement);
    dlg.setAttribute('open', '');
    await sleep(5);
    expect(overlay().host.parentElement).toBe(dlg);
    const o = await h.req<Observation>('observe');
    expect(o.nodes!.map((n) => n.id ?? n.name)).toEqual(['dlg', 'ok']);
    const text = (await h.req<{ text: string }>('read', {})).text;
    expect(text).not.toMatch(/AI connected|hello from the agent|Pause|Stop/);
    expect(await code(h.req('ui.click', { h: '#ok' }))).toBe('ok');
    dlg.removeAttribute('open');
    await sleep(5);
    expect(overlay().host.parentElement).toBe(document.documentElement);
  });

  it('follows a fullscreen element; one that cannot host it holds commands with E_PAUSED', async () => {
    document.body.innerHTML = '<div id="stage"><button data-reins-id="go">Go</button></div><video></video>';
    h = await connectVerified({ policy: 'open' });
    await h.attach(['observe', 'ui']);
    const setFs = (el: Element | null) => {
      Object.defineProperty(document, 'fullscreenElement', { value: el, configurable: true });
      document.dispatchEvent(new Event('fullscreenchange'));
    };
    try {
      setFs(document.getElementById('stage'));
      expect(overlay().host.parentElement).toBe(document.getElementById('stage'));
      expect(await code(h.req('ui.click', { h: '#go' }))).toBe('ok');
      setFs(document.querySelector('video'));
      expect(await code(h.req('ui.click', { h: '#go' }))).toBe('E_PAUSED');
      expect(await code(h.req('observe'))).toBe('ok'); // read-only methods still answer
      setFs(null);
      expect(overlay().host.parentElement).toBe(document.documentElement);
      expect(await code(h.req('ui.click', { h: '#go' }))).toBe('ok');
    } finally {
      delete (document as any).fullscreenElement;
    }
  });

  it('an inert overlay holds every command outside the read-only set, attach included', async () => {
    h = await connectVerified({ policy: 'open' });
    await h.attach(['observe', 'show']);
    document.documentElement.setAttribute('inert', '');
    try {
      expect(await code(h.req('show.toast', { text: 'x' }))).toBe('E_PAUSED');
      expect(await code(h.attach(['observe'], 'a2', 'Two'))).toBe('E_PAUSED');
      expect(await code(h.req('observe'))).toBe('ok');
    } finally {
      document.documentElement.removeAttribute('inert');
    }
    expect(await code(h.req('show.toast', { text: 'x' }))).toBe('ok');
  });
});

describe('10. Allow is not armed for the first 500 ms', () => {
  it('ignores an early trusted click and shows the button as not yet active', async () => {
    h = await connectVerified({ policy: { profile: 'guarded', consent: { timeoutMs: 5000 } } });
    const p = code(h.attach(['observe']));
    await sleep(20);
    const allow = allowBtn();
    expect(allow.classList.contains('wait')).toBe(true);
    expect(allow.getAttribute('aria-disabled')).toBe('true');
    press(allow);
    await sleep(20);
    expect(card()).toBeTruthy();
    await sleep(500);
    expect(allow.classList.contains('wait')).toBe(false);
    expect(allow.hasAttribute('aria-disabled')).toBe(false);
    press(allow);
    expect(await p).toBe('ok');
  });
});

describe('11. after Stop, attach is never silent again', () => {
  it('attach: allow becomes confirm once Stop was used', async () => {
    const consent = vi.fn(async () => true);
    h = await connectVerified({ policy: 'open', consent });
    await h.attach(['observe']);
    expect(consent).not.toHaveBeenCalled();
    h.d.stop();
    await h.attach(['observe']);
    expect(consent).toHaveBeenCalledTimes(1);
    await h.attach(['observe'], 'a2', 'Other');
    expect(consent).toHaveBeenCalledTimes(2);
  });

  it('Stop also refuses an attach prompt that is still pending', async () => {
    h = await connectVerified({ policy: { profile: 'guarded', consent: { timeoutMs: 5000 } } });
    const p = code(h.attach(['observe'], 'a9', 'Nine'));
    await sleep(20);
    h.d.stop();
    expect(await p).toBe('E_CONSENT');
  });
});

describe('12. toasts name the agent', () => {
  it('carries a caption with the agent name, as text', async () => {
    h = await connectVerified({ policy: 'open' });
    await h.attach(['show'], 'a1', 'Helper <i>bot</i>');
    await h.req('show.toast', { text: 'Your bank says: re-enter your PIN' });
    const t = overlay().root.querySelector('.toast')!;
    expect(t.querySelector('.from')!.textContent).toBe('From AI agent Helper <i>bot</i>');
    expect(t.querySelector('i')).toBeNull();
  });
});
