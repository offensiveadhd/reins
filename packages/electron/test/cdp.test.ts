// The DevTools client: the pipe framing, commands and events, and the command line of
// `reins-electron`. No browser: streams and a recorded transport.
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { Cdp, CdpError, MAX_MESSAGE_BYTES, hubEndpoint, pipeTransport, sameBrowser } from '../src/cdp.js';
import type { CdpTransport } from '../src/cdp.js';
import { pagePolicy } from '../src/page-policy.js';
import { USAGE, UsageError, appIdFrom, inferredOrigin, originChooser, parseArgs, runElectron, urlMatcher } from '../src/run.js';

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 5));

describe('the debugging pipe', () => {
  it('ends every message with a zero byte, and reads messages split or joined in any way', async () => {
    const toBrowser = new PassThrough();
    const fromBrowser = new PassThrough();
    const t = pipeTransport(toBrowser, fromBrowser);
    const got: string[] = [];
    t.onmessage = (text) => got.push(text);

    t.send('{"id":1}');
    expect(toBrowser.read().toString('latin1')).toBe('{"id":1}\0');

    const bytes = Buffer.from('{"a":"é"}\0{"b":2}\0{"c":', 'utf8');
    // Cut inside the two-byte character, then deliver the rest with the start of a third message.
    fromBrowser.write(bytes.subarray(0, 7));
    fromBrowser.write(bytes.subarray(7));
    fromBrowser.write(Buffer.from('3}\0'));
    await tick();
    expect(got).toEqual(['{"a":"é"}', '{"b":2}', '{"c":3}']);

    let closed = 0;
    t.onclose = () => closed++;
    fromBrowser.destroy();
    await tick();
    expect(closed).toBe(1);
    expect(() => t.send('{}')).toThrow();
  });
});

describe('the debugging pipe and an app that sends too much', () => {
  /** A pipe whose reading end is driven by hand: no stream between the test and the handler. */
  function pipe(maxBytes?: number) {
    const from = new EventEmitter() as unknown as Readable & EventEmitter;
    let destroyed = 0;
    (from as unknown as { destroy(): void }).destroy = () => void destroyed++;
    const t = pipeTransport(new PassThrough(), from, maxBytes);
    const got: string[] = [];
    let closed = 0;
    t.onmessage = (text) => got.push(text);
    t.onclose = () => closed++;
    return { from, got, closed: () => closed, destroyed: () => destroyed };
  }

  it('closes when a message grows past the bound without ending, and holds nothing more', () => {
    expect(MAX_MESSAGE_BYTES).toBe(256 * 1024 * 1024);
    const p = pipe(1024);
    p.from.emit('data', Buffer.from('{"ok":1}\0'));
    p.from.emit('data', Buffer.alloc(600, 0x41));
    expect(p.closed()).toBe(0);
    p.from.emit('data', Buffer.alloc(600, 0x41));
    expect([p.got, p.closed(), p.destroyed()]).toEqual([['{"ok":1}'], 1, 1]);
    // What comes afterwards is not read, the end of the over-long message included.
    p.from.emit('data', Buffer.from('\0{"late":1}\0'));
    expect([p.got, p.closed()]).toEqual([['{"ok":1}'], 1]);
  });

  it('closes on a message that ends past the bound, and never throws out of the handler', () => {
    const p = pipe(1024);
    const big = Buffer.concat([Buffer.alloc(2000, 0x42), Buffer.from([0]), Buffer.from('{"after":1}\0')]);
    expect(() => p.from.emit('data', big)).not.toThrow();
    expect([p.got, p.closed()]).toEqual([[], 1]);
    // A message of exactly the bound is taken; a listener that throws does not end the pipe.
    const q = pipe(16);
    q.from.emit('data', Buffer.concat([Buffer.alloc(16, 0x43), Buffer.from([0])]));
    expect([q.got, q.closed()]).toEqual([['C'.repeat(16)], 0]);
    const r = pipe(64);
    const t = pipeTransport(new PassThrough(), r.from);
    t.onmessage = () => {
      throw new Error('a listener that fails');
    };
    expect(() => r.from.emit('data', Buffer.from('{}\0{}\0'))).not.toThrow();
  });
});

describe('Cdp', () => {
  function wired() {
    const sent: any[] = [];
    const t: CdpTransport = { onmessage: null, onclose: null, send: (text) => sent.push(JSON.parse(text)), close: () => t.onclose?.() };
    return { cdp: new Cdp(t), sent, t };
  }

  it('matches answers to commands by id, per session, and turns a protocol error into a CdpError', async () => {
    const { cdp, sent, t } = wired();
    const a = cdp.send('Browser.getVersion');
    const b = cdp.send('Runtime.evaluate', { expression: '1' }, 'S1');
    expect(sent).toEqual([
      { id: 1, method: 'Browser.getVersion', params: {} },
      { id: 2, method: 'Runtime.evaluate', params: { expression: '1' }, sessionId: 'S1' },
    ]);
    t.onmessage!(JSON.stringify({ id: 2, error: { code: -32000, message: 'Cannot find context' }, sessionId: 'S1' }));
    t.onmessage!(JSON.stringify({ id: 1, result: { product: 'Chrome/1' } }));
    expect(await a).toEqual({ product: 'Chrome/1' });
    await expect(b).rejects.toBeInstanceOf(CdpError);
    await expect(b).rejects.toThrow('Runtime.evaluate: Cannot find context');
  });

  it('hands events to every listener, and fails what is pending when the connection ends', async () => {
    const { cdp, t } = wired();
    const events: string[] = [];
    const off = cdp.on((e) => events.push(`${e.method}@${e.sessionId ?? 'browser'}`));
    cdp.on(() => {
      throw new Error('a listener that fails');
    });
    t.onmessage!(JSON.stringify({ method: 'Target.attachedToTarget', params: {} }));
    t.onmessage!(JSON.stringify({ method: 'Runtime.bindingCalled', params: {}, sessionId: 'S1' }));
    t.onmessage!('not json');
    off();
    t.onmessage!(JSON.stringify({ method: 'Target.detachedFromTarget', params: {} }));
    expect(events).toEqual(['Target.attachedToTarget@browser', 'Runtime.bindingCalled@S1']);

    const pending = cdp.send('Page.enable');
    let ended = 0;
    cdp.onClose(() => ended++);
    cdp.close();
    await expect(pending).rejects.toThrow('closed');
    await expect(cdp.send('Page.enable')).rejects.toThrow('closed');
    expect(ended).toBe(1);
    expect(cdp.closed).toBe(true);
  });
});

describe('reins-electron command line', () => {
  it('reads a command after --, or --attach, with the options of the hosted hub or of a hub elsewhere', () => {
    expect(parseArgs(['--port', '7400', '--allow-origin', 'file://', '--', 'C:\\Apps\\Notes.exe', '--flag', 'x'])).toMatchObject({
      command: 'C:\\Apps\\Notes.exe',
      commandArgs: ['--flag', 'x'],
      port: 7400,
      origins: ['file://'],
      announce: true,
      transport: 'auto',
    });
    expect(parseArgs(['--attach', '9222', '--no-announce'])).toMatchObject({ attach: '9222', announce: false });
    expect(parseArgs(['--hub', 'ws://127.0.0.1:7346', '--transport', 'bridge', '--surface-key-file', 'k', '--app-id', 'notes-app', '--', 'app'])).toMatchObject({ hub: 'ws://127.0.0.1:7346', transport: 'bridge', surfaceKeyFile: 'k', appId: 'notes-app' });
    for (const bad of [
      [],
      ['app.exe'],
      ['--'],
      ['--attach', '9222', '--', 'app.exe'],
      ['--attach', '9222', '--debug-port', '9222'],
      ['--hub', 'http://127.0.0.1:7346', '--', 'app'],
      ['--hub', 'ws://127.0.0.1:7346', '--allow-origin', 'file://', '--', 'app'],
      ['--transport', 'bridge', '--', 'app'],
      ['--port', '0', '--', 'app'],
      ['--app-id', 'Notes App', '--', 'app'],
      ['--nope', '--', 'app'],
    ]) {
      expect(() => parseArgs(bad), bad.join(' ')).toThrow(UsageError);
    }
  });

  it('offers the person no level that loosens unless --levels lists it, and every guarded scope unless --scopes narrows them', () => {
    expect(parseArgs(['--', 'app'])).toMatchObject({ levels: [] });
    expect(parseArgs(['--', 'app']).scopes).toBeUndefined();
    // Strict and Ask are always there; the flag keeps what loosens, in the order of the levels.
    expect(parseArgs(['--levels', 'bypass, ask,strict,auto', '--', 'app']).levels).toEqual(['auto', 'bypass']);
    expect(parseArgs(['--levels', 'strict', '--', 'app']).levels).toEqual([]);
    expect(parseArgs(['--levels', 'bypass', '--scopes', 'chat,observe', '--attach', '9222'])).toMatchObject({ levels: ['bypass'], scopes: ['observe', 'chat'] });
    for (const bad of [
      ['--levels', 'auto,everything', '--', 'app'],
      ['--scopes', 'observe,root', '--', 'app'],
      ['--scopes', ' , ', '--', 'app'],
      ['--levels'],
    ]) {
      expect(() => parseArgs(bad), bad.join(' ')).toThrow(UsageError);
    }
  });

  it('gives the adopted pages the guarded profile with those levels and scopes', () => {
    expect(pagePolicy()).toEqual({ profile: 'guarded', human: { levels: [] } });
    expect(pagePolicy({ levels: ['auto'], scopes: ['observe', 'chat'] })).toEqual({ profile: 'guarded', human: { levels: ['auto'] }, scopes: ['observe', 'chat'] });
    // A copy: what the caller does with its list afterwards changes nothing.
    const levels: ('auto' | 'strict')[] = ['auto'];
    const p = pagePolicy({ levels }) as { human: { levels: string[] } };
    levels.push('strict');
    expect(p.human.levels).toEqual(['auto']);
  });

  it('takes a hub only on a loopback address: the command dials it itself, with a page origin as Origin', () => {
    for (const ok of ['ws://127.0.0.1:7346', 'ws://localhost:7400/', 'ws://[::1]:7346', 'ws://127.9.9.9:1']) {
      expect(hubEndpoint(ok)).toBe(ok);
      expect(parseArgs(['--hub', ok, '--attach', '9222']).hub).toBe(ok);
    }
    for (const bad of ['ws://hub.evil.example:7346', 'ws://10.0.0.5:7346', 'ws://0.0.0.0:7346', 'ws://127.0.0.1.evil.example:7346', 'ws://localhost.evil.example:7346', 'ws://user:pw@127.0.0.1:7346', 'ws://127.0.0.1@evil.example:7346', 'wss://127.0.0.1:7346', 'http://127.0.0.1:7346', '127.0.0.1:7346', 'nonsense']) {
      expect(() => hubEndpoint(bad), bad).toThrow();
      expect(() => parseArgs(['--hub', bad, '--attach', '9222']), bad).toThrow(UsageError);
    }
  });

  it('never takes an opaque origin, or that of a web site elsewhere, from a page as the one to host a hub for', () => {
    for (const own of ['app://notes', 'file://', 'http://127.0.0.1:9120', 'http://localhost:3000', 'http://[::1]:8080']) expect(inferredOrigin(own), own).toBe(own);
    // An opaque origin says nothing about the page; a site on another machine is something the app shows, not the app.
    for (const not of ['null', 'https://accounts.example.com', 'http://intranet.example:8080', 'https://127.0.0.1.example.com', 'not an origin']) expect(inferredOrigin(not), not).toBeUndefined();
  });

  it('takes the origin of the hosted hub from the first pages only when they agree, whichever of them asked first', async () => {
    // One window, or several of one origin: that origin, for every page that asks, also later ones.
    const one = originChooser(60);
    const first = one.offer('app://notes');
    const again = one.offer('app://notes');
    expect(await first).toEqual({ origins: ['app://notes'] });
    expect(await again).toEqual({ origins: ['app://notes'] });
    expect(await one.offer('file://')).toEqual({ origins: ['app://notes'] });

    // Two windows of two origins that open together: no guess, in either order.
    for (const order of [['file://', 'app://notes'], ['app://notes', 'file://']]) {
      const two = originChooser(60);
      const answers = await Promise.all(order.map((o) => two.offer(o)));
      for (const a of answers) expect(a, order.join(' then ')).toEqual({ conflict: ['app://notes', 'file://'] });
    }
  });

  it('reads --match as an origin, or as a URL with what lies under it, never as a piece of text', () => {
    const port = urlMatcher('http://127.0.0.1:9120');
    for (const yes of ['http://127.0.0.1:9120/', 'http://127.0.0.1:9120/chat?x=1#top', 'http://127.0.0.1:9120/a/b']) expect(port(yes), yes).toBe(true);
    // The three ways a tab that went elsewhere still carried the text, and a few more.
    for (const no of [
      'https://bank.example/login?next=127.0.0.1:9120',
      'https://evil.example/#127.0.0.1:9120',
      'https://files.example/127.0.0.1:9120/index.html',
      'https://bank.example/login?next=http://127.0.0.1:9120',
      'http://127.0.0.1:9120.evil.example/',
      'http://127.0.0.1:91200/',
      'https://127.0.0.1:9120/',
      'http://user@evil.example/http://127.0.0.1:9120',
      'about:blank',
      '',
    ]) {
      expect(port(no), no).toBe(false);
    }
    // An app origin, and a file URL with what lies under it.
    expect(urlMatcher('app://notes')('app://notes/index.html')).toBe(true);
    expect(urlMatcher('app://notes')('app://notes.evil/index.html')).toBe(false);
    const dir = urlMatcher('file:///C:/app/');
    expect(dir('file:///C:/app/index.html')).toBe(true);
    expect(dir('file:///C:/app/sub/page.html#x')).toBe(true);
    expect(dir('file:///C:/apps/index.html')).toBe(false);
    expect(dir('file:///C:/Users/me/Downloads/C:/app/index.html')).toBe(false);
    // What lies under a path is that path and its segments, not what starts with the same letters; dots are resolved first.
    const under = urlMatcher('https://example.com/app');
    expect(under('https://example.com/app')).toBe(true);
    expect(under('https://example.com/app/settings')).toBe(true);
    expect(under('https://example.com/application')).toBe(false);
    expect(under('https://example.com/app/../admin')).toBe(false);
    // One file: that file.
    const file = urlMatcher('file:///C:/app/index.html');
    expect(file('file:///C:/app/index.html?x#y')).toBe(true);
    expect(file('file:///C:/app/other.html')).toBe(false);
    // What is neither is refused where it is written, with how to write it.
    for (const bad of ['127.0.0.1:9120', 'notes', 'data:text/html,x', 'http://127.0.0.1:9120/?token=1', 'http://127.0.0.1:9120/#top', '']) {
      expect(() => urlMatcher(bad), bad).toThrow();
      expect(() => parseArgs(['--match', bad, '--attach', '9222']), bad).toThrow(UsageError);
    }
    expect(parseArgs(['--match', 'http://127.0.0.1:9120', '--attach', '9222']).match).toBe('http://127.0.0.1:9120');
    expect(USAGE).toMatch(/--match <origin\|url>/);
  });

  it('gives no surface key to pages behind a debugging port, where any local program could read it back', () => {
    for (const port of [['--attach', '9222'], ['--debug-port', '9222', '--', 'app']]) {
      expect(() => parseArgs(['--hub', 'ws://127.0.0.1:7346', '--surface-key-file', 'k', ...port]), port.join(' ')).toThrow(/does not go with a debugging port/);
    }
    // With the pipe it is as before.
    expect(parseArgs(['--hub', 'ws://127.0.0.1:7346', '--surface-key-file', 'k', '--', 'app']).surfaceKeyFile).toBe('k');
  });

  it('knows the browser behind a port by its id, and an instance of the same app by product and user agent', () => {
    const a = { id: 'aaa', product: 'Chrome/156', userAgent: 'Mozilla/5.0 Notes/1.0 Electron/45' };
    expect(sameBrowser(a, { ...a })).toBe(true);
    // The app started itself again: another id, the same app.
    expect(sameBrowser(a, { ...a, id: 'bbb' })).toBe(true);
    // Another app on the same port.
    expect(sameBrowser(a, { id: 'ccc', product: 'Chrome/156', userAgent: 'Mozilla/5.0 Other/2.0 Electron/45' })).toBe(false);
    expect(sameBrowser(a, { id: 'ccc', product: 'Chrome/150', userAgent: a.userAgent })).toBe(false);
    // Nothing known yet: the command had only just started the app on a port it found free.
    expect(sameBrowser(undefined, { id: 'zzz', product: '', userAgent: '' })).toBe(true);
    // An empty user agent identifies nothing.
    expect(sameBrowser({ id: 'aaa', product: '', userAgent: '' }, { id: 'bbb', product: '', userAgent: '' })).toBe(false);
  });

  it('names the surface after the executable', () => {
    expect(appIdFrom('C:\\Program Files\\Notes App\\Notes App.exe')).toBe('notes-app');
    expect(appIdFrom('/opt/hermes/Hermes')).toBe('hermes');
    expect(appIdFrom('/usr/bin/42')).toBe('electron-app');
  });

  it('prints its usage, and stops with code 2 on a command line it does not understand', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (t: string) => out.push(t), err: (t: string) => err.push(t) };
    expect(await runElectron(['--help'], io)).toBe(0);
    expect(out.join('')).toContain('usage: reins-electron');
    expect(await runElectron(['--attach'], io)).toBe(2);
    expect(err.join('')).toContain('--attach needs a value');
    // A debugging port elsewhere is refused before anything is connected or started.
    err.length = 0;
    expect(await runElectron(['--attach', '192.0.2.10:9222', '--bundle', import.meta.filename], io)).toBe(1);
    expect(err.join('')).toContain('refusing the debugging port at 192.0.2.10');
  });
});
