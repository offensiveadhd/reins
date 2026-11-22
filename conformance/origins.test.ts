// SPEC section 5, "Origins": the origin of a URL, allowlist entries, and hello.surface.url,
// for pages that are not on a web origin (a file, an Electron app's own scheme).
// The vectors come from tools/make-vectors.mjs; the hub tests use raw sockets on port 0.
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { originAllowed, urlHasOrigin, urlOrigin } from '@reins/core';
import { UpgradeRefused, handshake } from './lib/wire.js';
import { AGENT_KEY, AGENT_KEY_2, startTestHub, testManifest, until } from './lib/hub.js';
import type { TestHub } from './lib/hub.js';

const vectors = JSON.parse(readFileSync(new URL('./vectors/origins.json', import.meta.url), 'utf8')) as {
  urlOrigin: { url: string; origin: string | null }[];
  allowed: { origin: string; entries: string[]; expect: boolean }[];
  surfaceUrl: { origin: string; url: string; expect: boolean }[];
};

let t: TestHub | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

const hello = (url: string) => ({ manifest: testManifest(), url, title: 'Notes' });

/** What a surface from `origin` claiming `url` gets: `welcome`, a bye code, or the HTTP status of a refused upgrade. */
async function surfaceAnswer(hub: TestHub, origin: string, url: string): Promise<string> {
  let c;
  try {
    c = await hub.open({ origin });
  } catch (e) {
    if (e instanceof UpgradeRefused) return `http ${e.status}`;
    throw e;
  }
  const hs = await handshake(c, { role: 'surface', surface: hello(url) });
  return hs.welcome ? 'welcome' : String((hs.answer as { code?: string }).code);
}

describe('vectors: origins (SPEC 5)', () => {
  it('VEC-ORIGIN urlOrigin gives every URL the origin section 5 defines', () => {
    for (const c of vectors.urlOrigin) expect(urlOrigin(c.url), c.url).toBe(c.origin);
  });

  it('VEC-ORIGIN originAllowed admits an origin by the entries of section 5', () => {
    for (const c of vectors.allowed) expect(originAllowed(c.origin, c.entries), `${c.origin} in ${JSON.stringify(c.entries)}`).toBe(c.expect);
  });

  it('VEC-ORIGIN urlHasOrigin says whether hello.surface.url has the connection origin', () => {
    for (const c of vectors.surfaceUrl) expect(urlHasOrigin(c.url, c.origin), `${c.url} of ${c.origin}`).toBe(c.expect);
  });
});

describe('SPEC 5: origins that are not web origins', () => {
  it('OR-1 the origin of a file: or app-scheme URL is computed, not taken from the URL parser of the engine', () => {
    // Node's parser calls both opaque. Chromium does not, so an in-page broker would differ.
    expect(new URL('file:///C:/app/index.html').origin).toBe('null');
    expect(new URL('app://notes/index.html').origin).toBe('null');
    expect(urlOrigin('file:///C:/app/index.html')).toBe('file://');
    expect(urlOrigin('app://notes/index.html')).toBe('app://notes');

    // An engine that reports an origin for these (as Chromium does for a registered scheme):
    // the answers must not move, and `*` must not start admitting an app origin.
    const desc = Object.getOwnPropertyDescriptor(URL.prototype, 'origin')!;
    Object.defineProperty(URL.prototype, 'origin', {
      configurable: true,
      get(this: URL) {
        const real = desc.get!.call(this) as string;
        if (real !== 'null') return real;
        return this.protocol === 'file:' ? 'file://' : `${this.protocol}//${this.host}`;
      },
    });
    try {
      expect(new URL('app://notes/index.html').origin).toBe('app://notes');
      for (const c of vectors.urlOrigin) expect(urlOrigin(c.url), c.url).toBe(c.origin);
      for (const c of vectors.allowed) expect(originAllowed(c.origin, c.entries), `${c.origin} in ${JSON.stringify(c.entries)}`).toBe(c.expect);
      for (const c of vectors.surfaceUrl) expect(urlHasOrigin(c.url, c.origin), `${c.url} of ${c.origin}`).toBe(c.expect);
    } finally {
      Object.defineProperty(URL.prototype, 'origin', desc);
    }
  });

  it('OR-2 the entry * admits web origins only: file://, an app origin and null are refused under it', async () => {
    t = await startTestHub({ surfaces: { origins: ['*'] } });
    expect(await surfaceAnswer(t, 'http://localhost:4321', 'http://localhost:4321/x')).toBe('welcome');
    for (const [origin, url] of [
      ['file://', 'file:///C:/app/index.html'],
      ['app://notes', 'app://notes/index.html'],
      ['null', 'reins-plain://notes/page.html'],
    ] as const) {
      // Refused at the upgrade (no role could take this origin) or at hello: never admitted.
      expect(['http 403', 'E_ORIGIN'], origin).toContain(await surfaceAnswer(t, origin, url));
    }
  });

  it('OR-3 file://, an app origin and null are admitted by an entry that names them, exact or scheme://host:*', async () => {
    t = await startTestHub({ surfaces: { origins: ['file://', 'app://notes', 'tool://panel:*', 'null'] } });
    expect(await surfaceAnswer(t, 'file://', 'file:///C:/Users/me/app/index.html')).toBe('welcome');
    expect(await surfaceAnswer(t, 'app://notes', 'app://notes/index.html#/settings')).toBe('welcome');
    expect(await surfaceAnswer(t, 'tool://panel', 'tool://panel/index.html')).toBe('welcome');
    expect(await surfaceAnswer(t, 'null', 'reins-plain://notes/page.html')).toBe('welcome');
    // A neighbour of each is not admitted.
    expect(['http 403', 'E_ORIGIN']).toContain(await surfaceAnswer(t, 'app://other', 'app://other/index.html'));
    expect(['http 403', 'E_ORIGIN']).toContain(await surfaceAnswer(t, 'app://notes.evil', 'app://notes.evil/index.html'));
    expect(['http 403', 'E_ORIGIN']).toContain(await surfaceAnswer(t, 'http://localhost:5173', 'http://localhost:5173/'));
  });

  it('OR-4 hello.surface.url of a file: or app-scheme page must have the connection origin', async () => {
    t = await startTestHub({ surfaces: { origins: ['file://', 'app://notes', 'null'] } });
    // An app origin: the same scheme, host and port.
    expect(await surfaceAnswer(t, 'app://notes', 'app://other/index.html')).toBe('E_ORIGIN');
    expect(await surfaceAnswer(t, 'app://notes', 'app://notes:8080/index.html')).toBe('E_ORIGIN');
    expect(await surfaceAnswer(t, 'app://notes', 'file:///C:/app/index.html')).toBe('E_ORIGIN');
    expect(await surfaceAnswer(t, 'app://notes', 'https://notes/index.html')).toBe('E_ORIGIN');
    // file:// covers every file: URL and nothing else.
    expect(await surfaceAnswer(t, 'file://', 'file://server/share/index.html')).toBe('welcome');
    expect(await surfaceAnswer(t, 'file://', 'app://notes/index.html')).toBe('E_ORIGIN');
    expect(await surfaceAnswer(t, 'file://', 'http://localhost:5173/')).toBe('E_ORIGIN');
    // An opaque origin does not say where its page came from: any URL without a web origin.
    expect(await surfaceAnswer(t, 'null', 'file:///C:/app/index.html')).toBe('welcome');
    expect(await surfaceAnswer(t, 'null', 'http://localhost:5173/')).toBe('E_ORIGIN');
  });

  it('OR-6 a nav report of a page on file:// or an app origin reaches the agents and the listing, as one of a web page does; one of another origin is dropped', async () => {
    for (const [origin, first, next, elsewhere] of [
      ['file://', 'file:///C:/app/index.html', 'file:///C:/app/index.html#/settings', 'app://notes/index.html'],
      ['app://notes', 'app://notes/index.html', 'app://notes/settings.html', 'app://other/settings.html'],
      ['app://-', 'app://-/index.html', 'app://-/settings.html', 'app://./settings.html'],
      ['http://localhost:5173', 'http://localhost:5173/menu', 'http://localhost:5173/cart', 'http://localhost:5174/cart'],
    ] as const) {
      t = await startTestHub({ surfaces: { origins: [origin] } });
      const page = await t.surface({ origin, surface: hello(first) });
      const agent = await t.agent();
      await agent.ok('surface.attach', { s: page.session, scopes: ['observe', 'nav'] });
      const heard = () => agent.frames.filter((f) => f.t === 'evt' && f.topic === 'nav').map((f) => f.d.url);
      page.send({ t: 'evt', topic: 'nav', d: { url: elsewhere, title: 'Elsewhere' } });
      page.send({ t: 'evt', topic: 'nav', d: { url: next, title: 'Two' } });
      await until(() => heard().length > 0, `${origin}: the nav event`);
      expect(heard(), origin).toEqual([next]);
      expect((await agent.ok('surfaces.list')).surfaces[0], origin).toMatchObject({ url: next, title: 'Two' });
      await t.close();
      t = undefined;
    }
  });

  it('OR-5 a credential names file:// and app origins like any other: where an agent page may connect from, and which surfaces it may see', async () => {
    t = await startTestHub({
      agents: [
        { kid: 'default', key: AGENT_KEY, origins: ['app://notes'], surfaces: ['app://notes'] },
        { kid: 'other', key: AGENT_KEY_2, origins: ['*'], surfaces: ['*'] },
      ],
      surfaces: { origins: ['file://', 'app://notes'] },
    });
    const filePage = await t.surface({ origin: 'file://', surface: hello('file:///C:/app/index.html') });
    const appPage = await t.surface({ origin: 'app://notes', surface: hello('app://notes/index.html') });

    // An agent that is a page of the app itself: its origin is on the credential.
    const inApp = await t.agent({ origin: 'app://notes' });
    const seen = (await inApp.ok('surfaces.list')).surfaces.map((s: { s: string }) => s.s);
    expect(seen).toEqual([appPage.session]);
    expect(seen).not.toContain(filePage.session);

    // `*` on a credential is web origins only, for connecting and for seeing surfaces.
    const c = await t.open({ origin: 'app://notes' });
    expect((await handshake(c, { role: 'agent', kid: 'other', key: AGENT_KEY_2 })).answer).toMatchObject({ t: 'bye', code: 'E_ORIGIN' });
    const outside = await t.agent({ kid: 'other', key: AGENT_KEY_2 });
    expect((await outside.ok('surfaces.list')).surfaces).toEqual([]);
  });
});
