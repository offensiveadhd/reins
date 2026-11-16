// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { applyOps } from '@reins/core';
import type { Observation, UiNode } from '@reins/core';
import { code, connectVerified, overlay, sleep } from './fake-hub.js';
import type { FakeHub } from './fake-hub.js';

let h: FakeHub | undefined;
afterEach(() => {
  h?.d.disconnect();
  h = undefined;
  document.body.replaceChildren();
});

const byName = (nodes: UiNode[], name: string) => nodes.find((n) => n.name === name);

async function observe(policy: any = 'open', html = ''): Promise<UiNode[]> {
  document.body.innerHTML = html;
  h = await connectVerified({ policy });
  await h.attach(['observe', 'act', 'cursor', 'show']);
  const o = await h.req<Observation>('observe');
  return o.nodes!;
}

const PAGE = `
  <h1>Brew Kiosk</h1>
  <nav aria-label="Main"><a href="/menu">Menu</a><a>no href</a></nav>
  <nav><span>unnamed nav</span></nav>
  <section><p>Just text</p><div>plain div</div></section>
  <img src="a.png" alt="Logo"><img src="b.png">
  <div role="button">Custom</div>
  <div tabindex="0">Focusable</div>
  <div role="status">3 items</div>
  <dialog open aria-label="Help">Hi</dialog>
  <form aria-label="Order">
    <label for="n">Name</label><input id="n" value="Dana">
    <label><input type="checkbox" checked> Extra shot</label>
    <input type="radio" name="r" aria-label="Small">
    <select aria-label="Size"><option value="s">Small</option><option value="l" selected>Large</option></select>
    <textarea placeholder="Notes">hello</textarea>
    <input type="hidden" value="secret">
    <button type="submit" data-reins-id="order.submit">Place order</button>
    <input type="submit" value="Send">
  </form>
  <div data-reins-id="cart.total" data-reins-label="Cart total">$9.00</div>
`;

describe('exposure', () => {
  it('auto exposes interactive, headings, images with alt, dialogs, live regions, named landmarks', async () => {
    const nodes = await observe('open', PAGE);
    const lines = nodes.map((n) => `${n.role}:${n.name ?? ''}`);
    expect(lines).toEqual([
      'heading:Brew Kiosk',
      'navigation:Main',
      'link:Menu',
      'img:Logo',
      'button:Custom',
      'generic:Focusable',
      'status:3 items',
      'dialog:Help',
      'form:Order',
      'textbox:Name',
      'checkbox:Extra shot',
      'radio:Small',
      'combobox:Size',
      'textbox:Notes',
      'button:Place order',
      'button:Send',
      'generic:Cart total',
    ]);
    const link = byName(nodes, 'Menu')!;
    expect(link.p).toBe(byName(nodes, 'Main')!.h);
    const name = byName(nodes, 'Name')!;
    expect(name.val).toBe('Dana');
    expect(name.p).toBe(byName(nodes, 'Order')!.h);
    expect(byName(nodes, 'Extra shot')!.st).toEqual(['checked']);
    expect(byName(nodes, 'Size')!.val).toBe('Large');
    expect(byName(nodes, 'Notes')!.val).toBe('hello');
    expect(byName(nodes, 'Place order')!.id).toBe('order.submit');
    expect(nodes.every((n) => /^e[0-9a-z]+$/.test(n.h))).toBe(true);
    expect(nodes.some((n) => n.val === 'secret')).toBe(false);
  });

  it('annotated exposes only data-reins-id and data-reins="expose"', async () => {
    const nodes = await observe('kiosk', PAGE + '<p data-reins="expose">Exposed para</p>');
    expect(nodes.map((n) => n.name)).toEqual(['Place order', 'Cart total', 'Exposed para']);
    expect(nodes[0]!.p).toBeUndefined();
  });

  it('none exposes nothing and reads nothing', async () => {
    const nodes = await observe({ profile: 'open', exposure: 'none' }, PAGE);
    expect(nodes).toEqual([]);
    expect(await h!.req('read')).toEqual({ text: '', truncated: false });
    expect(await code(h!.req('read', { h: '#order.submit' }))).toBe('E_NO_TARGET');
  });

  it('never exposes ignored, hidden, inert, aria-hidden, display:none or closed details', async () => {
    const nodes = await observe(
      'open',
      `<button>Visible</button>
       <div data-reins="ignore"><button data-reins-id="x.ignored">Ignored</button></div>
       <div hidden><button>H1</button></div>
       <div inert><button>H2</button></div>
       <div aria-hidden="true"><button>H3</button></div>
       <div style="display:none"><button>H4</button></div>
       <button style="visibility:hidden">H5</button>
       <details><summary>More</summary><button>H6</button></details>`,
    );
    expect(nodes.map((n) => n.name)).toEqual(['Visible', 'More']);
    expect(await code(h!.req('cursor.move', { to: '#x.ignored' }))).toBe('E_NO_TARGET');
  });
});

describe('private fields', () => {
  it('carry state private and never a value; private subtrees give no text names', async () => {
    const nodes = await observe(
      'open',
      `<label for="pw">Password</label><input id="pw" type="password" value="hunter2">
       <input aria-label="Card" autocomplete="billing cc-number" value="4111111111111111">
       <input aria-label="Code" autocomplete="one-time-code" value="123456">
       <div data-reins="private"><button>Visa 4242</button><input data-reins-label="Note" aria-label="Note 5555" value="secret note">
         <label><input type="radio" name="card" data-reins-id="c1"> Mastercard 6666, exp 09/27</label>
         <label for="rc">Send receipt to someone@example.com</label><input id="rc" type="checkbox" data-reins-id="rc">
         <span id="pl">Balance 7777</span><button aria-labelledby="pl" data-reins-id="pb">x</button></div>
       <div data-reins="private"><label for="out">IBAN DE89 8888</label></div><input id="out" data-reins-id="out">
       <div data-reins="ignore"><span id="ign">IGNORED 9999</span></div><button aria-labelledby="ign" data-reins-id="ib">Go</button>`,
    );
    const pw = byName(nodes, 'Password')!;
    expect(pw.st).toContain('private');
    expect(pw.val).toBeUndefined();
    expect(byName(nodes, 'Card')!.val).toBeUndefined();
    expect(byName(nodes, 'Code')!.st).toEqual(['private']);
    // Inside a private subtree only data-reins-label names a node.
    expect(byName(nodes, 'Note')!.val).toBeUndefined();
    const visa = nodes.find((n) => n.role === 'button')!;
    expect(visa.name).toBeUndefined();
    expect(visa.st).toEqual(['private']);
    for (const id of ['c1', 'rc', 'pb']) {
      const n = nodes.find((x) => x.id === id)!;
      expect([id, n.name, n.st]).toEqual([id, undefined, ['private']]);
    }
    // A private label names nothing, not even a public control; an ignored reference neither.
    expect(nodes.find((x) => x.id === 'out')!.name).toBeUndefined();
    expect(nodes.find((x) => x.id === 'ib')!.name).toBe('Go');
    expect(JSON.stringify(nodes)).not.toMatch(/hunter2|4111|123456|secret note|4242|5555|6666|example\.com|7777|8888|9999/);
  });

  it('read leaves private and ignored text out, bounds length, and reads one element', async () => {
    await observe(
      'open',
      `<h1>Order</h1><p>Total is <b>9</b> dollars</p>
       <div data-reins="private">Card ending 4242</div>
       <div data-reins="ignore">internal note</div>
       <textarea>draft text</textarea>
       <div data-reins-id="box">Inside the box</div>`,
    );
    const all = await h!.req('read');
    expect(all.text).toContain('Order');
    expect(all.text).toContain('Total is 9 dollars');
    expect(all.text).toContain('Inside the box');
    expect(all.text).not.toMatch(/4242|internal note|draft text/);
    expect(all.truncated).toBe(false);
    expect(await h!.req('read', { max: 5 })).toEqual({ text: 'Order', truncated: true });
    expect(await h!.req('read', { h: '#box' })).toEqual({ text: 'Inside the box', truncated: false });
  });

  it('under annotated, only annotated regions are readable', async () => {
    await observe('kiosk', `<p>Outside text</p><div data-reins-id="panel"><span>Panel text</span></div>`);
    expect((await h!.req('read')).text).toBe('Panel text');
  });
});

describe('names and roles', () => {
  it('follows the accessible name order', async () => {
    const nodes = await observe(
      'open',
      `<span id="lb">From labelledby</span>
       <button data-reins-label="Reins label" aria-label="Aria">Text</button>
       <button aria-label="Aria label">Text</button>
       <button aria-labelledby="lb">Text</button>
       <input placeholder="Search here">
       <a href="/x" title="Titled"></a>
       <button>  Lots   of
          space  </button>
       <button>${'x'.repeat(300)}</button>`,
    );
    expect(nodes.map((n) => n.name)).toEqual(['Reins label', 'Aria label', 'From labelledby', 'Search here', 'Titled', 'Lots of space', 'x'.repeat(120)]);
    expect(nodes.map((n) => n.role)).toEqual(['button', 'button', 'button', 'textbox', 'link', 'button', 'button']);
  });

  it('reports disabled, required, readonly, expanded and focused', async () => {
    const nodes = await observe(
      'open',
      `<button disabled>Off</button><input aria-label="Req" required><input aria-label="Ro" readonly>
       <button aria-expanded="true">Menu</button><input aria-label="Focus" id="f">`,
    );
    expect(byName(nodes, 'Off')!.st).toEqual(['disabled']);
    expect(byName(nodes, 'Req')!.st).toEqual(['required']);
    expect(byName(nodes, 'Ro')!.st).toEqual(['readonly']);
    expect(byName(nodes, 'Menu')!.st).toEqual(['expanded']);
    (document.getElementById('f') as HTMLInputElement).focus();
    const o = await h!.req<Observation>('observe');
    expect(byName(o.nodes!, 'Focus')!.st).toEqual(['focused']);
  });

  it('includes boxes when asked (zero-size without layout)', async () => {
    await observe('open', '<button>A</button>');
    const o = await h!.req<Observation>('observe', { boxes: true });
    expect(o.nodes![0]!.box).toEqual([0, 0, 0, 0]);
    expect(o.vp).toEqual([innerWidth, innerHeight]);
    expect(o.url).toBe(location.href);
  });
});

describe('revisions and deltas', () => {
  it('keeps handles stable, then full, delta, and full again on a stale since', async () => {
    const nodes = await observe('open', '<button id="a">A</button><button id="b">B</button>');
    const first = await h!.req<Observation>('observe');
    expect(first.nodes!.map((n) => n.h)).toEqual(nodes.map((n) => n.h));
    expect(first.rev).toBe((await h!.req<Observation>('observe')).rev);

    const c = document.createElement('button');
    c.textContent = 'C';
    document.body.prepend(c);
    document.getElementById('b')!.textContent = 'B2';
    const delta = await h!.req<Observation>('observe', { since: first.rev });
    expect(delta.base).toBe(first.rev);
    expect(delta.rev).toBe(first.rev + 1);
    expect(delta.nodes).toBeUndefined();
    const applied = applyOps(first.nodes!, delta.ops!);
    expect(applied.map((n) => n.name)).toEqual(['C', 'A', 'B2']);
    expect(applied[1]!.h).toBe(nodes[0]!.h);

    const again = await h!.req<Observation>('observe', { since: first.rev });
    expect(again.ops).toBeUndefined();
    expect(again.nodes!.map((n) => n.name)).toEqual(['C', 'A', 'B2']);

    const empty = await h!.req<Observation>('observe', { since: again.rev });
    expect(empty.ops).toEqual([]);
  });

  it('sends evt ui to subscribed agents only, throttled', async () => {
    await observe('open', '<button>A</button>');
    await h!.attach(['observe'], 'a2', 'Two');
    expect(await h!.req('sub', { topics: ['ui', 'state'] })).toEqual({ topics: ['ui', 'state'] });
    expect(await code(h!.req('sub', { topics: ['grant'] }))).toBe('E_BAD_ARGS');
    await h!.req('observe');
    const b = document.createElement('button');
    b.textContent = 'B';
    document.body.append(b);
    b.textContent = 'B!';
    await sleep(250);
    const ui = h!.events.filter((e) => e.topic === 'ui');
    expect(ui.length).toBe(1);
    expect(ui[0]!.ag).toBe('a1');
    expect((ui[0]!.d as { rev: number }).rev).toBeGreaterThan(0);
    expect(await h!.req('unsub', { topics: ['ui'] })).toEqual({ topics: ['state'] });
  });
});

describe('targets and the overlay', () => {
  it('unknown, detached and malformed targets are E_NO_TARGET', async () => {
    const nodes = await observe('open', '<button id="a">A</button>');
    await h!.attach();
    expect(await code(h!.req('ui.click', { h: 'e999' }))).toBe('E_NO_TARGET');
    expect(await code(h!.req('ui.click', { h: '#nope' }))).toBe('E_NO_TARGET');
    expect(await code(h!.req('ui.click', { h: 'button#a' }))).toBe('E_NO_TARGET');
    const a = document.getElementById('a')!;
    a.remove();
    expect(await code(h!.req('ui.click', { h: nodes[0]!.h }))).toBe('E_NO_TARGET');
    document.body.append(a);
    expect(await h!.req('ui.click', { h: nodes[0]!.h })).toHaveProperty('rev');
    a.setAttribute('aria-hidden', 'true');
    expect(await code(h!.req('ui.click', { h: nodes[0]!.h }))).toBe('E_NO_TARGET');
  });

  it('the overlay is never in the tree and never a target, even with root = <html>', async () => {
    document.body.innerHTML = '<button>Page</button>';
    h = await connectVerified({ policy: 'open', root: document.documentElement });
    await h.attach();
    const { host } = overlay();
    expect(host.parentElement).toBe(document.documentElement);
    expect(host.getAttribute('data-reins')).toBe('ignore');
    host.setAttribute('data-reins-id', 'overlay');
    const o = await h.req<Observation>('observe');
    expect(o.nodes!.map((n) => n.name)).toEqual(['Page']);
    expect(await code(h.req('ui.click', { h: '#overlay' }))).toBe('E_NO_TARGET');
    expect(await code(h.req('show.highlight', { h: '#overlay' }))).toBe('E_NO_TARGET');
    expect((await h.req('read')).text).not.toMatch(/Pause|Stop|AI connected/);
  });
});
