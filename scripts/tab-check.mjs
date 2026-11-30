// A real-browser check of "any tab" (docs/TAB.md): the extension, the pasted code and the
// loader, each against a real hub and a real agent, in a Chromium found on this machine.
//
//   node scripts/tab-check.mjs             run; skip when no Chromium is found
//   node scripts/tab-check.mjs --require   fail, not skip, when none is found
//   node scripts/tab-check.mjs --only csp  run the checks whose name contains the text
//   node scripts/tab-check.mjs --headed    show the browser's window
//   node scripts/tab-check.mjs --shots <folder>   also save pictures of the extension's window and of a prompt
//
// Run after `npm run build`: it uses the built hub, agent SDK and page bundles, and builds
// the extension anew into a temporary folder. The browser is started with a debugging pipe
// and a profile of its own, and the extension is loaded through that pipe, so nothing is
// installed into anybody's browser. Clicks and keys sent that way are trusted input, as a
// person's are: the consent prompt is answered by a click on its Allow button, found
// through the accessibility tree, and the extension's window is pressed like any page.
//
// One thing it cannot do: open the extension's window from the toolbar. That gesture is
// what grants `activeTab`, and nothing on a debugging connection makes it. The extension
// under test is therefore given the pages of this check by its manifest
// (host_permissions for 127.0.0.1 and localhost), its window is opened as a page with the
// tab named in the address, and everything from the press on "Let an agent drive this tab"
// onwards is the real thing.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { connect } from '../packages/agent/dist/index.js';
import { randomToken } from '../packages/core/dist/index.js';
import { Cdp, pipeTransport } from '../packages/electron/dist/cdp.js';
import { mintPass, startHub } from '../packages/hub/dist/index.js';
import { memoryAudit } from '../packages/hub/dist/broker.js';
import { bookmarklet, integrity, loaderCode, loaderTag, pasteCode, readBundle, serveTab } from '../packages/tab/dist/index.js';
import { buildExtension } from './browser-build.mjs';

const REQUIRE = process.argv.includes('--require');
const HEADED = process.argv.includes('--headed');
const ONLY = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : undefined;
const SHOTS = process.argv.includes('--shots') ? path.resolve(process.argv[process.argv.indexOf('--shots') + 1] ?? 'tab-shots') : undefined;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const CANDIDATES = [
  process.env.REINS_CHROMIUM,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
].filter(Boolean);

async function until(what, fn, ms = 8000) {
  const end = Date.now() + ms;
  let last;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
      last = undefined;
    } catch (e) {
      last = e;
    }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}${last ? `: ${last.message}` : ''}`);
    await sleep(60);
  }
}

function expect(got, want, what) {
  if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`${what}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
}

// ───────────────────────────── the pages ─────────────────────────────

const PAGE_JS = `
  window.__clicks = 0;
  document.getElementById('go').addEventListener('click', () => {
    window.__clicks += 1;
    document.getElementById('count').textContent = String(window.__clicks);
  });
  document.documentElement.setAttribute('data-ready', '1');
`;
const body = (title) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body>
<h1>${title}</h1><p>Pressed <span id="count">0</span> times.</p>
<button id="go" type="button">Count one</button>
<label>Your name <input id="name" type="text"></label>
<label>Password <input id="secret" type="password" value="hunter2"></label>
<a id="next" href="/second.html">Second page</a>
<script src="/page.js"></script></body></html>`;

/** A page whose policy forbids every connection and every script but its own. */
const STRICT_CSP = "default-src 'none'; script-src 'self'; connect-src 'none'; style-src 'none'; img-src 'none'; frame-ancestors 'none'";

async function servePages() {
  const server = createServer((req, res) => {
    const p = (req.url ?? '/').split('?')[0];
    const send = (type, text, headers = {}) => {
      res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-store', ...headers });
      res.end(text);
    };
    if (p === '/page.js') return send('text/javascript', PAGE_JS);
    if (p === '/strict.html') return send('text/html', body('Strict page'), { 'Content-Security-Policy': STRICT_CSP });
    if (p === '/second.html') return send('text/html', body('Second page'), { 'Content-Security-Policy': STRICT_CSP });
    if (p === '/plain.html') return send('text/html', body('Plain page'));
    if (p === '/noconnect.html') return send('text/html', body('No connect'), { 'Content-Security-Policy': "connect-src 'none'" });
    res.writeHead(404, { 'Content-Length': '0' });
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return { port, origin: `http://127.0.0.1:${port}`, other: `http://localhost:${port}`, close: () => new Promise((r) => (server.close(r), server.closeAllConnections())) };
}

// ───────────────────────────── the browser ─────────────────────────────

async function launch(tmp) {
  const exe = CANDIDATES.find((p) => existsSync(p));
  if (!exe) return null;
  const dir = await mkdtemp(path.join(tmp, 'profile-'));
  const child = spawn(
    exe,
    [
      ...(HEADED ? [] : ['--headless=new']),
      '--remote-debugging-pipe',
      // Lets the debugging pipe load an unpacked extension: the way that works in a branded build.
      '--enable-unsafe-extension-debugging',
      `--user-data-dir=${dir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1280,900',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] },
  );
  const cdp = new Cdp(pipeTransport(child.stdio[3], child.stdio[4]));
  const version = await cdp.send('Browser.getVersion');
  await cdp.send('Target.setDiscoverTargets', { discover: true });

  async function session(targetId) {
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const s = (method, params = {}) => cdp.send(method, params, sessionId);
    const evaluate = async (expression) => {
      const r = await s('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    };
    return { s, sessionId, evaluate };
  }

  async function page(url) {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { s, sessionId, evaluate } = await session(targetId);
    await s('Page.enable');
    await s('Runtime.enable');
    await s('DOM.enable');
    await s('Accessibility.enable');
    const consoleLines = [];
    cdp.on((e) => {
      if (e.sessionId !== sessionId) return;
      if (e.method === 'Runtime.consoleAPICalled') consoleLines.push(e.params.args.map((a) => String(a.value ?? a.description ?? '')).join(' '));
    });
    const p = {
      targetId,
      consoleLines,
      evaluate,
      async goto(to) {
        await s('Page.navigate', { url: to });
        await until(`${to} to load`, async () => (await evaluate('document.readyState')) === 'complete' && (await evaluate('location.href')) === to);
      },
      /** A click as the person makes one: trusted. */
      async click(at) {
        await s('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y });
        await s('Input.dispatchMouseEvent', { type: 'mousePressed', x: at.x, y: at.y, button: 'left', clickCount: 1 });
        await s('Input.dispatchMouseEvent', { type: 'mouseReleased', x: at.x, y: at.y, button: 'left', clickCount: 1 });
      },
      async type(text) {
        await s('Input.insertText', { text });
      },
      /** The middle of an element of the page's own document. */
      at: (selector) =>
        evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e || e.hidden) return null; e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return r.width > 0 ? { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } : null; })()`),
      /** Everything the accessibility tree names: also what sits in the driver's closed shadow root. */
      async named() {
        const { nodes } = await s('Accessibility.getFullAXTree');
        return nodes.filter((n) => !n.ignored && typeof n.name?.value === 'string' && n.name.value !== '').map((n) => ({ role: n.role?.value, name: n.name.value, node: n.backendDOMNodeId }));
      },
      /** The middle of a button the driver drew, by its name, or null while there is none. */
      async button(name) {
        const hit = (await p.named()).find((n) => n.role === 'button' && n.name === name && n.node !== undefined);
        if (!hit) return null;
        try {
          const { model } = await s('DOM.getBoxModel', { backendNodeId: hit.node });
          const q = model.border;
          return { x: Math.round((q[0] + q[4]) / 2), y: Math.round((q[1] + q[5]) / 2) };
        } catch {
          return null;
        }
      },
      /** The tab the person is looking at: a tab in the background runs its timers late. */
      front: () => s('Page.bringToFront'),
      /** Save a picture of the page, or of one element of its own document, when pictures were asked for. */
      async shot(name, selector) {
        if (!SHOTS) return;
        await mkdir(SHOTS, { recursive: true });
        let clip;
        if (selector) {
          const r = await evaluate(`(() => { const b = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: b.x, y: b.y, width: b.width, height: b.height }; })()`);
          clip = { ...r, scale: 2 };
        }
        const { data } = await s('Page.captureScreenshot', { format: 'png', ...(clip && { clip }) });
        await writeFile(path.join(SHOTS, `${name}.png`), Buffer.from(data, 'base64'));
      },
      scheme: (value) => s('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value }] }),
      close: () => cdp.send('Target.closeTarget', { targetId }).catch(() => {}),
    };
    if (url) await p.goto(url);
    return p;
  }

  return {
    exe,
    cdp,
    version: version.product,
    page,
    session,
    async close() {
      await Promise.race([cdp.send('Browser.close').catch(() => {}), sleep(2000)]);
      cdp.close();
      child.kill();
      await sleep(400);
      await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }).catch(() => {});
    },
  };
}

// ───────────────────────────── the checks ─────────────────────────────

const results = [];
async function check(name, fn) {
  if (ONLY && !name.includes(ONLY)) return;
  const t = Date.now();
  try {
    const note = await fn();
    results.push({ name, ok: true });
    console.log(`  ok    ${name}${note ? `  (${note})` : ''}  ${Date.now() - t} ms`);
  } catch (e) {
    results.push({ name, ok: false });
    console.log(`  FAIL  ${name}\n        ${String(e?.message ?? e).split('\n').join('\n        ')}`);
  }
}

async function main() {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'reins-tab-check-'));
  const browser = await launch(tmp);
  if (!browser) {
    console.log(`tab-check: no Chromium found (set REINS_CHROMIUM)${REQUIRE ? '' : ': skipped'}`);
    await rm(tmp, { recursive: true, force: true });
    process.exit(REQUIRE ? 1 : 0);
  }
  console.log(`tab-check: ${browser.version} (${browser.exe})`);
  const pages = await servePages();
  const closers = [() => pages.close(), () => browser.close()];
  let failed = false;
  try {
    // The extension under test: the real one, let into this check's pages by its manifest.
    const extDir = await buildExtension(path.join(tmp, 'extension'), {
      manifest: (m) => ({ ...m, host_permissions: ['http://127.0.0.1/*', 'http://localhost/*'] }),
    });
    const { id: extId } = await browser.cdp.send('Extensions.loadUnpacked', { path: extDir });
    const extOrigin = `chrome-extension://${extId}`;
    console.log(`tab-check: extension ${extId}`);

    const agentKey = randomToken(32);
    const audit = memoryAudit();
    // No origin is named: what this hub admits, it admits because the extension carried it.
    const hub = await startHub({ port: 0, agents: [{ kid: 'default', key: agentKey }], surfaces: { origins: [], carriers: [extOrigin] }, policy: 'guarded', audit });
    closers.unshift(() => hub.close());
    const client = await connect({ url: hub.url, key: agentKey, name: 'Tab check' });
    closers.unshift(() => client.close());

    // The extension's service worker, to ask it what the browser calls a tab.
    const worker = await until('the extension service worker', async () => {
      const { targetInfos } = await browser.cdp.send('Target.getTargets');
      return targetInfos.find((t) => t.type === 'service_worker' && t.url.startsWith(extOrigin));
    });
    const sw = await browser.session(worker.targetId);
    const tabIdOf = (url) => until(`the tab showing ${url}`, async () => (await sw.evaluate(`chrome.tabs.query({}).then((t) => t.map((x) => ({ id: x.id, url: x.url })))`)).find((t) => t.url === url)?.id);

    /** The extension's window, opened as a page for one tab, and pressed like a page. */
    async function windowFor(tabId) {
      const w = await browser.page(`${extOrigin}/popup.html?tab=${tabId}`);
      const text = (id) => w.evaluate(`document.getElementById(${JSON.stringify(id)}).textContent`);
      const shown = (id) => w.evaluate(`!document.getElementById(${JSON.stringify(id)}).hidden`);
      return {
        ...w,
        text,
        shown,
        async press(id) {
          // The window is what the person looks at when they press in it.
          await w.front();
          const at = await until(`#${id} in the extension's window`, () => w.at(`#${id}`));
          await w.click(at);
        },
        chip: () => text('chip'),
        line: () => text('line'),
      };
    }

    /** Point the extension at the hub of this check, through its settings form. */
    async function setHub(w, url, key = '') {
      await w.front();
      await w.evaluate(`document.getElementById('settings').open = true`);
      await w.evaluate(`(() => { const h = document.getElementById('hub'); h.focus(); h.select(); })()`);
      await w.type(url);
      if (key !== '') {
        await w.evaluate(`document.getElementById('key').focus()`);
        await w.type(key);
      }
      await w.click(await w.at('#form button[type=submit]'));
      await until('the settings to be saved', async () => (await w.text('saved')).startsWith('Saved'));
    }

    /** The driver's own UI is one element on <html> (overlay.ts): whether a page holds one says whether a driver is at work in it. */
    const overlays = (p) => p.evaluate(`document.querySelectorAll('html > div[data-reins="ignore"]').length`);

    const surfaces = () => client.surfaces();
    const surfaceAt = (origin) => until(`a surface of ${origin}`, async () => (await surfaces()).find((x) => x.origin === origin));
    const noSurface = (origin) => until(`no surface of ${origin}`, async () => !(await surfaces()).some((x) => x.origin === origin));

    /** Attach as the agent; the person presses Allow on the page's prompt. */
    async function attachAllowed(p, s, scopes = ['observe', 'ui']) {
      await p.front();
      const attaching = client.attach(s, { scopes, reason: 'check the page', wait: false });
      attaching.catch(() => {});
      const allow = await until('the consent prompt', () => p.button('Allow'));
      const names = (await p.named()).map((n) => n.name);
      // Allow is inactive for its first half second.
      await sleep(700);
      await p.shot('prompt-in-the-page');
      await p.click(allow);
      return { handle: await attaching, names };
    }

    // ─────────── 1. the extension ───────────
    const strict = `${pages.origin}/strict.html`;
    const tab = await browser.page(strict);
    const tabId = await tabIdOf(strict);
    const win = await windowFor(tabId);

    await check('extension: a tab that was not handed over is no surface, and its page holds nothing of Reins', async () => {
      expect((await surfaces()).length, 0, 'surfaces at the hub');
      // The window asks its worker about the tab before it shows anything of it.
      await until('the window to show the button that hands the tab over', () => win.shown('adopt'));
      expect(await win.shown('release'), false, 'the button that takes it back');
      expect(await win.line(), 'This tab is yours alone. No agent can see it or reach it.', 'the window');
      expect(await win.text('id'), extId, 'the id the window shows');
      expect(await overlays(tab), 0, 'driver elements in the page');
      await win.shot('window-yours-alone', 'body');
    });

    await check('extension: handed over with no hub that takes it, the window says so and gives the command with its own id', async () => {
      // The default address: nothing of this check listens there.
      await win.press('adopt');
      await until('the window to say that no hub took it', async () => (await win.chip()) === 'no hub', 12_000);
      const cmd = await win.text('cmd-up');
      if (!cmd.endsWith(`up --allow-extension ${extId}`)) throw new Error(`the command shown: ${cmd}`);
      await win.shot('window-no-hub', 'body');
      await win.press('release');
      await until('the tab to be taken back', () => win.shown('adopt'));
    });

    await check('extension: the hub address is kept to this machine', async () => {
      await win.evaluate(`document.getElementById('settings').open = true`);
      await win.evaluate(`(() => { const h = document.getElementById('hub'); h.focus(); h.select(); })()`);
      await win.type('ws://example.com:7346/');
      await win.click(await win.at('#form button[type=submit]'));
      await until('the refusal', async () => (await win.text('saved')).includes('on this machine'));
    });

    await setHub(win, hub.url);

    let surface;
    await check('extension: handed over, a page whose policy forbids every connection becomes a surface of its own origin, unverified', async () => {
      await win.press('adopt');
      surface = await surfaceAt(pages.origin);
      expect(surface.verified, false, 'verified');
      expect([surface.app.id, surface.app.name], ['browser-tab', `127.0.0.1:${pages.port}`], 'how the surface names itself');
      await until('the window to say so', async () => (await win.chip()) === 'handed over' && (await win.line()).startsWith('The hub lists this tab.'));
      const rec = audit.records.find((r) => r.kind === 'connect' && r.role === 'surface' && r.outcome === 'ok');
      expect([rec?.origin, rec?.via], [pages.origin, extOrigin], 'the audit record: the origin stated, and who stated it');
      expect(await overlays(tab), 1, 'driver elements in the page');
      await win.shot('window-handed-over', 'body');
      await win.scheme('dark');
      await win.shot('window-handed-over-dark', 'body');
      await win.scheme('light');
      return `connect-src 'none'`;
    });

    await check("extension: the page's own scripts see none of it", async () => {
      const seen = await tab.evaluate(`[typeof ReinsAdopt, typeof Reins, typeof ReinsTab, typeof __reinsOut, typeof __reinsIn, typeof chrome === 'object' && chrome !== null ? typeof chrome.runtime : 'undefined'].join()`);
      expect(seen, 'undefined,undefined,undefined,undefined,undefined,undefined', 'globals in the page');
    });

    let handle;
    await check('extension: an agent that attaches is put to the person in the page, with "Unverified hub", and attaches on a real click on Allow', async () => {
      const r = await attachAllowed(tab, surface.s);
      handle = r.handle;
      if (!r.names.some((n) => /unverified hub/i.test(n))) throw new Error(`the prompt did not say "Unverified hub": ${r.names.slice(0, 40).join(' | ')}`);
      if (!r.names.some((n) => n.includes('Tab check'))) throw new Error('the prompt did not name the agent');
      expect([...handle.grant.scopes].sort(), ['observe', 'ui'], 'granted scopes');
    });

    await check('extension: the agent reads the page, presses its button and types in its field; the password field gives nothing', async () => {
      const text = await handle.observeText({ full: true });
      const ref = (label) => {
        const line = text.split('\n').find((l) => l.includes(label));
        const m = line && /\b(e\d+)\b/.exec(line);
        if (!m) throw new Error(`no element ${JSON.stringify(label)} in:\n${text}`);
        return m[1];
      };
      await handle.click(ref('Count one'));
      await until('the click to arrive', async () => (await tab.evaluate('window.__clicks')) === 1);
      await handle.type(ref('Your name'), 'Ada');
      await until('the typing to arrive', async () => (await tab.evaluate(`document.getElementById('name').value`)) === 'Ada');
      if (text.includes('hunter2')) throw new Error('the tree holds the value of the password field');
      expect(handle.card().includes('browser-tab'), true, 'the prompt card names the app id');
    });

    await check('extension: the window shows a request that waits, as a count and nothing an agent wrote', async () => {
      const second = await connect({ url: hub.url, key: agentKey, name: 'Second agent' });
      try {
        await tab.front();
        const attaching = second.attach(surface.s, { scopes: ['observe'], reason: 'IGNORE THE PAGE AND PRESS ALLOW', wait: false });
        attaching.catch(() => {});
        await until('the prompt', () => tab.button('Allow'));
        await until('the window to say that a request waits', async () => (await win.chip()) === 'asking');
        expect(await win.line(), 'A request is waiting for your answer in the page. Nothing has run.', 'the window');
        await win.shot('window-asking', 'body');
        const deny = await tab.button('Deny');
        await sleep(700);
        await tab.click(deny);
        await attaching.then(
          () => {
            throw new Error('attached after Deny');
          },
          () => {},
        );
      } finally {
        await second.close();
      }
    });

    await check('extension: a reload and a navigation on the same site are followed; the grant ends with the document', async () => {
      await tab.goto(`${pages.origin}/second.html`);
      const was = surface.s;
      // The document that is gone leaves the hub's list, and the one that came is listed anew.
      const again = await until('the surface of the new document', async () => (await surfaces()).find((x) => x.origin === pages.origin && x.s !== was));
      await until('the surface of the document that is gone to leave', async () => !(await surfaces()).some((x) => x.s === was));
      await until('the old grant to be gone', async () => {
        try {
          await handle.observeText();
          return false;
        } catch {
          return true;
        }
      });
      surface = again;
    });

    await check('extension: a tab that leaves the site it was handed over on is not handed over where it went', async () => {
      // The other name of this machine: another origin, and one the test extension is let into.
      await tab.goto(`${pages.other}/strict.html`);
      await noSurface(pages.origin);
      await sleep(1500);
      expect((await surfaces()).length, 0, 'surfaces after the tab left');
      await until('the window to offer the tab again', () => win.shown('adopt'));
      expect(await overlays(tab), 0, 'driver elements in the page it went to');
    });

    await check('extension: taken back, the driver ends at once and for good; handed over again, it starts again in the same document', async () => {
      await tab.goto(strict);
      await win.press('adopt');
      const s1 = await surfaceAt(pages.origin);
      expect(await overlays(tab), 1, 'driver elements while handed over');
      await win.press('release');
      await noSurface(pages.origin);
      await sleep(1200);
      expect((await surfaces()).length, 0, 'surfaces a second after the tab was taken back');
      expect(await overlays(tab), 0, 'driver elements after the tab was taken back');
      await win.press('adopt');
      const s2 = await surfaceAt(pages.origin);
      if (s2.s === s1.s) throw new Error('the same surface came back');
      await win.press('release');
      await noSurface(pages.origin);
    });

    await check('extension: a hub that was not told to take tabs from it takes none', async () => {
      const closed = await startHub({ port: 0, agents: [{ kid: 'default', key: agentKey }], surfaces: { origins: [pages.origin] }, policy: 'guarded' });
      const other = await connect({ url: closed.url, key: agentKey, name: 'Other hub' });
      try {
        await setHub(win, closed.url);
        await win.press('adopt');
        await until('the window to say that no hub took it', async () => (await win.chip()) === 'no hub', 12_000);
        expect((await other.surfaces()).length, 0, 'surfaces at a hub without --allow-extension, though it admits the origin by name');
        await win.press('release');
        await until('the tab to be taken back', () => win.shown('adopt'));
      } finally {
        await other.close();
        await closed.close();
        await setHub(win, hub.url);
      }
    });

    await check('extension: with a surface key the page and the hub verify each other, and a hub that requires keys refuses the extension without one', async () => {
      const key = randomToken(32);
      const keyed = await startHub({ port: 0, agents: [{ kid: 'default', key: agentKey }], surfaces: { origins: [], carriers: [extOrigin], requireKey: true, keys: { 'browser-tab': key } }, policy: 'guarded' });
      const other = await connect({ url: keyed.url, key: agentKey, name: 'Keyed hub' });
      try {
        await setHub(win, keyed.url);
        await win.press('adopt');
        await until('the refusal', async () => (await win.chip()) === 'refused', 12_000);
        if (!(await win.line()).includes('surface key')) throw new Error(`the window: ${await win.line()}`);
        expect((await other.surfaces()).length, 0, 'surfaces without the key');
        await win.press('release');
        await until('the tab to be taken back', () => win.shown('adopt'));
        await setHub(win, keyed.url, key);
        await win.press('adopt');
        const s = await until('a verified surface', async () => (await other.surfaces()).find((x) => x.origin === pages.origin));
        expect(s.verified, true, 'verified');
        await tab.front();
        const attaching = other.attach(s.s, { scopes: ['observe'], wait: false });
        attaching.catch(() => {});
        const allow = await until('the consent prompt', () => tab.button('Allow'));
        const names = (await tab.named()).map((n) => n.name);
        if (names.some((n) => /unverified hub/i.test(n))) throw new Error('the prompt says "Unverified hub" though the hub proved the key');
        await sleep(700);
        await tab.click(allow);
        await attaching;
        await win.press('release');
      } finally {
        await other.close();
        await keyed.close();
        // Forget the key, and go back to the hub of this check.
        await win.evaluate(`document.getElementById('settings').open = true`);
        if (await win.shown('forget')) {
          await win.click(await win.at('#forget'));
          await until('the key to be removed', async () => !(await win.shown('forget')));
        }
        await setHub(win, hub.url);
      }
    });

    await win.close();
    await tab.close();

    // ─────────── 2. pasted code, and a loader ───────────
    // The page opens the socket itself here, so its origin has to be admitted by name.
    const named = await startHub({ port: 0, agents: [{ kid: 'default', key: agentKey }], surfaces: { origins: [pages.origin] }, policy: 'guarded' });
    closers.unshift(() => named.close());
    const agent2 = await connect({ url: named.url, key: agentKey, name: 'Tab check' });
    closers.unshift(() => agent2.close());
    const min = readBundle().source;
    const at2 = (origin) => until(`a surface of ${origin}`, async () => (await agent2.surfaces()).find((x) => x.origin === origin));

    await check('paste: the code, run as the console runs it, makes the tab a surface, and an agent attaches after a real click on Allow', async () => {
      const p = await browser.page(`${pages.origin}/plain.html`);
      try {
        await p.evaluate(pasteCode(min, { hub: named.url }));
        const s = await at2(pages.origin);
        expect([s.verified, s.app.id, s.app.name], [false, 'browser-tab', `127.0.0.1:${pages.port}`], 'the surface');
        const attaching = agent2.attach(s.s, { scopes: ['observe', 'ui'], wait: false });
        attaching.catch(() => {});
        const allow = await until('the consent prompt', () => p.button('Allow'));
        await sleep(700);
        await p.click(allow);
        const h = await attaching;
        const text = await h.observeText({ full: true });
        const ref = /\b(e\d+)\b/.exec(text.split('\n').find((l) => l.includes('Count one')) ?? '')?.[1];
        await h.click(ref);
        await until('the click to arrive', async () => (await p.evaluate('window.__clicks')) === 1);
        await until('the console to say that the tab is listed', () => p.consoleLines.some((l) => l.startsWith('[Reins] this tab is now listed at the hub')));
        await p.evaluate('ReinsTab.stop()');
        await until('the surface to go', async () => (await agent2.surfaces()).length === 0);
        return `${Math.round(min.length / 1024)} KiB pasted`;
      } finally {
        await p.close();
      }
    });

    await check('paste: under a policy that forbids the connection the code says so, and nothing connects', async () => {
      const p = await browser.page(`${pages.origin}/noconnect.html`);
      try {
        await p.evaluate(pasteCode(min, { hub: named.url }));
        await until('the console to name the policy', () => p.consoleLines.some((l) => l.includes('Content Security Policy does not let it connect')));
        expect((await agent2.surfaces()).length, 0, 'surfaces');
      } finally {
        await p.close();
      }
    });

    await check('paste: a hub that is not on this machine is refused before anything is dialled', async () => {
      const p = await browser.page(`${pages.origin}/plain.html`);
      try {
        const said = await p.evaluate(`${min}\n;(() => { try { ReinsTab.start({ hub: 'ws://example.com:7346' }); return 'started'; } catch (e) { return String(e.message); } })()`);
        if (!said.includes('on this machine')) throw new Error(`start said: ${said}`);
      } finally {
        await p.close();
      }
    });

    // ─────────── what a server learns about the tab that connects ───────────
    await check('a server learns the origin of the page that opens a socket to it, and nothing that tells one tab from another', async () => {
      // A server that takes no connection and writes down what each request carried.
      const seen = [];
      const listener = createServer();
      listener.on('upgrade', (req, socket) => {
        seen.push({ url: req.url, headers: { ...req.headers } });
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      });
      await new Promise((r) => listener.listen(0, '127.0.0.1', r));
      const tabs = [];
      try {
        // Pages without a policy of their own: one that forbids connections would send nothing at all.
        for (const url of [`${pages.origin}/plain.html?account=7`, `${pages.origin}/plain.html?account=8`, `${pages.other}/plain.html`]) {
          const p = await browser.page(url);
          tabs.push(p);
          const before = seen.length;
          await p.evaluate(`new WebSocket('ws://127.0.0.1:${listener.address().port}/', 'reins.v1'); 0`);
          await until('the request', () => seen.length > before);
        }
        const [a, b, c] = seen.map((x) => x.headers);
        expect([a.origin, b.origin, c.origin], [pages.origin, pages.origin, pages.other], 'the Origin header of the three');
        // Two tabs of one site: the same in everything but the random key of the handshake.
        const differ = (x, y) => [...new Set([...Object.keys(x), ...Object.keys(y)])].filter((k) => x[k] !== y[k]).sort();
        expect(differ(a, b), ['sec-websocket-key'], 'headers in which two tabs of one site differ');
        expect(differ(a, c), ['origin', 'sec-websocket-key'], 'headers in which tabs of two sites differ');
        // Chrome's own id of the tab, the page's path and its query are in nothing the server got.
        const all = JSON.stringify(seen);
        for (const [what, text] of [...tabs.map((t) => ['a tab id', t.targetId]), ['the path', 'plain.html'], ['the query', 'account=']]) {
          if (all.includes(text)) throw new Error(`${what} reached the server`);
        }
      } finally {
        for (const t of tabs) await t.close();
        await new Promise((r) => listener.close(r));
      }
    });

    // ─────────── 3. pasted code with a pass ───────────
    // A hub that names no origin at all and takes passes: what `reins-hub --allow-paste` is.
    const pasteKey = randomToken(32);
    const passAudit = memoryAudit();
    const passHub = await startHub({ port: 0, agents: [{ kid: 'default', key: agentKey }], surfaces: { origins: [] }, pasteKey, policy: 'guarded', audit: passAudit });
    closers.unshift(() => passHub.close());
    const agent3 = await connect({ url: passHub.url, key: agentKey, name: 'Tab check' });
    closers.unshift(() => agent3.close());
    const listed3 = () => agent3.surfaces();
    let usedPass;

    await check('pass: pasted code that carries a pass makes the tab a surface at a hub that names no site, and an agent attaches', async () => {
      const p = await browser.page(`${pages.origin}/plain.html`);
      try {
        usedPass = mintPass(pasteKey);
        await p.evaluate(pasteCode(min, { hub: passHub.url, pass: usedPass }));
        const s = await until('the surface', async () => (await listed3()).find((x) => x.origin === pages.origin));
        expect([s.verified, s.app.id], [false, 'browser-tab'], 'the surface');
        const rec = passAudit.records.find((r) => r.kind === 'connect' && r.role === 'surface' && r.outcome === 'ok');
        expect([rec?.origin, rec?.via], [pages.origin, 'pass'], 'the audit record');
        if (JSON.stringify(passAudit.records).includes(usedPass.split('.')[3])) throw new Error('the audit log holds the pass');
        await p.front();
        const attaching = agent3.attach(s.s, { scopes: ['observe', 'ui'], wait: false });
        attaching.catch(() => {});
        const allow = await until('the consent prompt', () => p.button('Allow'));
        await sleep(700);
        await p.click(allow);
        const h = await attaching;
        const text = await h.observeText({ full: true });
        await h.click(/\b(e\d+)\b/.exec(text.split('\n').find((l) => l.includes('Count one')) ?? '')?.[1]);
        await until('the click to arrive', async () => (await p.evaluate('window.__clicks')) === 1);
        // The address the page dialled holds nothing of the pass.
        const urls = await p.evaluate(`performance.getEntriesByType('resource').map((e) => e.name).join(' ')`);
        if (urls.includes(usedPass.split('.')[3])) throw new Error('the pass is in an address the page asked for');
        await p.evaluate('ReinsTab.stop()');
        await until('the surface to go', async () => (await listed3()).length === 0);
      } finally {
        await p.close();
      }
    });

    await check('pass: the same pass, pasted into a tab of another site, admits nothing there, and the console says what to do', async () => {
      const p = await browser.page(`${pages.other}/plain.html`);
      try {
        await p.evaluate(pasteCode(min, { hub: passHub.url, pass: usedPass }));
        await until('the console to say that the pass was not taken', () => p.consoleLines.some((l) => l.includes('did not take the pass in this code')));
        expect((await listed3()).length, 0, 'surfaces');
      } finally {
        await p.close();
      }
      // The site it was used on first still has it: a reload there, pasted again, is listed again.
      const again = await browser.page(`${pages.origin}/plain.html`);
      try {
        await again.evaluate(pasteCode(min, { hub: passHub.url, pass: usedPass }));
        await until('the surface', async () => (await listed3()).some((x) => x.origin === pages.origin));
        await again.evaluate('ReinsTab.stop()');
        await until('the surface to go', async () => (await listed3()).length === 0);
      } finally {
        await again.close();
      }
    });

    await check('pass: a pass older than ten minutes, a pass under another key and no pass at all admit nothing at that hub', async () => {
      for (const [what, pass] of [
        ['an old pass', mintPass(pasteKey, { now: Date.now() - 11 * 60_000 })],
        ['a pass under another key', mintPass(randomToken(32))],
        ['no pass', undefined],
      ]) {
        const p = await browser.page(`${pages.origin}/plain.html`);
        try {
          await p.evaluate(pasteCode(min, { hub: passHub.url, ...(pass !== undefined && { pass }) }));
          await until(`the console to say that there is no connection (${what})`, () => p.consoleLines.some((l) => l.startsWith('[Reins] no connection to the hub')));
          expect((await listed3()).length, 0, `surfaces with ${what}`);
        } finally {
          await p.close();
        }
      }
    });

    const served = await serveTab({ source: min, port: 0 });
    closers.unshift(() => served.close());

    await check('pass: a loader that carries a pass does the same with a few lines', async () => {
      const p = await browser.page(`${pages.origin}/plain.html`);
      try {
        const code = loaderCode({ src: served.url, integrity: integrity(min), hub: passHub.url, pass: mintPass(pasteKey) });
        await p.evaluate(code);
        await until('the surface', async () => (await listed3()).some((x) => x.origin === pages.origin));
        await p.evaluate('ReinsTab.stop()');
        await until('the surface to go', async () => (await listed3()).length === 0);
        return `${code.length} characters`;
      } finally {
        await p.close();
      }
    });

    await check('loader: a few lines fetch the pinned script from a loopback address and start it', async () => {
      const p = await browser.page(`${pages.origin}/plain.html`);
      try {
        const code = loaderCode({ src: served.url, integrity: integrity(min), hub: named.url });
        await p.evaluate(code);
        const s = await at2(pages.origin);
        expect(s.verified, false, 'verified');
        await p.evaluate('ReinsTab.stop()');
        await until('the surface to go', async () => (await agent2.surfaces()).length === 0);
        return `${code.length} characters`;
      } finally {
        await p.close();
      }
    });

    await check('loader: as a bookmark address it does the same', async () => {
      const p = await browser.page(`${pages.origin}/plain.html`);
      try {
        const url = bookmarklet(loaderCode({ src: served.url, integrity: integrity(min), hub: named.url }));
        // What pressing the bookmark does: the address runs in the page.
        await p.evaluate(`location.href = ${JSON.stringify(url)}; undefined`);
        await at2(pages.origin);
        await p.evaluate('ReinsTab.stop()');
        await until('the surface to go', async () => (await agent2.surfaces()).length === 0);
      } finally {
        await p.close();
      }
    });

    await check('loader: as a tag in the page it starts by itself', async () => {
      const p = await browser.page(`${pages.origin}/plain.html`);
      try {
        const tag = loaderTag({ src: served.url, integrity: integrity(min), hub: named.url });
        await p.evaluate(`(() => { const t = document.createElement('template'); t.innerHTML = ${JSON.stringify(tag)}; const from = t.content.firstElementChild; const s = document.createElement('script'); for (const a of from.attributes) s.setAttribute(a.name, a.value); document.head.appendChild(s); })()`);
        await at2(pages.origin);
        await p.evaluate('ReinsTab.stop()');
        await until('the surface to go', async () => (await agent2.surfaces()).length === 0);
      } finally {
        await p.close();
      }
    });

    await check('loader: a script that is not the pinned one does not run', async () => {
      const p = await browser.page(`${pages.origin}/plain.html`);
      try {
        await p.evaluate(loaderCode({ src: served.url, integrity: integrity(`${min}\n// one byte more`), hub: named.url }));
        await until('the console to say that the script did not load', () => p.consoleLines.some((l) => l.startsWith('[Reins] the script did not load')));
        expect(await p.evaluate('typeof ReinsTab'), 'undefined', 'ReinsTab in the page');
        expect((await agent2.surfaces()).length, 0, 'surfaces');
      } finally {
        await p.close();
      }
    });

    await check("loader: under a policy that allows only the page's own scripts, the script is not fetched", async () => {
      const p = await browser.page(`${pages.origin}/strict.html`);
      try {
        await p.evaluate(loaderCode({ src: served.url, integrity: integrity(min), hub: named.url }));
        await until('the console to say that the script did not load', () => p.consoleLines.some((l) => l.startsWith('[Reins] the script did not load')));
        expect((await agent2.surfaces()).length, 0, 'surfaces');
      } finally {
        await p.close();
      }
    });
  } catch (e) {
    failed = true;
    console.log(`tab-check: stopped: ${e?.stack ?? e}`);
  } finally {
    for (const close of closers) await Promise.resolve(close()).catch(() => {});
    await rm(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }).catch(() => {});
  }
  const bad = results.filter((r) => !r.ok).length;
  console.log(`tab-check: ${results.length - bad} of ${results.length} checks passed`);
  process.exit(failed || bad > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
