// @vitest-environment happy-dom
// SPEC section 3 ("Carried socket", the carrier's side) and section 15 (`@reins/tab`): what
// the extension's service worker does with a tab, against stand-ins for the browser, and
// what the page code refuses. The real extension in a real browser is scripts/tab-check.mjs.
import { describe, expect, it } from 'vitest';
import { createDriver } from '@reins/driver';
import { mintPass } from '@reins/hub';
import { PAGE_HOSTS, Relay, loaderCode, loaderTag, loopbackHub, pasteCode, startCall } from '@reins/tab';
import { start as startInPage } from '../packages/tab/src/inpage.js';
import { fakeBrowser, settle } from './lib/tab.js';

const SHOP = 'https://shop.example/cart?item=7';
const SHOP_ORIGIN = 'https://shop.example';

async function handedOver(tabId = 1, url = SHOP) {
  const b = fakeBrowser();
  b.urls.set(tabId, url);
  b.open.add(tabId);
  const relay = new Relay(b);
  expect(await relay.adopt(tabId)).toEqual({ ok: true });
  return { b, relay };
}

describe('SPEC 3: the carrier', () => {
  it('CS-5 the extension states the origin the browser reports for the document, whatever the page sends, and dials a loopback hub only', async () => {
    const { b, relay } = await handedOver();
    const port = b.port(1);
    relay.connected(port);
    await settle();
    expect(port.ops()).toEqual(['start']);
    // The driver never opens the socket itself, and is told a loopback hub.
    expect([port.posted[0].cfg.mode, port.posted[0].cfg.transport, port.posted[0].cfg.hub]).toEqual(['hub', 'bridge', 'ws://127.0.0.1:7346/']);
    // The page side names another site for itself; nothing of that is carried.
    port.say({ op: 'hello', href: 'https://bank.example/login', title: 'Bank' });
    port.say({ op: 'open', ch: 1, kind: 'relay', origin: 'https://bank.example', url: 'ws://evil.example/' });
    expect(b.sockets.map((s) => [s.url, s.protocol])).toEqual([[`ws://127.0.0.1:7346/tab?origin=${encodeURIComponent(SHOP_ORIGIN)}`, 'reins.v1']]);

    // A document the browser sandboxed has the origin `null`, whatever its URL: that is what is stated.
    const boxed = await handedOver(2);
    const p2 = boxed.b.port(2, { origin: 'null' });
    boxed.relay.connected(p2);
    await settle();
    p2.say({ op: 'open', ch: 1, kind: 'relay' });
    expect(boxed.b.sockets.map((s) => s.url)).toEqual(['ws://127.0.0.1:7346/tab?origin=null']);

    // A hub that is not on this machine: the tab is not handed over, and a hub address that
    // was changed afterwards is not dialled.
    for (const hub of ['ws://example.com:7346/', 'wss://127.0.0.1:7346/', 'ws://127.0.0.1.example.com/', 'http://127.0.0.1:7346/', 'ws://user:pw@127.0.0.1:7346/', 'ws://192.168.1.4:7346/']) {
      const far = fakeBrowser();
      far.urls.set(1, SHOP);
      far.open.add(1);
      far.config = { hub };
      const r = new Relay(far);
      expect((await r.adopt(1)).ok, hub).toBe(false);
      expect(far.injected, hub).toEqual([]);

      const later = await handedOver();
      later.b.config = { hub };
      const p = later.b.port(1);
      later.relay.connected(p);
      await settle();
      p.say({ op: 'open', ch: 1, kind: 'relay' });
      expect(later.b.sockets, hub).toEqual([]);
      expect(p.posted.at(-1), hub).toMatchObject({ op: 'close', ch: 1, final: true });
    }
    // A channel of the other kind is a broker in the carrier, which the extension is not.
    port.say({ op: 'open', ch: 2, kind: 'link' });
    expect(port.posted.at(-1)).toMatchObject({ op: 'close', ch: 2, final: true });
    expect(b.sockets.length).toBe(1);
  });
});

describe('SPEC 3: a page with a pass, the page', () => {
  it('PS-1 the driver offers its pass as a second subprotocol of its socket, and never in the address it dials', async () => {
    // A socket that never opens, and writes down how it was asked for.
    const dials: { url: string; protocols: unknown }[] = [];
    class Recorder {
      readyState = 0;
      binaryType = '';
      onopen = null;
      onmessage = null;
      onclose = null;
      onerror = null;
      constructor(url: string, protocols: unknown) {
        dials.push({ url, protocols });
      }
      send(): void {}
      close(): void {
        this.readyState = 3;
      }
    }
    const w = window as unknown as { WebSocket: unknown };
    const saved = w.WebSocket;
    w.WebSocket = Recorder;
    const app = { id: 'browser-tab', name: 'shop.example', version: '0' };
    const pass = mintPass('k'.repeat(43));
    try {
      const d = createDriver({ app, hub: 'ws://127.0.0.1:7346/', pass, reconnect: false });
      d.connect().catch(() => {});
      await settle();
      expect(dials).toEqual([{ url: 'ws://127.0.0.1:7346/', protocols: ['reins.v1', `reins.pass.${pass}`] }]);
      d.disconnect();
      // Without a pass the socket is asked for as it always was.
      const plain = createDriver({ app, hub: 'ws://127.0.0.1:7346/', reconnect: false });
      plain.connect().catch(() => {});
      await settle();
      expect(dials[1]).toEqual({ url: 'ws://127.0.0.1:7346/', protocols: 'reins.v1' });
      plain.disconnect();
      // The page code hands it to the driver the same way, whatever hub it is given.
      const tab = startInPage({ hub: 'ws://localhost:9000', pass, quiet: true });
      await settle();
      expect(dials[2]).toEqual({ url: 'ws://localhost:9000/', protocols: ['reins.v1', `reins.pass.${pass}`] });
      tab.stop();
      for (const d2 of dials) expect(d2.url.includes(pass.split('.')[3]!), d2.url).toBe(false);
    } finally {
      w.WebSocket = saved;
    }
    // What is no pass is refused when the driver is made, not at every dial.
    for (const bad of ['', 'a pass', 'p1,x', 'x'.repeat(200), 'https://shop.example/?pass=1', 7 as unknown as string]) {
      expect(() => createDriver({ app, pass: bad }), String(bad)).toThrow(/not a pass/);
    }
    // And the texts that are printed carry it as an argument of the call, in no address.
    expect(startCall({ pass })).toBe(`ReinsTab.start({"pass":"${pass}"})`);
    expect(startCall({ hub: 'ws://localhost:9000', pass })).toBe(`ReinsTab.start({"hub":"ws://localhost:9000/","pass":"${pass}"})`);
    const loader = loaderCode({ src: 'https://cdn.example/reins-tab.js', pass });
    expect(loader).toContain(`ReinsTab.start({"pass":"${pass}"})`);
    expect(loader).toContain('s.src="https://cdn.example/reins-tab.js"');
    expect(() => startCall({ pass: 'not a pass' })).toThrow(/not a pass/);
    // A tag is kept in a page for longer than a pass lasts: it takes none.
    expect(loaderTag({ src: 'https://cdn.example/reins-tab.js', ...({ pass } as object) })).toBe('<script src="https://cdn.example/reins-tab.js" data-reins></script>');
  });
});

describe('SPEC 15: @reins/tab, the extension', () => {
  it('TB-1 a document gets a driver only in a tab the person handed over, only as the top-level document, and is told to stop when the tab is taken back', async () => {
    const b = fakeBrowser();
    b.urls.set(1, SHOP);
    b.urls.set(2, SHOP);
    b.open.add(1).add(2);
    const relay = new Relay(b);
    // Nothing was handed over: a document that asks is told to stop, and the worker runs its script nowhere.
    const early = b.port(1);
    relay.connected(early);
    await settle();
    expect(early.ops()).toEqual(['stop']);
    expect(early.disconnected).toBe(true);
    await relay.navigated(1);
    expect(b.injected).toEqual([]);

    expect(await relay.adopt(1)).toEqual({ ok: true });
    expect(b.injected).toEqual([1]);
    // The other tab was not handed over.
    const other = b.port(2);
    relay.connected(other);
    await settle();
    expect(other.ops()).toEqual(['stop']);
    // A frame inside the page, and a port that is not the content script's own, get nothing at all.
    const frame = b.port(1, { frameId: 3 });
    const stranger = b.port(1, {}, 'something-else');
    const noTab = b.port(1, { tab: {} });
    for (const p of [frame, stranger, noTab]) {
      relay.connected(p);
      await settle();
      expect(p.posted).toEqual([]);
      expect(p.disconnected).toBe(true);
    }
    // The top-level document of the tab that was handed over is the one that gets a driver.
    const top = b.port(1);
    relay.connected(top);
    await settle();
    expect(top.ops()).toEqual(['start']);
    expect(top.posted[0].cfg.app).toMatchObject({ id: 'browser-tab', name: 'shop.example' });
    expect((await relay.state(1)).adopted).toBe(true);

    // Taken back: the driver is told to stop for good, and the next document gets none.
    top.say({ op: 'open', ch: 1, kind: 'relay' });
    await relay.release(1);
    expect(top.ops().at(-1)).toBe('stop');
    expect(b.sockets[0]!.closed).toBe(true);
    expect((await relay.state(1)).adopted).toBe(false);
    expect(b.stored).toEqual({});
    const after = b.port(1);
    relay.connected(after);
    await settle();
    expect(after.ops()).toEqual(['stop']);
    await relay.navigated(1);
    expect(b.injected).toEqual([1]);
    // A page that cannot be handed over at all.
    for (const url of ['chrome://settings/', 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/popup.html', 'about:blank', 'devtools://devtools/x', undefined]) {
      if (url === undefined) b.urls.delete(3);
      else b.urls.set(3, url);
      expect((await relay.adopt(3)).ok, String(url)).toBe(false);
    }
    // And one the browser does not let the extension into is not left handed over.
    b.urls.set(4, SHOP);
    expect((await relay.adopt(4)).ok).toBe(false);
    expect((await relay.state(4)).adopted).toBe(false);
  });

  it('TB-2 a tab that shows a document of another origin gets no driver and is no longer handed over', async () => {
    const { b, relay } = await handedOver();
    const first = b.port(1);
    relay.connected(first);
    await settle();
    expect(first.ops()).toEqual(['start']);
    // The same site, another page: followed.
    first.drop();
    b.urls.set(1, 'https://shop.example/checkout');
    await relay.navigated(1);
    const same = b.port(1);
    relay.connected(same);
    await settle();
    expect(same.ops()).toEqual(['start']);
    // The tab leaves for another site, and the browser still lets the extension in there.
    same.drop();
    b.urls.set(1, 'https://bank.example/login');
    await relay.navigated(1);
    const elsewhere = b.port(1);
    relay.connected(elsewhere);
    await settle();
    expect(elsewhere.ops()).toEqual(['stop']);
    expect(b.sockets.length).toBe(0);
    expect((await relay.state(1)).adopted).toBe(false);
    expect(b.badges.get(1)).toBe('off');
    // Back on the first site it is still not handed over: only the person hands it over again.
    b.urls.set(1, SHOP);
    const back = b.port(1);
    relay.connected(back);
    await settle();
    expect(back.ops()).toEqual(['stop']);
    // Another scheme or port of the same host is another origin.
    for (const url of ['http://shop.example/cart', 'https://shop.example:8443/cart', 'https://www.shop.example/cart']) {
      const again = await handedOver();
      again.b.urls.set(1, url);
      const p = again.b.port(1);
      again.relay.connected(p);
      await settle();
      expect(p.ops(), url).toEqual(['stop']);
      expect((await again.relay.state(1)).adopted, url).toBe(false);
    }
    // Where the browser no longer lets the extension in at all, the tab is not handed over either.
    const shut = await handedOver();
    shut.b.open.delete(1);
    await shut.relay.navigated(1);
    expect((await shut.relay.state(1)).adopted).toBe(false);
  });

  it('TB-3 the page code and the texts that start it refuse a hub that is not on a loopback address', () => {
    const far = ['ws://example.com:7346', 'wss://127.0.0.1:7346', 'ws://127.0.0.1.example.com', 'ws://10.0.0.7:7346', 'http://127.0.0.1:7346', 'ws://user:pw@127.0.0.1:7346', 'not a url'];
    for (const hub of far) {
      expect(() => loopbackHub(hub, PAGE_HOSTS), hub).toThrow();
      // The page code itself, whoever calls it with whatever.
      expect(() => startInPage({ hub, quiet: true }), hub).toThrow();
      // And what the command prints never carries such an address.
      expect(() => startCall({ hub }), hub).toThrow();
      expect(() => pasteCode('/* bundle */', { hub }), hub).toThrow();
      expect(() => loaderCode({ src: 'https://cdn.example/reins-tab.js', hub }), hub).toThrow();
      expect(() => loaderTag({ src: 'https://cdn.example/reins-tab.js', hub }), hub).toThrow();
    }
    for (const hub of ['ws://127.0.0.1:7346', 'ws://localhost:9000/', 'ws://[::1]:7346']) expect(() => loopbackHub(hub, PAGE_HOSTS), hub).not.toThrow();
    expect(startCall({ hub: 'ws://127.0.0.1:7346' })).toBe('ReinsTab.start()');
    expect(startCall({ hub: 'ws://localhost:9000' })).toBe('ReinsTab.start({"hub":"ws://localhost:9000/"})');
  });
});
