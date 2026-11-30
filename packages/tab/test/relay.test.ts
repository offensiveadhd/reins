// The extension's service worker as a relay: frames between a document and the hub, what it
// reads of the handshake, the badge, and the beat that keeps a document's lease.
import { describe, expect, it } from 'vitest';
import { Relay, tabApp, tabOrigin } from '../src/index.js';
import { fakeBrowser, settle } from '../../../conformance/lib/tab.js';

const URL_ = 'https://shop.example/cart';

async function live() {
  const b = fakeBrowser();
  b.urls.set(1, URL_);
  b.open.add(1);
  const relay = new Relay(b);
  expect(await relay.adopt(1)).toEqual({ ok: true });
  const port = b.port(1);
  relay.connected(port);
  await settle();
  port.say({ op: 'open', ch: 1, kind: 'relay' });
  return { b, relay, port, ws: b.sockets[0]! };
}

describe('Relay: frames', () => {
  it('holds what the page sends until the socket is open, then carries text and bytes both ways', async () => {
    const { port, ws } = await live();
    port.say({ op: 'data', ch: 1, t: '{"t":"hello"}' });
    port.say({ op: 'data', ch: 1, b: btoa('\x00\x01\xff') });
    expect(ws.sent).toEqual([]);
    expect(ws.binaryType).toBe('arraybuffer');
    ws.open();
    expect(ws.sent[0]).toBe('{"t":"hello"}');
    expect([...(ws.sent[1] as Uint8Array)]).toEqual([0, 1, 255]);
    expect(port.posted.at(-1)).toEqual({ op: 'opened', ch: 1 });
    ws.receive('{"t":"res","id":1}');
    expect(port.posted.at(-1)).toEqual({ op: 'data', ch: 1, t: '{"t":"res","id":1}' });
    ws.receive(new Uint8Array([9, 8, 7]).buffer);
    expect(port.posted.at(-1)).toEqual({ op: 'data', ch: 1, b: btoa('\x09\x08\x07') });
    port.say({ op: 'data', ch: 1, t: 'after' });
    expect(ws.sent[2]).toBe('after');
    // A channel the page closes, and one it never opened.
    port.say({ op: 'data', ch: 5, t: 'nowhere' });
    port.say({ op: 'close', ch: 1 });
    expect(ws.closed).toBe(true);
    const before = port.posted.length;
    ws.receive('late');
    ws.end();
    expect(port.posted.length).toBe(before);
  });

  it('gives a channel up when the page sends more than it will hold before the socket opens', async () => {
    const { port, ws } = await live();
    for (let i = 0; i < 300; i++) port.say({ op: 'data', ch: 1, t: 'x' });
    expect(ws.closed).toBe(true);
    expect(port.posted.at(-1)).toEqual({ op: 'close', ch: 1 });
  });

  it('ignores what is not a message of the page code', async () => {
    const { b, port } = await live();
    const before = port.posted.length;
    for (const junk of ['not json', '[]', '"text"', '{"op":"data"}', '{"op":"open","ch":"1","kind":"relay"}', '{"op":"open","ch":1.5,"kind":"relay"}', '{"op":"data","ch":1,"b":"%%%"}', '{"op":"hello"}', '{"op":"status","text":"x"}']) port.say(junk);
    port.say({ op: 'open', ch: 1, kind: 'relay' });
    expect(b.sockets.length).toBe(1);
    expect(port.posted.length).toBe(before);
  });
});

describe('Relay: what the window is told', () => {
  it('reads the handshake, and nothing after it: welcome is connected, bye is refused with its code', async () => {
    const { b, relay, port, ws } = await live();
    expect(await relay.state(1)).toMatchObject({ adopted: true, origin: 'https://shop.example', live: true, link: 'connecting' });
    ws.open();
    ws.receive('{"t":"challenge","v":["0.2"],"nonce":"n"}');
    expect((await relay.state(1)).link).toBe('connecting');
    ws.receive('{"t":"welcome","v":"0.2","session":"s1","role":"surface"}');
    expect((await relay.state(1)).link).toBe('connected');
    // Later frames are the page's business: a text that looks like a refusal changes nothing.
    ws.receive('{"t":"evt"}');
    ws.receive('{"t":"bye","code":"E_ORIGIN"}');
    expect((await relay.state(1)).link).toBe('connected');
    ws.end();
    expect((await relay.state(1)).link).toBe('idle');
    // The driver dials again: a socket of its own, read from its first frame again.
    port.say({ op: 'open', ch: 2, kind: 'relay' });
    expect(b.sockets.length).toBe(2);
    expect((await relay.state(1)).link).toBe('connecting');
    b.sockets[1]!.open();
    b.sockets[1]!.receive('{"t":"bye","code":"E_BUSY"}');
    expect(await relay.state(1)).toMatchObject({ link: 'refused', code: 'E_BUSY' });
  });

  it('says refused with the code the hub gave, cleaned, and unreachable when the socket never opened', async () => {
    const a = await live();
    a.ws.open();
    a.ws.receive('{"t":"challenge"}');
    a.ws.receive('{"t":"bye","code":"E_AUTH<script>","msg":"surface key required"}');
    a.ws.end();
    expect(await a.relay.state(1)).toMatchObject({ link: 'refused', code: 'E_AUTH' });
    expect(a.b.badges.get(1)).toBe('waiting');

    const c = await live();
    c.ws.end();
    expect((await c.relay.state(1)).link).toBe('unreachable');
    expect(c.port.posted.at(-1)).toEqual({ op: 'close', ch: 1 });
    // The hub's own goodbye at shutdown is no refusal.
    const d = await live();
    d.ws.open();
    d.ws.receive('{"t":"bye","code":"OK","msg":"hub shutting down"}');
    expect((await d.relay.state(1)).link).toBe('connecting');
  });

  it('shows on the button whether the tab is connected and whether a request waits, as counts', async () => {
    const { b, relay, port, ws } = await live();
    expect(b.badges.get(1)).toBe('waiting');
    ws.open();
    ws.receive('{"t":"welcome"}');
    expect(b.badges.get(1)).toBe('on');
    port.say({ op: 'attention', asking: 1, waiting: 0, front: false, note: 'press allow' });
    expect(b.badges.get(1)).toBe('asking');
    expect(await relay.state(1)).toMatchObject({ asking: 1, waiting: 0 });
    port.say({ op: 'attention', asking: 0, waiting: 250, front: true });
    expect(await relay.state(1)).toMatchObject({ asking: 0, waiting: 99 });
    port.say({ op: 'attention', asking: -1, waiting: 'many' });
    expect(b.badges.get(1)).toBe('on');
    // The document goes; the tab stays handed over and waits for the next one.
    port.drop();
    await settle();
    expect(ws.closed).toBe(true);
    expect(b.badges.get(1)).toBe('waiting');
    expect(await relay.state(1)).toMatchObject({ adopted: true, live: false, link: 'idle' });
    await relay.removed(1);
    expect(b.badges.get(1)).toBe('off');
    expect(b.stored).toEqual({});
  });
});

describe('Relay: the lease and the worker that was asleep', () => {
  it('tells every live document that it runs, answers a ping, and stops the beat with the last document', async () => {
    const { b, port } = await live();
    expect(b.beating()).toBe(true);
    b.beat();
    expect(port.posted.at(-1)).toEqual({ op: 'alive' });
    const n = port.posted.length;
    port.say({ op: 'ping' });
    expect(port.posted.length).toBe(n + 1);
    port.drop();
    await settle();
    expect(b.beating()).toBe(false);
  });

  it('knows a handed-over tab again after it was put to sleep: from its notes, not from memory', async () => {
    const first = await live();
    // A new worker, with what the old one kept in the session's storage.
    const b = fakeBrowser();
    b.stored = { ...first.b.stored };
    b.urls.set(1, URL_);
    b.open.add(1);
    const relay = new Relay(b);
    const port = b.port(1);
    relay.connected(port);
    // What the document sends before the worker has read its notes is not lost.
    port.say({ op: 'open', ch: 7, kind: 'relay' });
    await settle();
    expect(port.ops()).toEqual(['start']);
    expect(b.sockets.length).toBe(1);
  });

  it('a second document of one tab takes the place of the first', async () => {
    const { b, relay, ws } = await live();
    const next = b.port(1);
    relay.connected(next);
    await settle();
    expect(ws.closed).toBe(true);
    expect(next.ops()).toEqual(['start']);
  });

  it('passes the surface key to the document, and only when one is stored', async () => {
    const without = await live();
    expect('key' in without.port.posted[0].cfg).toBe(false);
    const b = fakeBrowser();
    b.urls.set(1, URL_);
    b.open.add(1);
    b.config = { hub: 'ws://localhost:9000', key: 'k'.repeat(43) };
    const relay = new Relay(b);
    await relay.adopt(1);
    const port = b.port(1);
    relay.connected(port);
    await settle();
    expect(port.posted[0].cfg).toMatchObject({ hub: 'ws://localhost:9000/', key: 'k'.repeat(43), levels: [], by: 'the Reins extension' });
  });
});

describe('what a tab is', () => {
  it('only a page of the web or a local file can be handed over', () => {
    expect(tabOrigin('https://shop.example/cart')).toBe('https://shop.example');
    expect(tabOrigin('http://127.0.0.1:5173/')).toBe('http://127.0.0.1:5173');
    expect(tabOrigin('file:///C:/notes.html')).toBe('file://');
    for (const url of ['chrome://extensions/', 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/x.html', 'about:blank', 'data:text/html,hi', 'view-source:https://shop.example', 'blob:https://shop.example/1', 'ftp://files.example/x', '', undefined]) {
      expect(tabOrigin(url), String(url)).toBe(url === 'blob:https://shop.example/1' ? 'https://shop.example' : undefined);
    }
  });

  it('a tab names itself after its host, under one app id', () => {
    expect(tabApp('https://shop.example')).toMatchObject({ id: 'browser-tab', name: 'shop.example', version: '0' });
    expect(tabApp('http://127.0.0.1:5173').name).toBe('127.0.0.1:5173');
    expect(tabApp('file://').name).toBe('Local file');
  });
});
