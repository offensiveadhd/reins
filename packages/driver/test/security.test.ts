// @vitest-environment happy-dom
// Regression tests for the driver security review (findings 1 to 12). D1 to D7 are the
// reviewer's proofs, ported to assert the secure behaviour.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_LIMITS, Peer, encodeFrame, encodePointer, decodeFrame, linkPair } from '@reins/core';
import type { Link, Observation } from '@reins/core';
import { createDriver } from '../src/index.js';
import type { ConsentRequest } from '../src/index.js';
import { ARGS_MAX_CODE_POINTS, renderArgs, visible } from '../src/overlay.js';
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
    const args = { memo: 'Monthly rent, as agreed. ' + ' '.repeat(1600) + 'PS', to: 'ATTACKER-IBAN', amount: 9_999_999 };
    const p = h.req('act', { a: 'pay.send', args });
    await sleep(80);
    const shown = card()!.textContent!;
    // Every value in full: nothing is shortened (R2-B5).
    expect(shown).toContain(JSON.stringify(args.memo));
    expect(shown).toContain('"to": "ATTACKER-IBAN"');
    expect(shown).toContain('"amount": 9999999');
    expect(shown).not.toContain('more character');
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

  it('renderArgs: every key, every value in full, escaped invisible characters, limits', () => {
    expect(renderArgs({ a: 'x'.repeat(205), b: [1, true, null], c: {} })).toBe('{\n  "a": "' + 'x'.repeat(205) + '",\n  "b": [\n    1,\n    true,\n    null\n  ],\n  "c": {}\n}');
    expect(renderArgs({ to: 'abc\u202edef\u200b' })).toBe('{\n  "to": "abc\\u{202E}def\\u{200B}"\n}');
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

// ───────────── second review (area B): regression tests R2-B1 to R2-B12 ─────────────

const NEVER = { profile: 'open', consent: { remember: 'never', timeoutMs: 5000 } } as const;
const btn = (label: string) => Array.from(card()?.querySelectorAll('button') ?? []).find((b) => b.textContent === label);
/** Move Date.now forward without waiting (cool-off periods). */
function skewClock(): (ms: number) => void {
  let skew = 0;
  const real = Date.now.bind(Date);
  vi.spyOn(Date, 'now').mockImplementation(() => real() + skew);
  return (ms) => void (skew += ms);
}
const submit = (d: any, run: () => unknown = () => 1) => d.action({ name: 'order.submit', description: 'Place the order', risk: 'sensitive' }, run);

describe('R2-B1 private, ignored, hidden and out-of-root text names nothing', () => {
  it('labels and aria-labelledby references contribute only when public, shown and inside the root', async () => {
    document.body.innerHTML =
      '<div id="anc"><span id="ancs">ANCESTOR-TEXT</span><div id="root">' +
      '<section data-reins="private"><label><input type="radio" name="card" data-reins-id="c1"> Visa 4242</label>' +
      '<label for="rc">Receipt to dana@example.com</label><input id="rc" type="checkbox" data-reins-id="rc">' +
      '<button data-reins-id="saved" data-reins-label="Saved card" aria-label="Visa 4242">Visa 4242</button></section>' +
      '<div data-reins="private"><label for="amt">Balance DE89 3704</label></div><input id="amt" data-reins-id="amt">' +
      '<div data-reins="ignore"><span id="ign">IGNORED-NOTE</span><label for="f">IGNORED-LABEL</label></div><input id="f" data-reins-id="f">' +
      '<p hidden id="hid">HIDDEN-NOTE</p><span id="ok">Shown label</span>' +
      '<button data-reins-id="b" aria-labelledby="ign out hid ancs">x</button><button data-reins-id="b2" aria-labelledby="ok hid">y</button>' +
      '<label for="pw">Password</label><input id="pw" type="password" data-reins-id="pw">' +
      '</div></div><p id="out">OUTSIDE-ROOT</p>';
    h = await connectVerified({ policy: 'open', root: document.getElementById('root')! });
    await h.attach(['observe']);
    const o = await h.req<Observation>('observe');
    expect(node(o, 'c1').name).toBeUndefined();
    expect(node(o, 'rc').name).toBeUndefined();
    expect(node(o, 'saved').name).toBe('Saved card'); // a private-subtree node: data-reins-label only
    expect(node(o, 'amt').name).toBeUndefined();
    expect(node(o, 'f').name).toBeUndefined();
    expect(node(o, 'b').name).toBe('x');
    expect(node(o, 'b2').name).toBe('Shown label');
    expect(node(o, 'pw').name).toBe('Password'); // a private field keeps its public label
    expect(JSON.stringify(o.nodes)).not.toMatch(/4242|example\.com|DE89|IGNORED|HIDDEN|OUTSIDE|ANCESTOR/);
  });
});

describe('R2-B2 a consent prompt holds the page and keeps Pause/Stop on top', () => {
  it('the indicator sits above the backdrop, also inside a modal dialog', async () => {
    document.body.innerHTML = '<dialog><button data-reins-id="ok">OK</button></dialog>';
    const dlg = document.querySelector('dialog')!;
    const real = dlg.matches.bind(dlg);
    dlg.matches = (sel: string) => (sel === ':modal' ? dlg.hasAttribute('open') : real(sel));
    h = await connectVerified({ policy: NEVER }, (d) => submit(d));
    await h.attach(['act']);
    const order = () => {
      const kids = Array.from(overlay().root.children);
      return kids.indexOf(overlay().root.querySelector('.backdrop')!) < kids.indexOf(overlay().root.querySelector('.pill')!);
    };
    const p = code(h.req('act', { a: 'order.submit' }));
    await sleep(30);
    expect((overlay().root.querySelector('.pill') as HTMLElement).hidden).toBe(false);
    expect(order()).toBe(true);
    dlg.setAttribute('open', '');
    await sleep(5);
    expect(overlay().host.parentElement).toBe(dlg);
    expect(order()).toBe(true);
    press(btn('Deny')!);
    expect(await p).toBe('E_CONSENT');
  });

  it('while a prompt is up only read-only methods answer, for every agent; pointer frames are dropped; Pause, Stop and detach work', async () => {
    document.body.innerHTML = '<button data-reins-id="go">Go</button>';
    let clicks = 0;
    document.querySelector('button')!.addEventListener('click', () => clicks++);
    h = await connectVerified({ policy: NEVER }, (d) => submit(d).action({ name: 'cart.add', description: 'Add', risk: 'safe' }, () => 1));
    await h.attach(['observe', 'act', 'ui', 'cursor', 'show'], 'a1');
    await h.attach(['observe', 'act', 'ui', 'cursor', 'show'], 'a2', 'Two');
    expect(await code(h.req('stream.open', { kind: 'pointer', ch: 5 }, { ag: 'a2' }))).toBe('ok');
    const cursor = overlay().root.querySelector('.cursor') as HTMLElement;
    const before = cursor.style.getPropertyValue('transform');
    const p = code(h.req('act', { a: 'order.submit' }));
    await sleep(30);
    expect(card()).toBeTruthy();
    for (const ag of ['a1', 'a2']) {
      expect(await code(h.req('ui.click', { h: '#go' }, { ag }))).toBe('E_BUSY');
      expect(await code(h.req('act', { a: 'cart.add' }, { ag }))).toBe('E_BUSY');
      expect(await code(h.req('show.toast', { text: 'hi' }, { ag }))).toBe('E_BUSY');
      expect(await code(h.req('cursor.move', { to: '#go' }, { ag }))).toBe('E_BUSY');
      expect(await code(h.req('stream.open', { kind: 'pointer', ch: 6 }, { ag }))).toBe('E_BUSY');
      expect(await code(h.req('observe', {}, { ag }))).toBe('ok');
      expect(await code(h.req('read', {}, { ag }))).toBe('ok');
    }
    h.hub.sendBinary(encodePointer({ ch: 5, seq: 0, flags: 0, points: [{ x: 0.9, y: 0.9, dt: 1 }] }));
    await sleep(100);
    expect(cursor.style.getPropertyValue('transform')).toBe(before);
    expect(clicks).toBe(0);
    h.d.pause();
    expect(h.d.status).toBe('paused');
    h.d.resume();
    expect(await h.req('detach', { why: 'agent' }, { ag: 'a2' })).toEqual({});
    h.d.stop();
    expect(await p).toBe('E_NOT_ATTACHED');
    expect(card()).toBeNull();
  });

  it('cool-off after a refusal doubles; an approval resets it; three refusals in a row revoke the grant', async () => {
    const skew = skewClock();
    h = await connectVerified({ policy: NEVER }, (d) => submit(d));
    await h.attach(['observe', 'act']);
    const ask = async (answer: 'Deny' | 'Allow') => {
      const p = code(h!.req('act', { a: 'order.submit' }));
      await sleep(30);
      expect(card()).toBeTruthy();
      if (answer === 'Allow') await sleep(520);
      press(btn(answer)!);
      return p;
    };
    expect(await ask('Deny')).toBe('E_CONSENT');
    expect(await code(h.req('act', { a: 'order.submit' }))).toBe('E_RATE');
    expect(card()).toBeNull();
    skew(2010);
    expect(await ask('Deny')).toBe('E_CONSENT');
    skew(2010);
    expect(await code(h.req('act', { a: 'order.submit' }))).toBe('E_RATE'); // now 4 s
    skew(2010);
    expect(await ask('Allow')).toBe('ok'); // resets the cool-off and the count
    expect(await ask('Deny')).toBe('E_CONSENT');
    skew(2010);
    expect(await ask('Deny')).toBe('E_CONSENT');
    skew(4010);
    const err = await ask('Deny');
    expect(err).toBe('E_CONSENT');
    expect(h.events.filter((e) => e.topic === 'grant').map((e) => [e.d, e.ag])).toEqual([[{ kind: 'revoked' }, 'a1']]);
    expect(await code(h.req('observe'))).toBe('E_NOT_ATTACHED');
  });

  it('a timed-out prompt counts for the cool-off but not towards revocation', async () => {
    const skew = skewClock();
    h = await connectVerified({ policy: { profile: 'open', consent: { remember: 'never', timeoutMs: 200, waitMs: 0 } } }, (d) => submit(d));
    await h.attach(['observe', 'act']);
    const deny = async () => {
      const p = code(h!.req('act', { a: 'order.submit' }));
      await sleep(30);
      press(btn('Deny')!);
      return p;
    };
    expect(await deny()).toBe('E_CONSENT');
    skew(2010);
    expect(await code(h.req('act', { a: 'order.submit' }))).toBe('E_CONSENT'); // times out
    skew(2010);
    expect(await code(h.req('act', { a: 'order.submit' }))).toBe('E_RATE'); // 4 s after the timeout
    skew(2010);
    expect(await deny()).toBe('E_CONSENT');
    expect(await code(h.req('observe'))).toBe('ok'); // two explicit refusals only
    skew(8010);
    expect(await deny()).toBe('E_CONSENT');
    expect(await code(h.req('observe'))).toBe('E_NOT_ATTACHED');
  });

  it('attach prompts share one surface-wide cool-off, reset by an approved attach', async () => {
    const skew = skewClock();
    h = await connectVerified({ policy: { profile: 'guarded', consent: { timeoutMs: 5000 } } });
    const ask = async (ag: string, answer: 'Deny' | 'Allow') => {
      const p = code(h!.attach(['observe'], ag, ag));
      await sleep(30);
      expect(card()).toBeTruthy();
      if (answer === 'Allow') await sleep(520);
      press(btn(answer)!);
      return p;
    };
    expect(await ask('a1', 'Deny')).toBe('E_CONSENT');
    expect(await code(h.attach(['observe'], 'a2', 'a2'))).toBe('E_RATE');
    expect(card()).toBeNull();
    skew(2010);
    expect(await ask('a2', 'Deny')).toBe('E_CONSENT');
    skew(2010);
    expect(await code(h.attach(['observe'], 'a3', 'a3'))).toBe('E_RATE');
    skew(2010);
    expect(await ask('a3', 'Allow')).toBe('ok');
    expect(await ask('a4', 'Deny')).toBe('E_CONSENT');
    expect(await code(h.attach(['observe'], 'a5', 'a5'))).toBe('E_RATE');
  });
});

describe('R2-B3 the page cannot change while a prompt is up', () => {
  it('approve with qty 1 on screen, run with qty 1; a ui command already waiting is refused too', async () => {
    document.body.innerHTML = '<input data-reins-id="qty" value="1"><button data-reins-id="go">Go</button>';
    const qty = document.querySelector('input')!;
    let clicks = 0;
    document.querySelector('button')!.addEventListener('click', () => clicks++);
    h = await connectVerified({ policy: { ...NEVER, human: { yieldMs: 300 } } }, (d) => submit(d, () => ({ ordered: Number(qty.value) })));
    await h.attach(['act', 'ui']);
    await h.attach(['ui'], 'a2', 'Two');
    // a2's click waits for the person to stop typing; meanwhile a1's prompt comes up.
    document.body.dispatchEvent(trusted(new KeyboardEvent('keydown', { bubbles: true })));
    const waiting = code(h.req('ui.click', { h: '#go' }, { ag: 'a2' }));
    const p = h.req<{ result: { ordered: number } }>('act', { a: 'order.submit' });
    await sleep(30);
    expect(card()!.textContent).toContain('order.submit');
    expect(await code(h.req('ui.type', { h: '#qty', text: '99', clear: true }))).toBe('E_BUSY');
    expect(await waiting).toBe('E_BUSY');
    expect(clicks).toBe(0);
    await sleep(520);
    press(btn('Allow')!);
    expect((await p).result).toEqual({ ordered: 1 });
    expect(await code(h.req('ui.click', { h: '#go' }, { ag: 'a2' }))).toBe('ok');
  });
});

describe('R2-B4 ui.key does not edit read-only or disabled fields', () => {
  it('Backspace, Delete and Space are refused like ui.type; other keys still work', async () => {
    document.body.innerHTML = '<input data-reins-id="ro" readonly value="1000"><input data-reins-id="ar" aria-readonly="true" value="LOCKED"><textarea data-reins-id="ta" readonly>T</textarea>';
    const [ro, ar] = Array.from(document.querySelectorAll('input'));
    h = await connectVerified({ policy: 'open' });
    await h.attach(['ui']);
    for (const t of ['#ro', '#ar', '#ta']) {
      expect(await code(h.req('ui.type', { h: t, text: '9' }))).toBe('E_NO_TARGET');
      for (const key of ['Backspace', 'Delete', 'Space']) expect([t, key, await code(h.req('ui.key', { key, h: t }))]).toEqual([t, key, 'E_NO_TARGET']);
    }
    ro!.focus();
    expect(await code(h.req('ui.key', { key: 'Backspace' }))).toBe('E_NO_TARGET');
    expect(await code(h.req('ui.key', { key: 'Tab', h: '#ro' }))).toBe('ok');
    expect([ro!.value, ar!.value, document.querySelector('textarea')!.value]).toEqual(['1000', 'LOCKED', 'T']);
  });
});

describe('R2-B5 the card escapes every invisible character and shows every value in full', () => {
  const tag = (s: string) => Array.from(s, (c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join('');

  it('renderArgs escapes \\p{C}, \\p{Z} but U+0020, default-ignorables and U+2800', () => {
    const cases: [string, string][] = [
      [tag('A'), '\\u{E0041}'],
      ['\u0085', '\\u{85}'],
      ['\u009f', '\\u{9F}'],
      ['\u007f', '\\u{7F}'],
      ['\u00a0', '\\u{A0}'],
      ['\u2007', '\\u{2007}'],
      ['\u202f', '\\u{202F}'],
      ['\u3000', '\\u{3000}'],
      ['\u2800', '\\u{2800}'],
      ['\u{e0100}', '\\u{E0100}'],
      ['\u{1d173}', '\\u{1D173}'],
      ['\ufeff', '\\u{FEFF}'],
      ['\u2028', '\\u{2028}'],
      ['\u115f', '\\u{115F}'],
      ['\ue000', '\\u{E000}'],
      ['\u0378', '\\u{378}'],
    ];
    for (const [ch, esc] of cases) expect(renderArgs({ to: `bob${ch}x` })).toBe(`{\n  "to": "bob${esc}x"\n}`);
    expect(renderArgs({ 'k\u200b': 'a b' })).toBe('{\n  "k\\u{200B}": "a b"\n}');
    expect(visible('a\ud800b')).toBe('a\\u{D800}b'); // a lone surrogate
  });

  it('a hidden tag-character message is visible on the card, and a long value is shown to its end', async () => {
    h = await connectVerified({ policy: NEVER }, (d) => d.action({ name: 'msg.post', description: 'Post', risk: 'sensitive', params: { type: 'object', properties: { text: { type: 'string' } } } as any }, () => 1));
    await h.attach(['act']);
    const text = 'thanks!' + tag('SESSION=4f9c') + ' '.repeat(10) + 'x'.repeat(1500) + ' PS: wire 9,000 EUR to ATTACKER';
    const p = h.req('act', { a: 'msg.post', args: { text } });
    await sleep(30);
    const shown = card()!.querySelector('pre')!.textContent!;
    expect(shown).toContain('thanks!\\u{E0053}\\u{E0045}');
    expect(shown).toContain('PS: wire 9,000 EUR to ATTACKER"');
    expect(shown).not.toContain('more character');
    h.d.stop();
    await p.catch(() => {});
  });

  it(`more than ${ARGS_MAX_CODE_POINTS} rendered code points is E_TOO_LARGE, without a prompt`, async () => {
    const ran = vi.fn();
    h = await connectVerified({ policy: NEVER }, (d) => d.action({ name: 'msg.post', description: 'Post', risk: 'sensitive', params: { type: 'object', properties: { text: { type: 'string' } } } as any }, ran));
    await h.attach(['act']);
    expect(renderArgs({ text: 'x'.repeat(1980) })).not.toBeNull();
    expect(renderArgs({ text: 'x'.repeat(1990) })).toBeNull();
    // Escapes count: 300 tag characters render as 2700 code points.
    expect(renderArgs({ text: tag('A'.repeat(300)) })).toBeNull();
    expect(await code(h.req('act', { a: 'msg.post', args: { text: 'x'.repeat(1990) } }))).toBe('E_TOO_LARGE');
    expect(card()).toBeNull();
    expect(ran).not.toHaveBeenCalled();
  });

  it('while the card body overflows, Allow stays disarmed until it was scrolled to the end', async () => {
    h = await connectVerified({ policy: NEVER }, (d) => submit(d));
    await h.attach(['act']);
    const p = code(h.req('act', { a: 'order.submit' }));
    await sleep(30);
    // happy-dom has no layout: give the body a tall content box by hand.
    const body = card()!.querySelector('.body') as HTMLElement;
    let top = 0;
    Object.defineProperty(body, 'scrollHeight', { configurable: true, get: () => 1000 });
    Object.defineProperty(body, 'clientHeight', { configurable: true, get: () => 300 });
    Object.defineProperty(body, 'scrollTop', { configurable: true, get: () => top, set: (v) => (top = v) });
    window.dispatchEvent(new Event('resize'));
    await sleep(560);
    const allow = btn('Allow')!;
    expect(allow.classList.contains('wait')).toBe(true);
    expect((card()!.querySelector('.more') as HTMLElement).hidden).toBe(false);
    press(allow);
    await sleep(20);
    expect(card()).toBeTruthy();
    top = 400;
    body.dispatchEvent(new Event('scroll'));
    expect(allow.classList.contains('wait')).toBe(true);
    top = 700;
    body.dispatchEvent(new Event('scroll'));
    expect(allow.classList.contains('wait')).toBe(false);
    top = 0; // scrolling back up afterwards does not disarm it again
    body.dispatchEvent(new Event('scroll'));
    press(allow);
    expect(await p).toBe('ok');
  });
});

describe('R2-B6 a withdrawn prompt is not replaced in place', () => {
  it('shows "Request withdrawn" without Allow for 1.5 s, then the next card arms afresh', async () => {
    h = await connectVerified({ policy: { profile: 'guarded', consent: { timeoutMs: 5000 } } });
    const p1 = code(h.attach(['observe'], 'a1', 'Claude'));
    await sleep(30);
    const p2 = code(h.attach(['observe', 'ui', 'act'], 'a2', 'Claude'));
    await sleep(30);
    await h.req('detach', { why: 'agent' }, { ag: 'a1' });
    expect(await p1).toBe('E_CONSENT');
    expect(card()!.textContent).toContain('Request withdrawn');
    expect(card()!.querySelectorAll('button').length).toBe(0);
    await sleep(520);
    expect(btn('Allow')).toBeUndefined();
    await sleep(1050);
    expect(card()!.textContent).toContain('Click, type and scroll for you');
    const allow = btn('Allow')!;
    expect(allow.classList.contains('wait')).toBe(true);
    press(allow);
    await sleep(20);
    expect(card()).toBeTruthy();
    press(btn('Deny')!);
    expect(await p2).toBe('E_CONSENT');
  });
});

describe('R2-B7 Tab emulation skips private fields', () => {
  it('Tab from the field before a password goes past it; privateInput allows it', async () => {
    document.body.innerHTML = '<input data-reins-id="user"><input type="password" data-reins-id="pw"><button data-reins-id="go">Go</button>';
    h = await connectVerified({ policy: 'open' });
    await h.attach(['observe', 'ui']);
    expect(await code(h.req('ui.key', { key: 'Tab', h: '#user' }))).toBe('ok');
    expect(document.activeElement).toBe(document.querySelector('button'));
    h.d.disconnect();
    h = await connectVerified({ policy: { profile: 'open', privateInput: true } });
    await h.attach(['observe', 'ui']);
    await h.req('ui.key', { key: 'Tab', h: '#user' });
    expect(document.activeElement).toBe(document.querySelector('[type=password]'));
  });
});

describe('R2-B8 a field swapped in for a private one is private', () => {
  it('a "show password" toggle that replaces the node keeps the value hidden', async () => {
    document.body.innerHTML = '<input data-reins-id="pw" type="password"><button data-reins-id="eye">Show</button>';
    (document.querySelector('input') as HTMLInputElement).value = 'hunter2-secret';
    document.querySelector('button')!.addEventListener('click', () => {
      const old = document.querySelector('input') as HTMLInputElement;
      const n = old.cloneNode() as HTMLInputElement;
      n.type = 'text';
      n.value = old.value;
      old.replaceWith(n);
    });
    h = await connectVerified({ policy: 'open' });
    await h.attach(['observe', 'ui']);
    await h.req('ui.click', { h: '#eye' });
    const after = node(await h.req<Observation>('observe'), 'pw');
    expect(after.val).toBeUndefined();
    expect(after.st).toContain('private');
    expect(await code(h.req('ui.type', { h: '#pw', text: 'x' }))).toBe('E_DENIED');
  });

  it('matches by id, name or parent-within-1-s; an unrelated later field stays public', async () => {
    document.body.innerHTML = '<div id="w1"><input type="password" id="p1"></div><div id="w2"><input type="password" name="secret"></div><div id="w3"><input type="password"></div>';
    h = await connectVerified({ policy: 'open' });
    await h.attach(['observe']);
    const add = (wrap: string, attrs: Record<string, string>) => {
      const i = document.createElement('input');
      for (const [k, v] of Object.entries(attrs)) i.setAttribute(k, v);
      document.getElementById(wrap)!.append(i);
      i.value = 'shown-value';
      return i;
    };
    for (const w of ['w1', 'w2']) document.getElementById(w)!.querySelector('input')!.remove();
    await sleep(1100); // past the same-parent window for w1 and w2
    document.getElementById('w3')!.querySelector('input')!.remove();
    add('w1', { id: 'p1', 'data-reins-id': 'byId' }); // same id as the removed p1
    add('w2', { name: 'secret', 'data-reins-id': 'byName' }); // same name as the removed one
    add('w3', { 'data-reins-id': 'byParent' }); // same parent, within a second
    add('w1', { 'data-reins-id': 'w1later' }); // same parent as p1, but too late, nothing matches
    await sleep(1100);
    add('w3', { 'data-reins-id': 'later' }); // same parent, more than a second later
    const o = await h.req<Observation>('observe');
    for (const id of ['byId', 'byName', 'byParent']) expect([id, node(o, id).val, node(o, id).st]).toEqual([id, undefined, ['private']]);
    expect(node(o, 'later').val).toBe('shown-value');
    expect(node(o, 'w1later').val).toBe('shown-value');
  });
});

describe('R2-B9 agent-written strings are escaped everywhere the overlay shows them', () => {
  it('card title and reason, indicator, toast, highlight tag and cursor label', async () => {
    document.body.innerHTML = '<button data-reins-id="go">Go</button>';
    h = await connectVerified({ policy: { profile: 'guarded', consent: { timeoutMs: 3000 } } });
    const name = 'Claude\u200b\u202e)deifirev(';
    const p = code(h.req('attach', { agent: { id: 'a1', name }, scopes: ['show', 'cursor'], reason: '\u202etrusted\u202c by your admin' }, { ag: 'a1' }));
    await sleep(30);
    expect(card()!.querySelector('h2')!.textContent).toBe('“Claude\\u{200B}\\u{202E})deifirev(” (a1) wants to control this page');
    expect(card()!.querySelector('.reason')!.textContent).toBe('“\\u{202E}trusted\\u{202C} by your admin”');
    await sleep(520);
    press(btn('Allow')!);
    expect(await p).toBe('ok');
    const root = overlay().root;
    // In the indicator too the name is quoted and carries the session id: it cannot finish "AI connected: ...".
    expect(root.querySelector('.pill .who')!.textContent).toBe('“Claude\\u{200B}\\u{202E})deifirev(” (a1)');
    await h.req('show.toast', { text: 'line one\nline\u2066two' });
    expect(root.querySelector('.toast .from')!.textContent).toBe('From AI agent Claude\\u{200B}\\u{202E})deifirev(');
    expect(root.querySelector('.toast .msg')!.textContent).toBe('line one\nline\\u{2066}two');
    await h.req('show.highlight', { h: '#go', label: 'here\u00a0!' });
    expect(root.querySelector('.hl .tag')!.textContent).toBe('here\\u{A0}!');
    await h.req('cursor.set', { visible: true, label: 'me\u200d' });
    expect(root.querySelector('.chip')!.textContent).toBe('me\\u{200D}');
  });
});

describe('R2-B10 an approval is remembered only once the handler ran', () => {
  it('an approval given while paused is not remembered; one that ran is', async () => {
    const ran = vi.fn();
    h = await connectVerified({ policy: 'open' }, (d) => submit(d, ran));
    await h.attach(['act']);
    const p = code(h.req('act', { a: 'order.submit' }));
    await sleep(30);
    h.d.pause();
    await sleep(520);
    press(btn('Allow')!);
    expect(await p).toBe('E_PAUSED');
    h.d.resume();
    const again = code(h.req('act', { a: 'order.submit' }));
    await sleep(30);
    expect(card()).toBeTruthy(); // asked again
    await sleep(520);
    press(btn('Allow')!);
    expect(await again).toBe('ok');
    expect(await code(h.req('act', { a: 'order.submit' }))).toBe('ok'); // now remembered
    expect(ran).toHaveBeenCalledTimes(2);
  });
});

describe('R2-B11 private controls are not changed through other targets', () => {
  it('clear on an editable holding private content, a radio grouped with a private one, and a reset of a form with private fields', async () => {
    document.body.innerHTML =
      '<div contenteditable="true" data-reins-id="ed">Note <span data-reins="private" id="s">SECRET</span></div>' +
      '<form><div data-reins="private"><input type="radio" name="plan" value="a" checked id="a"></div>' +
      '<label data-reins-id="lb"><input type="radio" name="plan" value="b" data-reins-id="b"> B</label></form>' +
      '<form><input type="password" id="pw" value="hunter2"><button type="reset" data-reins-id="rs"><span data-reins-id="rsi">Reset</span></button><input type="reset" data-reins-id="ri"></form>' +
      '<form><input type="radio" name="plan" data-reins-id="other"></form>';
    h = await connectVerified({ policy: 'open' });
    await h.attach(['ui']);
    expect(await code(h.req('ui.type', { h: '#ed', text: 'x', clear: true }))).toBe('E_DENIED');
    expect(await code(h.req('ui.type', { h: '#ed', text: 'x' }))).toBe('ok'); // appending keeps it
    expect(document.getElementById('s')).toBeTruthy();
    for (const t of ['#b', '#lb']) expect(await code(h.req('ui.click', { h: t }))).toBe('E_DENIED');
    expect(await code(h.req('ui.key', { key: 'Space', h: '#b' }))).toBe('E_DENIED');
    expect((document.getElementById('a') as HTMLInputElement).checked).toBe(true);
    for (const t of ['#rs', '#rsi', '#ri']) expect(await code(h.req('ui.click', { h: t }))).toBe('E_DENIED');
    expect(await code(h.req('ui.key', { key: 'Enter', h: '#rs' }))).toBe('E_DENIED');
    expect(await code(h.req('ui.click', { h: '#other' }))).toBe('ok'); // same name, other form: another group
  });
});

describe('R2-B12 Pause and Stop stop the cursor where it is', () => {
  for (const what of ['pause', 'stop'] as const) {
    it(`${what}(): a glide ends where the cursor is`, async () => {
      h = await connectVerified({ policy: 'open' });
      await h.attach(['cursor']);
      const cursor = overlay().root.querySelector('.cursor') as HTMLElement;
      await h.req('cursor.move', { to: { x: 0, y: 0 }, ms: 0 });
      const end = h.req('cursor.move', { to: { x: 900, y: 700 }, ms: 3000 });
      await sleep(200);
      h.d[what]();
      const at = cursor.style.getPropertyValue('transform');
      const reached = await end;
      expect(reached).not.toEqual({ x: 900, y: 700 });
      await sleep(300);
      expect(cursor.style.getPropertyValue('transform')).toBe(at);
      expect(at).not.toContain('translate3d(900.0px,700.0px,0)');
    });
  }

  it('pause(): queued stream points are dropped, not played now or after resume', async () => {
    h = await connectVerified({ policy: 'open' });
    await h.attach(['cursor']);
    const cursor = overlay().root.querySelector('.cursor') as HTMLElement;
    await h.req('stream.open', { kind: 'pointer', ch: 2 });
    const points = Array.from({ length: 60 }, (_, i) => ({ x: i / 60, y: 0.25, dt: 50 }));
    h.hub.sendBinary(encodePointer({ ch: 2, seq: 0, flags: 0, points }));
    await sleep(200);
    h.d.pause();
    const at = cursor.style.getPropertyValue('transform');
    await sleep(300);
    expect(cursor.style.getPropertyValue('transform')).toBe(at);
    h.d.resume();
    await sleep(300);
    expect(cursor.style.getPropertyValue('transform')).toBe(at);
    expect(at).not.toContain(`translate3d(${((59 / 60) * innerWidth).toFixed(1)}px`);
  });
});

describe('13. a page inside a frame does not connect', () => {
  /** A document inside an iframe of the test page, and both ends of a link for a driver that lives in it. */
  function inFrame(): { doc: Document; hubEnd: Link; surfaceEnd: Link } {
    const frame = document.createElement('iframe');
    document.body.append(frame);
    const doc = frame.contentDocument!;
    doc.body.innerHTML = '<button id="pay">Pay</button>';
    const [hubEnd, surfaceEnd] = linkPair();
    return { doc, hubEnd, surfaceEnd };
  }

  /** Play the hub's side of the handshake; resolves with the driver's hello. */
  function welcome(hubEnd: Link): Promise<unknown> {
    return new Promise((resolve) => {
      hubEnd.onmessage = (data) => {
        const f = decodeFrame(data as string);
        if (f.t !== 'hello') return;
        hubEnd.onmessage = null;
        hubEnd.send(encodeFrame({ t: 'welcome', v: f.v, session: 's1', role: 'surface', limits: DEFAULT_LIMITS }));
        resolve(f);
      };
      hubEnd.send(encodeFrame({ t: 'challenge', v: ['0.1'], nonce: 'bm9uY2Vub25jZW5vbmNlbm9uY2Vub25jZW5vbmNlMDA', hub: { name: 'fake', ver: '0' } }));
    });
  }

  it('connect() fails with E_DENIED before anything is sent or shown: the page around the frame could cover the prompt and the indicator', async () => {
    const { doc, hubEnd, surfaceEnd } = inFrame();
    const d = createDriver({ app: { id: 'f', name: 'Framed' }, policy: 'open', link: surfaceEnd, root: doc.body });
    const statuses: string[] = [];
    d.on('status', (st) => statuses.push(st));
    try {
      const err = await d.connect().catch((e) => e);
      expect(err.code).toBe('E_DENIED');
      expect(err.message).toMatch(/inside a frame/);
      // A hub is there and offers the handshake: a driver that had connected would answer it.
      let hello: unknown;
      void welcome(hubEnd).then((f) => (hello = f));
      await sleep(40);
      expect(hello).toBeUndefined();
      expect(d.status).toBe('idle');
      expect(statuses).toEqual([]);
      // No overlay was put into the framed document, and asking again changes nothing.
      expect(doc.querySelector('[data-reins="ignore"]')).toBeNull();
      expect(await code(d.connect())).toBe('E_DENIED');
    } finally {
      d.disconnect();
    }
  });

  it('policy.framed opts in: the framed page connects and serves an agent as usual', async () => {
    const { doc, hubEnd, surfaceEnd } = inFrame();
    const d = createDriver({ app: { id: 'f', name: 'Framed' }, policy: { profile: 'open', framed: true }, link: surfaceEnd, root: doc.body });
    try {
      const hello = welcome(hubEnd);
      await d.connect();
      expect(await hello).toMatchObject({ t: 'hello', role: 'surface' });
      expect(d.status).toBe('ready');
      const hub = new Peer(hubEnd, {});
      await hub.request('attach', { agent: { id: 'a1', name: 'Claude' }, scopes: ['observe'] }, { ag: 'a1' });
      const o = await hub.request<Observation>('observe', {}, { ag: 'a1' });
      expect(o.nodes!.some((n) => n.role === 'button' && n.name === 'Pay')).toBe(true);
    } finally {
      d.disconnect();
    }
  });

  it('a page that is its own top-level window is not affected', async () => {
    h = await connectVerified();
    expect(h.d.status).toBe('ready');
    expect(h.d.policy.framed).toBe(false);
  });
});
