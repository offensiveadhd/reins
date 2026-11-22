#!/usr/bin/env node
// Drives the built site in headless Chrome and says what it found.
//
//   node site/tools/verify.mjs [--shots <folder>] [--base /reins/] [--only pages|playground]
//
// It serves site/dist on a free loopback port, then:
//   - loads every kind of page in a wide light, a wide dark and a 360 px wide window, and
//     checks for console errors (a Content Security Policy violation is one), failed
//     requests, requests to any other host, sideways scrolling and layout shift;
//   - uses the search dialog and the theme button;
//   - runs the playground end to end with real mouse and keyboard input: the attach prompt,
//     an action, Pause and Resume, the prompt for a sensitive action, the panel the
//     indicator opens (a level raised through its confirm step, a rule, a scope switch),
//     the chat with the scripted assistant, the Console as a second agent and the relay
//     switch, "Always allow" on a prompt, the inspector, Stop, the audit tab, the same
//     script under the kiosk and the open profile, keys at a prompt (the card holds the
//     focus, a typed key locks the keyboard out, the keyboard alone still answers), a card
//     taller than the window, and what the person tightened staying on the next grant.
//
// The Reins overlay lives in a closed shadow root, shown in the browser's top layer, so its
// controls are found through the accessibility tree (as docs/media/film/record.mjs does) and
// pressed with the mouse at the place they are drawn. Nothing here calls into the overlay.
// Needs Chrome and puppeteer-core (see chrome.mjs). --shots saves screenshots; --base checks
// the site under a subfolder.
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch } from './chrome.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : fallback;
};
const shots = arg('shots', undefined);
const only = arg('only', undefined);
let base = arg('base', '/');
if (!base.endsWith('/')) base += '/';
if (shots) mkdirSync(resolve(shots), { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
/** Chat messages whose Enter had to be pressed again (see say()). */
const enterAgain = [];
const pass = (name, detail = '') => {
  results.push({ ok: true, name });
  console.log(`  ok    ${name}${detail ? `  (${detail})` : ''}`);
};
const fail = (name, detail = '') => {
  results.push({ ok: false, name, detail });
  console.log(`  FAIL  ${name}${detail ? `: ${detail}` : ''}`);
};
const check = (cond, name, detail = '') => (cond ? pass(name, detail) : fail(name, detail));
const flat = (s, n = 90) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

// ── a preview server on a free port ──
const port = await new Promise((done) => {
  const s = createServer();
  s.listen(0, '127.0.0.1', () => {
    const p = s.address().port;
    s.close(() => done(p));
  });
});
const server = spawn(process.execPath, [join(here, 'serve.mjs'), '--port', String(port), '--base', base], { stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((done, bad) => {
  server.stdout.once('data', done);
  server.once('exit', () => bad(new Error('the preview server did not start: build the site first')));
});
const origin = `http://127.0.0.1:${port}`;
const url = (path) => `${origin}${base}${path}`;

const browser = await launch();
let failed = false;
try {
  // ───────────────────────── pages ─────────────────────────
  const PAGES = [
    ['home', ''],
    ['wiki front page', 'wiki/index.html'],
    ['wiki page', 'wiki/concepts/consent.html'],
    ['wiki page with includes', 'wiki/reference/methods.html'],
    ['permission levels', 'wiki/concepts/permission-levels.html'],
    ['chat', 'wiki/concepts/chat.html'],
    ['electron guide page', 'wiki/guides/electron.html'],
    ['adopting an electron app', 'wiki/guides/adopting-an-electron-app.html'],
    ['claude and hermes', 'wiki/guides/claude-and-hermes.html'],
    ['chat from a claude code subagent', 'wiki/guides/chat-in-claude-code.html'],
    ['serve chat', 'wiki/guides/chat-serve.html'],
    ['hermes desktop plugin', 'wiki/guides/hermes-desktop-plugin.html'],
    ['command line', 'wiki/reference/cli.html'],
    ['specification', 'wiki/reference/specification.html'],
    ['security model', 'wiki/reference/security-model.html'],
    ['the chat guide', 'wiki/reference/chat-guide.html'],
    ['the electron guide', 'wiki/reference/electron-guide.html'],
    ['conformance suite', 'wiki/implementers/conformance-suite.html'],
    ['vector page', 'wiki/implementers/vectors/seal.html'],
    ['levels vector page', 'wiki/implementers/vectors/levels.html'],
    ['requirements index', 'wiki/implementers/requirements.html'],
    ['troubleshooting', 'wiki/guides/troubleshooting.html'],
    ['playground', 'playground.html'],
    ['404', 'no/such/page.html'],
  ];
  const VIEWS = [
    ['wide light', { width: 1280, height: 800 }, 'light'],
    ['wide dark', { width: 1280, height: 800 }, 'dark'],
    ['360 px', { width: 360, height: 740 }, 'light'],
  ];

  /** A page that records what goes wrong while it is used. */
  async function open(path, viewport, scheme) {
    const page = await browser.newPage();
    await page.setViewport({ ...viewport, deviceScaleFactor: 1 });
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: scheme }]);
    const seen = { errors: [], foreign: [], failed: [] };
    page.on('console', (m) => {
      // the 404 page is asked for at an address that does not exist: the browser logs that as an error
      if (path.includes('no/such/page') && /status of 404/.test(m.text())) return;
      if (m.type() === 'error' || /Content Security Policy|Refused to/i.test(m.text())) seen.errors.push(m.text().slice(0, 200));
    });
    page.on('pageerror', (e) => seen.errors.push(`uncaught: ${String(e.message).slice(0, 200)}`));
    page.on('request', (r) => {
      const u = r.url();
      if (!u.startsWith(origin) && !u.startsWith('data:') && !u.startsWith('about:')) seen.foreign.push(u.slice(0, 120));
    });
    page.on('requestfailed', (r) => {
      // the browser cancels the rest of a video once it has the first frames
      if (r.failure()?.errorText !== 'net::ERR_ABORTED') seen.failed.push(`${r.url().slice(origin.length)} ${r.failure()?.errorText}`);
    });
    page.on('response', (r) => {
      if (r.status() >= 400 && !(r.status() === 404 && r.url().includes('no/such/page'))) seen.failed.push(`${r.url().slice(origin.length)} ${r.status()}`);
    });
    await page.evaluateOnNewDocument(() => {
      window.__cls = 0;
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) if (!e.hadRecentInput) window.__cls += e.value;
      }).observe({ type: 'layout-shift', buffered: true });
    });
    await page.goto(url(path), { waitUntil: 'networkidle0' });
    return { page, seen };
  }

  if (only === undefined || only === 'pages') {
    console.log('pages');
    for (const [label, path] of PAGES) {
      for (const [view, viewport, scheme] of VIEWS) {
        const { page, seen } = await open(path, viewport, scheme);
        await sleep(350);
        // scroll through the page so that lazy images load and late shifts show
        await page.evaluate(async () => {
          const step = innerHeight;
          for (let y = 0; y < document.documentElement.scrollHeight; y += step) {
            scrollTo(0, y);
            await new Promise((r) => setTimeout(r, 40));
          }
          // every image the page asked for has arrived, or has failed, before anything is judged
          await Promise.race([
            Promise.all([...document.images].map((i) => (i.complete ? null : new Promise((r) => i.addEventListener('load', r, { once: true }) || i.addEventListener('error', r, { once: true }))))),
            new Promise((r) => setTimeout(r, 8000)),
          ]);
          scrollTo(0, 0);
        });
        await sleep(250);
        const m = await page.evaluate(() => ({
          overflow: document.documentElement.scrollWidth - innerWidth,
          cls: window.__cls,
          h1: document.querySelectorAll('h1').length,
          broken: [...document.images].filter((i) => !i.complete || i.naturalWidth === 0).map((i) => i.currentSrc || i.getAttribute('src')),
          bg: getComputedStyle(document.body).backgroundColor,
        }));
        const problems = [];
        if (seen.errors.length) problems.push(`console: ${seen.errors.join(' | ')}`);
        if (seen.foreign.length) problems.push(`requests to another host: ${seen.foreign.join(', ')}`);
        if (seen.failed.length) problems.push(`failed requests: ${seen.failed.join(', ')}`);
        if (m.overflow > 0) problems.push(`scrolls sideways by ${m.overflow}px`);
        if (m.cls > 0.02) problems.push(`layout shift ${m.cls.toFixed(3)}`);
        if (m.h1 !== 1) problems.push(`${m.h1} h1 elements`);
        if (m.broken.length) problems.push(`broken images: ${m.broken.join(', ')}`);
        check(problems.length === 0, `${label}, ${view}`, problems.length ? problems.join('; ') : `shift ${m.cls.toFixed(3)}, background ${m.bg}`);
        // the short pages are saved whole, the long ones as their first screen
        if (shots) await page.screenshot({ path: join(resolve(shots), `${label.replace(/\W+/g, '-')}--${view.replace(/\W+/g, '-')}.png`), fullPage: ['home', 'wiki front page', 'playground', '404'].includes(label) });
        await page.close();
      }
    }

    // ───────────────────────── search and theme ─────────────────────────
    console.log('search and theme');
    {
      const { page, seen } = await open('wiki/index.html', { width: 1280, height: 800 }, 'light');
      await page.keyboard.press('/');
      await page.waitForSelector('dialog.search[open]', { timeout: 5000 });
      await page.type('#search-input', 'E_PAUSED');
      await page.waitForSelector('#search-results li', { timeout: 5000 });
      const hits = await page.$$eval('#search-results li a', (as) => as.map((a) => ({ href: a.getAttribute('href'), text: a.textContent.slice(0, 60) })));
      check(hits.length > 3, 'search finds E_PAUSED', `${hits.length} results, first: ${hits[0]?.text}`);
      // the new pages are in the index
      for (const [term, want] of [
        ['permission levels', /permission-levels\.html/],
        ['chatRelay', /chat|policy-fields/],
        ['reins-electron', /electron|cli\.html/],
      ]) {
        await page.$eval('#search-input', (i) => {
          i.value = '';
          i.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await page.type('#search-input', term);
        await sleep(250);
        const found = await page.$$eval('#search-results li a', (as) => as.map((a) => a.getAttribute('href')));
        check(found.some((h) => want.test(h ?? '')), `search finds "${term}"`, `${found.length} results, first: ${found[0] ?? 'none'}`);
      }
      await page.$eval('#search-input', (i) => {
        i.value = '';
        i.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await page.type('#search-input', 'E_PAUSED');
      await page.waitForSelector('#search-results li', { timeout: 5000 });
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Enter');
      await page.waitForNavigation({ waitUntil: 'load', timeout: 5000 }).catch(() => undefined);
      check(page.url() !== url('wiki/index.html'), 'Enter opens a search result', page.url().slice(origin.length));
      await page.click('[data-theme-toggle]');
      const t1 = await page.evaluate(() => document.documentElement.dataset.theme);
      await page.click('[data-theme-toggle]');
      const t2 = await page.evaluate(() => [document.documentElement.dataset.theme, getComputedStyle(document.body).backgroundColor]);
      await page.reload({ waitUntil: 'load' });
      const t3 = await page.evaluate(() => document.documentElement.dataset.theme);
      check(t1 === 'light' && t2[0] === 'dark' && t3 === 'dark', 'the theme button cycles and the choice survives a reload', `${t1}, ${t2[0]} (${t2[1]}), after reload ${t3}`);
      check(seen.errors.length === 0, 'no console errors while searching', seen.errors.join(' | '));
      await page.close();
    }
  }

  // ───────────────────────── the playground ─────────────────────────
  // The overlay's controls, as assistive technology is told about them: role, name, state.
  const axName = (n) => n?.name?.value ?? '';
  const axRole = (n) => n?.role?.value ?? '';
  const axProp = (n, key) => n?.properties?.find((p) => p.name === key)?.value?.value;
  async function axTree(cdp) {
    const { nodes } = await cdp.send('Accessibility.getFullAXTree');
    return { nodes, byId: new Map(nodes.map((n) => [n.nodeId, n])) };
  }
  function axInside(tree, n, re) {
    for (let p = tree.byId.get(n.parentId); p; p = tree.byId.get(p.parentId)) if (!p.ignored && re.test(axName(p))) return true;
    return false;
  }
  /** Every piece of text under a node, in order. */
  function axText(tree, n) {
    const out = [];
    const walk = (x) => {
      if (axRole(x) === 'StaticText') out.push(axName(x));
      for (const id of x.childIds ?? []) {
        const c = tree.byId.get(id);
        if (c) walk(c);
      }
    };
    walk(n);
    return out.join(' ');
  }
  /**
   * Find a control by role and accessible name, and where it is on screen. `within` is the
   * name of something it sits in (a group, a dialog). Waits until it is there and laid out.
   */
  async function overlayNode(cdp, { role = 'button', name, within }, timeout = 15000) {
    const until = Date.now() + timeout;
    for (;;) {
      const tree = await axTree(cdp);
      for (const n of tree.nodes) {
        if (n.ignored || !n.backendDOMNodeId || axRole(n) !== role || !name.test(axName(n))) continue;
        if (within && !axInside(tree, n, within)) continue;
        try {
          // a control further down a scrolling panel is brought into view first, as a person would
          await cdp.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: n.backendDOMNodeId }).catch(() => undefined);
          const { model } = await cdp.send('DOM.getBoxModel', { backendNodeId: n.backendDOMNodeId });
          const q = model.border;
          const x = (q[0] + q[4]) / 2;
          const y = (q[1] + q[5]) / 2;
          if (model.width > 0 && model.height > 0) return { x, y, name: axName(n), checked: axProp(n, 'checked'), pressed: axProp(n, 'pressed'), text: axText(tree, n) };
        } catch {
          /* not laid out yet */
        }
      }
      if (Date.now() > until) return undefined;
      await sleep(100);
    }
  }
  /** The text of the first node with this role and name, once it matches `re`. */
  async function overlayText(cdp, { role, name }, re = /[^]*/, timeout = 15000) {
    const until = Date.now() + timeout;
    let last = '';
    for (;;) {
      const tree = await axTree(cdp);
      const n = tree.nodes.find((x) => !x.ignored && axRole(x) === role && name.test(axName(x)));
      if (n) {
        last = axText(tree, n);
        if (re.test(last)) return last;
      }
      if (Date.now() > until) return undefined;
      await sleep(150);
    }
  }
  /** The first node of the accessibility tree, of any role, whose name matches: for a line of text the overlay shows. */
  async function overlayAny(cdp, re, timeout = 5000) {
    const until = Date.now() + timeout;
    for (;;) {
      const tree = await axTree(cdp);
      const n = tree.nodes.find((x) => !x.ignored && re.test(axName(x)));
      if (n) return { role: axRole(n), name: axName(n) };
      if (Date.now() > until) return undefined;
      await sleep(150);
    }
  }
  /** Press a control of the overlay with the mouse. `arm`: how long to wait first (what lets an agent do more ignores input for 500 ms). */
  async function press(page, cdp, query, what, { arm = 700 } = {}) {
    const q = query instanceof RegExp ? { name: query } : query;
    const b = await overlayNode(cdp, q);
    if (!b) return fail(what, `no ${q.role ?? 'button'} matching ${q.name} appeared`), false;
    if (arm) {
      await sleep(arm);
      // it may have moved while it armed: a card makes room for the panel
      const again = await overlayNode(cdp, q, 2000);
      if (again) Object.assign(b, again);
    }
    await page.mouse.click(b.x, b.y);
    pass(what, `pressed "${flat(b.name, 50)}"`);
    return true;
  }
  const text = (page, sel) => page.$eval(sel, (e) => e.textContent).catch(() => '');
  const waitText = async (page, sel, re, timeout = 20000) => {
    const until = Date.now() + timeout;
    for (;;) {
      const t = await text(page, sel);
      if (re.test(t)) return t;
      if (Date.now() > until) return undefined;
      await sleep(150);
    }
  };
  const allFrames = (page) => page.$$eval('#frames li', (ls) => ls.map((l) => ({ lane: l.dataset.lane, t: l.dataset.t, sealed: !!l.querySelector('.f-seal'), text: l.textContent })));
  /** A frame on one link whose row matches, once it has crossed. */
  const waitFrame = async (page, lane, re, timeout = 10000) => {
    const until = Date.now() + timeout;
    for (;;) {
      const hit = (await allFrames(page)).find((f) => f.lane === lane && re.test(f.text));
      if (hit) return hit;
      if (Date.now() > until) return undefined;
      await sleep(150);
    }
  };
  /** What has the keyboard's focus, as assistive technology is told: the deepest focused node that is not the document. */
  async function axFocused(cdp) {
    const tree = await axTree(cdp);
    const hits = tree.nodes.filter((n) => !n.ignored && axProp(n, 'focused') === true && axRole(n) !== 'RootWebArea');
    const n = hits.at(-1);
    return n ? { role: axRole(n), name: axName(n) } : undefined;
  }
  async function playground(query, viewport = { width: 1360, height: 900 }) {
    const { page, seen } = await open(`playground.html${query}`, viewport, 'light');
    const cdp = await page.createCDPSession();
    await cdp.send('DOM.enable');
    await cdp.send('Accessibility.enable');
    await page.waitForFunction(() => !document.getElementById('pg-run').disabled, { timeout: 15000 });
    return { page, seen, cdp };
  }
  /** Open the panel from the indicator, if it is not open. */
  async function openPanel(page, cdp, what) {
    if (await overlayNode(cdp, { role: 'dialog', name: /^AI agent permissions/ }, 300)) return true;
    return press(page, cdp, /^AI connected/, what, { arm: 0 });
  }
  /** Close the panel, as the person would, to get at what it covers. */
  async function closePanel(page, cdp) {
    const x = await overlayNode(cdp, { name: /^Close$/, within: /^AI agent permissions/ }, 300);
    if (x) await page.mouse.click(x.x, x.y);
    await sleep(150);
  }
  const panelTab = async (page, cdp, name) => {
    const t = await overlayNode(cdp, { role: 'tab', name: new RegExp(`^${name}`) });
    if (!t) return false;
    await page.mouse.click(t.x, t.y);
    await sleep(200);
    return true;
  };
  /** Type one message in the Chat tab, as the person, and send it with Enter. */
  async function say(page, cdp, message) {
    const box = await overlayNode(cdp, { role: 'textbox', name: /^Message / });
    if (!box) return false;
    await page.mouse.click(box.x, box.y);
    await page.keyboard.type(message, { delay: 12 });
    await page.keyboard.press('Enter');
    // The Chat tab ignores Send and Enter for a moment after the room or the panel changed
    // other than by the person (SPEC 12, "An addressed message stays addressed"): a person whose
    // Enter did nothing presses it again. So does this, and says so at the end.
    for (let tries = 0; tries < 4; tries++) {
      await sleep(400);
      const { nodes } = await cdp.send('Accessibility.getFullAXTree');
      const field = nodes.find((n) => !n.ignored && axRole(n) === 'textbox' && /^Message /.test(axName(n)));
      if (!field || !(field.value?.value ?? '')) return true;
      enterAgain.push(message);
      await sleep(400);
      await page.keyboard.press('Enter');
    }
    return true;
  }
  const chatLog = (cdp, re, timeout = 20000) => overlayText(cdp, { role: 'log', name: /^Chat messages/ }, re, timeout);
  /** Send one request from the Console tab and return what it printed for it (events that arrive meanwhile are skipped). */
  const consoleSend = async (page, label, params) => {
    await page.evaluate((l) => {
      const sel = document.getElementById('console-method');
      const opt = [...sel.options].find((o) => o.textContent === l);
      if (!opt) throw new Error(`the console offers no "${l}"`);
      sel.value = opt.value;
      sel.dispatchEvent(new Event('change'));
    }, label);
    if (params !== undefined) await page.$eval('#console-params', (el, v) => (el.value = v), params);
    await page.evaluate(() => {
      for (const li of document.querySelectorAll('#console-out > li')) li.dataset.old = '';
    });
    await page.click('#console-send');
    await page.waitForFunction(
      () => !document.getElementById('console-send').disabled && [...document.querySelectorAll('#console-out > li')].some((li) => li.dataset.old === undefined && !/^evt /.test(li.querySelector('.co-head b')?.textContent ?? '')),
      { timeout: 25000 },
    );
    return page.evaluate(() => [...document.querySelectorAll('#console-out > li')].find((li) => li.dataset.old === undefined && !/^(evt |prompt card)/.test(li.querySelector('.co-head b')?.textContent ?? ''))?.textContent ?? '');
  };

  if (only === undefined || only === 'playground') {
    console.log('playground, guarded profile: the tour');
    {
      const { page, seen, cdp } = await playground('');
      const first = await page.$$eval('#frames li', (ls) => ls.map((l) => `${l.dataset.lane}:${l.dataset.t}`));
      check(first.includes('surface:challenge') && first.includes('surface:hello') && first.includes('surface:welcome'), 'the driver\'s handshake is in the inspector', first.join(' '));

      await page.click('#pg-run');
      // the attach prompt: the agent's name in quotation marks, with its session id
      const attachTitle = (await overlayNode(cdp, { role: 'alertdialog', name: /wants to control this page/ }))?.name ?? '';
      check(/^“Tab assistant” \(a\d+\) wants to control this page$/.test(attachTitle), 'the attach prompt names the agent in quotation marks, with its session id', attachTitle);
      const focus0 = await axFocused(cdp);
      check(focus0?.role === 'alertdialog', 'the card has the focus itself: no button of it does', `${focus0?.role}`);
      const attachCard = (await overlayText(cdp, { role: 'alertdialog', name: /wants to control/ })) ?? '';
      check(['observe', 'act', 'cursor', 'show', 'chat'].every((s) => new RegExp(`\\b${s}\\b`).test(attachCard)), 'the card lists the five scopes asked for, chat among them', flat(attachCard, 110));
      const offer = await overlayNode(cdp, { role: 'checkbox', name: /^order\.submit/ }, 3000);
      check(!!offer && offer.checked !== 'true' && /Without asking each time/.test(attachCard), 'the card offers order.submit under "Without asking each time", unticked', `${flat(offer?.name, 40)}: checked=${offer?.checked}`);
      const top = await page.evaluate(() => {
        const open = [...document.querySelectorAll(':popover-open')];
        return { n: open.length, last: open.at(-1)?.getAttribute('popover') ?? '' };
      });
      check(top.n >= 1 && top.last === 'manual', 'the overlay is shown in the top layer, as a manual popover', `${top.n} open, popover="${top.last}"`);
      await press(page, cdp, /^Allow$/, 'Allow is pressed on the attach prompt');
      check(!!(await waitText(page, '#pg-status', /Attached|Working/)), 'the assistant attaches');
      const orderLine = await waitText(page, '#cart-lines', /Latte/);
      check(!!orderLine, 'an action runs: the order has a latte', flat(orderLine, 60));

      await press(page, cdp, /^Pause/, 'Pause is pressed in the indicator', { arm: 0 });
      const paused = await waitText(page, '#pg-status', /Paused by you/);
      check(!!paused, 'a command comes back E_PAUSED and the assistant waits');
      check(/E_PAUSED/.test(await text(page, '#script-log')), 'the script log shows E_PAUSED');
      await sleep(500);
      await press(page, cdp, /^Resume/, 'Resume is pressed', { arm: 0 });

      const waiting = await waitText(page, '#pg-status', /Your call/, 40000);
      check(!!waiting, 'the script reaches the sensitive action');
      const actTitle = (await overlayNode(cdp, { role: 'alertdialog', name: /wants to run an action/ }))?.name ?? '';
      check(/^“Tab assistant” \(a\d+\) wants to run an action$/.test(actTitle), 'the action prompt names the agent the same way', actTitle);
      const four = [await overlayNode(cdp, { name: /^Deny$/ }, 3000), await overlayNode(cdp, { name: /^Later$/ }, 3000), await overlayNode(cdp, { name: /^Always allow$/ }, 3000), await overlayNode(cdp, { name: /^Allow$/ }, 3000)];
      check(four.every(Boolean) && four[0].x < four[1].x && four[1].x < four[2].x && four[2].x < four[3].x, 'the card has four buttons, Deny and Later on the left, Always allow and Allow on the right', four.map((b) => b?.name ?? 'missing').join(', '));
      const timerLine = await overlayText(cdp, { role: 'alertdialog', name: /wants to run an action/ }, /Goes to the waiting list in \d+ s/, 3000);
      check(!!timerLine, 'the card says what happens if nobody answers: it goes to the waiting list', flat(timerLine?.match(/Goes to the waiting list in \d+ s/)?.[0], 50));
      if (shots) await page.screenshot({ path: join(resolve(shots), 'playground-action-prompt.png') });
      await press(page, cdp, /^Allow$/, 'Allow is pressed on the prompt for order.submit');
      const placed = await waitText(page, '#order-confirmation', /Order A-\d+ placed/, 15000);
      check(!!placed, 'the order is placed after approval', placed ?? '');

      // after its tour the assistant stays, and listens in the chat
      const listening = await waitText(page, '#pg-status', /Listening in the chat/, 30000);
      check(!!listening && !(await page.$eval('#pg-leave', (b) => b.hidden)), 'after the tour the assistant stays attached and listens; "Send it away" is offered');

      const log = await text(page, '#script-log');
      check(/granted: observe act cursor show chat/.test(log), 'the grant has the five scopes');
      check(/E_BAD_ARGS/.test(log), 'bad arguments were refused with E_BAD_ARGS');
      check(/order\.refund → E_DENIED/.test(log), 'the dangerous action was refused with E_DENIED');
      check(/# Reins surface/.test(log), 'the prompt card is in the script log');

      const frames = await allFrames(page);
      const types = new Set(frames.map((f) => f.t));
      check(['challenge', 'hello', 'welcome', 'req', 'res', 'evt', 'ping', 'pong'].every((t) => types.has(t)), 'the inspector shows every kind of frame the session used', [...types].join(' '));
      check(frames.some((f) => f.lane === 'agent' && f.sealed) && !frames.some((f) => f.lane === 'surface' && f.sealed), 'the agent\'s frames are sealed and the page\'s are not');
      const agentAct = frames.find((f) => f.lane === 'agent' && f.t === 'req' && /act/.test(f.text) && /cart\.add/.test(f.text));
      const pageAct = frames.find((f) => f.lane === 'surface' && f.t === 'req' && /act/.test(f.text) && /cart\.add/.test(f.text));
      check(!!agentAct && /s s\d+/.test(agentAct.text) && !!pageAct && /ag a\d+/.test(pageAct.text), 'a request is seen on both links: with s from the agent, with ag to the page');
      const pageAttach = frames.find((f) => f.lane === 'surface' && f.t === 'req' && /attach/.test(f.text));
      check(!!pageAttach && /levels strict ask auto bypass · chatRelay person/.test(pageAttach.text), 'the attach the page receives says which levels the hub offers, and its chatRelay', flat(pageAttach?.text, 140));

      // open one frame: the body is the JSON that crossed
      await page.evaluate(() => {
        const li = [...document.querySelectorAll('#frames li')].find((l) => l.dataset.lane === 'agent' && l.dataset.t === 'req' && /cart\.add/.test(l.textContent));
        li.querySelector('summary').click();
      });
      await sleep(150);
      const body = await page.evaluate(() => document.querySelector('#frames details[open] .f-body')?.textContent ?? '');
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        parsed = undefined;
      }
      check(parsed?.t === 'req' && parsed?.m === 'act' && parsed?.p?.a === 'cart.add', 'an opened frame shows the parsed JSON', flat(body));
      check(/sealed: the message began with the MAC [A-Za-z0-9_-]{43}/.test(await page.evaluate(() => document.querySelector('#frames details[open] .f-note')?.textContent ?? '')), 'and its MAC');

      // filters
      const before = await page.$$eval('#frames li:not([hidden])', (l) => l.length);
      await page.click('[data-filter="res"]');
      const after = await page.$$eval('#frames li:not([hidden])', (l) => l.length);
      const stillRes = await page.$$eval('#frames li:not([hidden])', (ls) => ls.some((l) => l.dataset.t === 'res'));
      check(after < before && !stillRes, 'a filter hides its frame type', `${before} rows, ${after} without res`);
      await page.click('[data-filter="res"]');

      // ── the panel: opened from the indicator, by the person ──
      console.log('playground, guarded profile: the panel and the chat');
      await openPanel(page, cdp, 'the indicator\'s text is pressed and the panel opens');
      const pill0 = await overlayNode(cdp, { name: /^AI connected/ }, 3000);
      check(/^AI connected: “Tab assistant” \(a\d+\)/.test(pill0?.name ?? ''), 'the indicator names the agent in quotation marks, with its session id', flat(pill0?.name, 70));
      const dialog = await overlayNode(cdp, { role: 'dialog', name: /^AI agent permissions, activity and chat$/ }, 5000);
      const tabsThere = [await overlayNode(cdp, { role: 'tab', name: /^Permissions/ }, 3000), await overlayNode(cdp, { role: 'tab', name: /^Activity/ }, 3000), await overlayNode(cdp, { role: 'tab', name: /^Chat/ }, 3000)];
      check(!!dialog && tabsThere.every(Boolean), 'the panel has the tabs Permissions, Activity and Chat', dialog?.name ?? 'no dialog');
      const levels = [];
      for (const l of ['Strict', 'Ask', 'Auto', 'Bypass']) levels.push(await overlayNode(cdp, { role: 'radio', name: new RegExp(`^${l}`) }, 3000));
      check(levels.every(Boolean) && levels[1]?.checked === 'true' && levels[2]?.checked !== 'true', 'the four levels are offered, and the grant started at Ask', levels.map((l) => `${flat(l?.name, 8)}${l?.checked === 'true' ? '*' : ''}`).join(' '));
      const perms = (await overlayText(cdp, { role: 'dialog', name: /^AI agent permissions/ }, /order\.refund/, 5000)) ?? '';
      check(/order\.refund\s+dangerous\s+Blocked by app/i.test(perms), 'order.refund is shown as blocked by the app, with no choice to make', flat(perms.match(/order\.refund[^]{0,40}/)?.[0], 60));
      if (shots) await page.screenshot({ path: join(resolve(shots), 'playground-panel-permissions.png') });

      // chat: a message is a request to the agent
      await panelTab(page, cdp, 'Chat');
      const hello = await chatLog(cdp, /I am done with the tour/);
      check(!!hello, 'the Chat tab shows what the assistant said', flat(hello));
      await say(page, cdp, 'add two mochas');
      const added2 = await chatLog(cdp, /Added 2 Mocha/);
      check(!!added2 && /Mocha/.test(await text(page, '#cart-lines')), 'chat: "add two mochas" is answered by the demo\'s script and the order has them', flat((added2 ?? '').slice(-70)));
      const chatEvt = await waitFrame(page, 'agent', /evt.*chat.*from the person.*"add two mochas"/);
      const sayReq = await waitFrame(page, 'agent', /req.*chat\.say.*"Added 2 Mocha/);
      const statusReq = await waitFrame(page, 'agent', /req.*chat\.status.*working/);
      check(!!chatEvt && !!sayReq && !!statusReq, 'the inspector shows evt chat, chat.say and chat.status readably', flat(chatEvt?.text, 100));
      if (shots) await page.screenshot({ path: join(resolve(shots), 'playground-panel-chat.png') });

      // a message is never an approval: "place my order" asks on the page's own prompt, and the chat is hidden meanwhile
      await say(page, cdp, 'place my order');
      const asked = await overlayNode(cdp, { role: 'alertdialog', name: /wants to run an action/ }, 10000);
      const frozen = await overlayText(cdp, { role: 'dialog', name: /^AI agent permissions/ }, /Chat is hidden until you have answered/, 5000);
      check(!!asked && !!frozen, 'chat: "place my order" brings the page\'s own prompt, and the chat is hidden while it waits');
      await press(page, cdp, /^Deny$/, 'the prompt is refused', { arm: 200 });
      const saidNo = await chatLog(cdp, /You said no on the page, so I left it\./);
      check(!!saidNo, 'the assistant says the request was refused');

      // raise the level: a second step that names what stops asking
      await panelTab(page, cdp, 'Permissions');
      await sleep(2600); // the cool-off after a refusal
      await press(page, cdp, { role: 'radio', name: /^Auto/ }, 'Auto is chosen under Permissions');
      const confirmText = await overlayText(cdp, { role: 'group', name: /^Set “Tab assistant” \(a\d+\) to Auto\?$/ }, /order\.submit/, 5000);
      const still = await overlayNode(cdp, { role: 'radio', name: /^Ask/ }, 2000);
      check(!!confirmText && still?.checked === 'true', 'choosing Auto changes nothing yet: a confirm step names order.submit as what stops asking', flat(confirmText, 150));
      if (shots) await page.screenshot({ path: join(resolve(shots), 'playground-panel-confirm-auto.png') });
      await press(page, cdp, /^Set to Auto$/, 'the level is confirmed');
      const lvl = await waitFrame(page, 'agent', /evt.*user.*the person set the level: auto/);
      const pill = await overlayNode(cdp, { name: /^AI connected/ }, 3000);
      check(!!lvl && /Auto/.test(pill?.name ?? ''), 'evt user (level auto) reaches the agent, and the indicator shows the level', `indicator: ${flat(pill?.name, 60)}`);
      check(/the person set this agent's level to auto/.test(await text(page, '#script-log')), 'the Script tab logs what the assistant was told');

      // and now the same request runs with no prompt
      await panelTab(page, cdp, 'Chat');
      await say(page, cdp, 'place my order');
      const done1 = await chatLog(cdp, /Done: order A-\d+ is placed/, 15000);
      const noPrompt = !(await overlayNode(cdp, { role: 'alertdialog', name: /wants to run/ }, 300));
      check(!!done1 && noPrompt, 'at Auto, "place my order" is done with no prompt', flat((done1 ?? '').slice(-60)));

      // block one action: E_CONSENT with no prompt
      await panelTab(page, cdp, 'Permissions');
      await press(page, cdp, { name: /^Block$/, within: /^cart\.add: what happens when/ }, 'cart.add is set to Block', { arm: 0 });
      const rule = await waitFrame(page, 'agent', /evt.*user.*the person's rule for cart\.add: deny/);
      check(!!rule, 'evt user (rule cart.add deny) reaches the agent', flat(rule?.text, 100));
      await panelTab(page, cdp, 'Chat');
      await say(page, cdp, 'add a latte');
      const blocked = await waitFrame(page, 'agent', /res.*E_CONSENT.*act.*blocked/);
      const blockedSaid = await chatLog(cdp, /I left it\.[^]*You said no on the page, so I left it\./);
      check(!!blocked && !!blockedSaid && !(await overlayNode(cdp, { role: 'alertdialog', name: /wants to run/ }, 300)), 'the blocked action comes back E_CONSENT with no prompt, and the assistant says so', flat(blocked?.text, 110));
      // lifting the block makes the action run unasked again: that takes the confirm step too
      await panelTab(page, cdp, 'Permissions');
      await press(page, cdp, { name: /^Reset cart\.add to follow the level$/ }, 'Reset is pressed for cart.add');
      const resetAsk = await overlayNode(cdp, { role: 'group', name: /^Reset cart\.add\?$/ }, 5000);
      check(!!resetAsk, 'Reset would let it run unasked, so it has a confirm step of its own', flat(resetAsk?.text, 120));
      await press(page, cdp, { name: /^Reset$/, within: /^Reset cart\.add\?$/ }, 'the reset is confirmed');
      check(!!(await waitFrame(page, 'agent', /evt.*user.*the person's rule for cart\.add: removed/)), 'evt user (rule removed) reaches the agent');

      // switch a scope off: E_SCOPE, and evt grant with the scopes now in force
      await press(page, cdp, { role: 'switch', name: /^act\b/ }, 'the scope act is switched off', { arm: 0 });
      const scopesOff = await waitFrame(page, 'agent', /evt.*grant.*scopes now in force: observe cursor show chat/);
      check(!!scopesOff, 'evt grant with the scopes now in force crosses the wire', flat(scopesOff?.text, 110));
      await panelTab(page, cdp, 'Chat');
      await say(page, cdp, 'add a latte');
      const scopeErr = await waitFrame(page, 'agent', /res.*E_SCOPE/);
      const scopeSaid = await chatLog(cdp, /You switched that off for me, so I cannot\./);
      check(!!scopeErr && !!scopeSaid, 'the next act comes back E_SCOPE, and the assistant says so', flat(scopeErr?.text, 110));
      check(/the person switched scopes: now observe cursor show chat/.test(await text(page, '#script-log')), 'the grant goes on: the assistant logs the scopes and stays');
      await panelTab(page, cdp, 'Permissions');
      await press(page, cdp, { role: 'switch', name: /^act\b/ }, 'the scope act is switched on again');
      check(!!(await waitFrame(page, 'agent', /evt.*grant.*scopes now in force: observe act cursor show chat/)), 'evt grant: act is in force again');

      // the Activity tab: names and outcomes, no arguments
      await panelTab(page, cdp, 'Activity');
      const activity = (await overlayText(cdp, { role: 'dialog', name: /^AI agent permissions/ }, /cart\.add/, 5000)) ?? '';
      check(/order\.submit/.test(activity) && /E_CONSENT/.test(activity) && !/latte|mocha/i.test(activity), 'the Activity tab lists actions and outcomes, and no arguments', flat(activity, 140));
      if (shots) await page.screenshot({ path: join(resolve(shots), 'playground-panel-activity.png') });

      // ── the Console as a second agent, and the relay switch ──
      console.log('playground, guarded profile: a second agent');
      await closePanel(page, cdp); // it lies over the inspector
      await page.click('#tab-console');
      await page.click('#console-send');
      const secondTitle = (await overlayNode(cdp, { role: 'alertdialog', name: /wants to control this page/ }))?.name ?? '';
      check(/^“You, at the console” \(a\d+\) wants to control this page$/.test(secondTitle), 'the console\'s attach prompt names the second agent', secondTitle);
      await press(page, cdp, /^Allow$/, 'Allow is pressed for the console');
      const card = await waitText(page, '#console-out', /# Reins surface s\d+: Brew Kiosk/);
      check(!!card, 'the console shows the prompt card');
      const firstAgent = (attachTitle.match(/\((a\d+)\)/) ?? [])[1] ?? 'a1';
      const toOther = JSON.stringify({ text: 'Can you hear me?', to: firstAgent });
      const deniedSay = await consoleSend(page, 'chat.say to the other agent', toOther);
      check(/E_DENIED/.test(deniedSay), 'under guarded the agents do not hear each other: chat.say to the other agent is E_DENIED', flat(deniedSay));
      const saidAll = await consoleSend(page, 'chat.say');
      check(/ok/.test(saidAll) && /"id"/.test(saidAll), 'chat.say to the room is accepted: the person hears it', flat(saidAll));
      await openPanel(page, cdp, 'the panel is opened again');
      await panelTab(page, cdp, 'Chat');
      const both = await chatLog(cdp, /AI agent “You, at the console” \(a\d+\)[^]*Hello from the console\./);
      check(!!both, 'the Chat tab shows the second agent\'s message under its quoted name');
      const before2 = (await allFrames(page)).filter((f) => f.lane === 'agent' && /Hello from the console/.test(f.text)).length;
      check(before2 === 0, 'and the first agent was not sent it');
      await press(page, cdp, { role: 'switch', name: /^Agents can hear each other/ }, 'the switch "Agents can hear each other" is pressed');
      const relayAsk = await overlayNode(cdp, { role: 'group', name: /^Let these agents hear each other\?$/ }, 5000);
      check(!!relayAsk && /Tab assistant/.test(relayAsk.text) && /You, at the console/.test(relayAsk.text), 'a confirm step names both agents', flat(relayAsk?.text, 130));
      await press(page, cdp, /^Let them hear each other$/, 'the relay is confirmed');
      await closePanel(page, cdp);
      const relayA = await waitFrame(page, 'agent', /evt.*user.*agents hear each other: on/);
      const relayC = await waitFrame(page, 'console', /evt.*user.*agents hear each other: on/);
      check(!!relayA && !!relayC, 'evt user (relay on) reaches both agents');
      const heardSay = await consoleSend(page, 'chat.say to the other agent', toOther);
      const heard = await waitFrame(page, 'agent', /evt.*chat.*from agent "You, at the console".*"Can you hear me\?"/);
      check(/ok/.test(heardSay) && !!heard, 'now chat.say to the other agent is delivered to it', flat(heard?.text, 120));
      const readBack = await consoleSend(page, 'chat.read');
      check(/Hello from the console/.test(readBack) && !/add two mochas/.test(readBack), 'chat.read gives the console its own room: nothing from before its grant', flat(readBack, 120));
      const settings = await consoleSend(page, 'what the person set for you (no request)');
      check(/"level": "ask"/.test(settings) && /"chat"/.test(settings), 'the SDK tells the console what the person set for it: level ask, its scopes', flat(settings, 130));
      if (shots) await page.screenshot({ path: join(resolve(shots), 'playground-two-agents.png') });

      // the wire's text filter
      await page.click('#tab-wire');
      const allRows = await page.$$eval('#frames li:not([hidden])', (l) => l.length);
      await page.type('#wire-find', 'chat');
      await sleep(200);
      const chatRows = await page.$$eval('#frames li:not([hidden])', (ls) => ({ n: ls.length, all: ls.every((l) => /chat/i.test(l.textContent)) }));
      check(chatRows.n > 5 && chatRows.n < allRows && chatRows.all, 'the Wire tab\'s text filter leaves the chat frames', `${chatRows.n} of ${allRows} rows`);
      await page.$eval('#wire-find', (i) => {
        i.value = '';
        i.dispatchEvent(new Event('input', { bubbles: true }));
      });

      // "stop" in the chat ends the assistant's stay
      await openPanel(page, cdp, 'the panel is opened once more');
      await panelTab(page, cdp, 'Chat');
      await say(page, cdp, 'stop');
      const done = await waitText(page, '#pg-status', /Finished/, 30000);
      check(!!done && /the person said stop/.test(await text(page, '#script-log')), 'chat: "stop" sends the assistant away, and it detaches');
      await panelTab(page, cdp, 'Permissions');
      const left = await overlayNode(cdp, { role: 'region', name: /^“You, at the console”/ }, 3000);
      const leftToo = await overlayNode(cdp, { role: 'region', name: /^“Tab assistant”/ }, 300);
      check(!!left && !leftToo, 'the panel now lists the console alone', left?.name ?? '');
      await closePanel(page, cdp);

      // ── the console: requests of every scope ──
      console.log('playground, guarded profile: the console');
      await page.click('#tab-console');
      const tree = await consoleSend(page, 'observe (compact text)', '{"full": true, "text": true}');
      check(/heading "Brew Kiosk"/.test(tree) && /#order\.submit/.test(tree), 'observe returns the compact tree', flat(tree, 80));
      check(!/Agents can hear each other|How much it asks you/.test(tree), 'the panel is not in the tree an agent sees');
      const added = await consoleSend(page, 'act: cart.add (safe)');
      check(/ok/.test(added) && /"count"/.test(added), 'act cart.add answers with the cart totals', flat(added, 80));
      const bad = await consoleSend(page, 'act: cart.add with a bad argument');
      check(/E_BAD_ARGS/.test(bad), 'a bad argument is refused with E_BAD_ARGS', flat(bad));
      const moved = await consoleSend(page, 'cursor.move to an element');
      check(/"x"/.test(moved), 'cursor.move answers with a point', flat(moved, 80));
      const nav = await consoleSend(page, 'nav.go');
      check(/E_DENIED/.test(nav), 'nav.go is denied: navigation is off', flat(nav, 80));
      const stream = await consoleSend(page, 'stream.open: circle the total with the pointer stream');
      check(/"sent"/.test(stream), 'a pointer stream runs', flat(stream, 80));
      const types2 = new Set(await page.$$eval('#frames li', (ls) => ls.map((l) => l.dataset.t)));
      check(types2.has('pointer') && types2.has('flow'), 'binary pointer frames and flow frames are in the inspector');

      // the private field
      await page.click('#staff-panel summary');
      const withStaff = await consoleSend(page, 'observe (compact text)', '{"full": true, "text": true}');
      check(/#staff\.pin \[private\]/.test(withStaff) && !/staff\.pin[^\n]* = /.test(withStaff), 'the PIN field is in the tree as private, with no value', (withStaff.match(/[^\n]*staff\.pin[^\n]*/) ?? [''])[0].trim());
      await sleep(1000); // the person's own click holds synthetic input for human.yieldMs
      const typed = await consoleSend(page, 'ui.type into the private PIN field');
      check(/E_DENIED/.test(typed), 'typing into the private field is denied', flat(typed));

      // Stop revokes the grant
      await press(page, cdp, /^Stop/, 'Stop is pressed in the indicator', { arm: 0 });
      await sleep(600);
      const afterStop = await consoleSend(page, 'observe (compact text)');
      check(/E_NOT_ATTACHED|No live grant/.test(afterStop), 'after Stop the console has no grant', flat(afterStop));
      const revoked = await page.$$eval('#frames li', (ls) => ls.some((l) => l.dataset.t === 'evt' && /grant/.test(l.textContent) && /revoked/.test(l.textContent)));
      check(revoked, 'evt grant revoked crossed the wire');

      // the audit tab
      const hasAudit = await page.$eval('#tab-audit', (t) => !t.hidden);
      if (hasAudit) {
        await page.click('#tab-audit');
        await sleep(800);
        const rows = await page.$$eval('#audit-rows tr', (r) => r.map((x) => x.textContent));
        check(rows.length > 10 && rows.some((r) => /accepted/.test(r)) && rows.some((r) => /cart\.add/.test(r)), 'the audit tab lists the hub\'s records', `${rows.length} records`);
        const person = rows.filter((r) => /person/.test(r));
        check(person.some((r) => /level/.test(r) && /auto/.test(r)) && person.some((r) => /rule/.test(r)), 'person records say what the person set: the level, the rule', flat(person.find((r) => /level/.test(r)), 80));
        check(!rows.some((r) => /two mochas|Can you hear me|Hello from the console/.test(r)), 'no chat text is in the audit log, only lengths');
      } else pass('the audit tab is hidden: this bundle does not export memoryAudit');

      check(seen.errors.length === 0, 'no console error and no CSP violation in the playground', seen.errors.join(' | '));
      check(seen.foreign.length === 0, 'the playground made no request to another host', seen.foreign.join(', '));
      if (shots) await page.screenshot({ path: join(resolve(shots), 'playground-after-run.png') });
      await page.close();
    }

    console.log('playground, kiosk profile');
    {
      const { page, seen, cdp } = await playground('?profile=kiosk');
      await page.click('#pg-run');
      // under kiosk the indicator is no button: there is no panel to open
      await waitText(page, '#cart-lines', /Latte/, 20000);
      const opener = await overlayNode(cdp, { name: /^AI connected/ }, 400);
      const stopBtn = await overlayNode(cdp, { name: /^Stop/ }, 400);
      const pauseBtn = await overlayNode(cdp, { name: /^Pause/ }, 400);
      check(!opener && !stopBtn && !!pauseBtn, 'under kiosk the indicator opens no panel and has Pause but no Stop');
      const done = await waitText(page, '#pg-status', /Finished|Not attached|failed/, 60000);
      const log = await text(page, '#script-log');
      const prompt = await overlayNode(cdp, { name: /^Allow$/ }, 300);
      check(/Finished/.test(done ?? '') && !prompt, 'under kiosk the assistant attaches with no prompt and finishes', (done ?? '').slice(0, 60));
      check(/granted: observe act cursor show(?! chat)/.test(log) && /the grant has no chat scope/.test(log), 'the grant has the four kiosk scopes, and no chat');
      check(/act order\.submit → E_DENIED/.test(log), 'placing the order is refused outright');
      const tree = /e\w+ [^\n]*#menu\.latte/.test(log) && !/heading "Brew Kiosk"/.test(log);
      check(tree, 'the tree has annotated elements only');
      const pageAttach = (await allFrames(page)).find((f) => f.lane === 'surface' && f.t === 'req' && /attach/.test(f.text));
      check(!!pageAttach && /levels \(none listed\) · chatRelay off/.test(pageAttach.text), 'under kiosk the hub lists no level beyond strict and ask, and relays no chat', flat(pageAttach?.text, 130));
      check(seen.errors.length === 0, 'no console error under kiosk', seen.errors.join(' | '));
      await page.close();
    }

    console.log('playground, open profile');
    {
      const { page, seen, cdp } = await playground('?profile=open');
      await page.click('#pg-run');
      // nothing is pressed here: under open, with a link the app built, the attach needs no prompt
      check(!!(await waitText(page, '#cart-lines', /Latte/, 15000)), 'under open the assistant attaches with no prompt');
      await waitText(page, '#pg-status', /Your call/, 40000);
      await press(page, cdp, /^Allow$/, 'the sensitive action still asks, and Allow is pressed');
      check(!!(await waitText(page, '#order-confirmation', /Order A-\d+ placed/, 15000)), 'the order is placed');
      await press(page, cdp, /^Deny$/, 'the dangerous action asks under open, and is refused', { arm: 200 });
      const listening = await waitText(page, '#pg-status', /Listening in the chat/, 30000);
      check(!!listening && /act order\.refund → E_CONSENT/.test(await text(page, '#script-log')), 'the refusal reaches the assistant as E_CONSENT');
      // the hub in this tab confirms the action too, so an approval is not remembered: it asks again
      await openPanel(page, cdp, 'the panel is opened under open');
      await panelTab(page, cdp, 'Chat');
      await sleep(2600); // the cool-off after the refusal
      await say(page, cdp, 'add a latte');
      await chatLog(cdp, /Added 1 Latte/, 10000);
      await say(page, cdp, 'place my order');
      const asksAgain = await overlayNode(cdp, { role: 'alertdialog', name: /wants to run an action/ }, 8000);
      check(!!asksAgain, 'under open, with a hub that confirms the action as well, the next order.submit asks again: nothing was remembered');
      if (asksAgain) await press(page, cdp, /^Allow$/, 'and is allowed');
      await chatLog(cdp, /Done: order A-\d+ is placed/, 10000);
      await closePanel(page, cdp);
      // "Send it away" ends the stay without a word in the chat
      await page.click('#pg-leave');
      const done = await waitText(page, '#pg-status', /Finished/, 20000);
      check(!!done && /sent away/.test(await text(page, '#script-log')) && (await page.$eval('#pg-leave', (b) => b.hidden)), '"Send it away" makes the assistant detach');
      check(seen.errors.length === 0, 'no console error under open', seen.errors.join(' | '));
      await page.close();
    }

    console.log('playground, refusing and "Always allow"');
    {
      const { page, cdp } = await playground('');
      await page.click('#pg-run');
      await press(page, cdp, /^Deny$/, 'the attach prompt is refused', { arm: 200 });
      const refused = await waitText(page, '#pg-status', /Not attached/);
      check(!!refused && /E_CONSENT/.test(await text(page, '#script-log')), 'the assistant gets E_CONSENT and has no access');
      await page.close();
    }
    {
      const { page, cdp } = await playground('');
      await page.click('#pg-run');
      // the attach prompt was refused a moment ago in another tab; this is a fresh page, so it asks as usual
      await press(page, cdp, /^Allow$/, 'a new page: the attach prompt is allowed');
      await waitText(page, '#pg-status', /Your call/, 40000);
      await press(page, cdp, /^Deny$/, 'the prompt for order.submit is refused', { arm: 200 });
      // after a refusal the page shows a notice of its own: no prompt, two buttons that only tighten or lead to the chat
      const denied = await overlayAny(cdp, /^Denied\. order\.submit did not run for “Tab assistant” \(a\d+\)\.$/, 4000);
      const blockBtn = await overlayNode(cdp, { name: /^Block this action$/ }, 2000);
      const whyBtn = await overlayNode(cdp, { name: /^Say why in the chat$/ }, 2000);
      check(!!denied && !!blockBtn && !!whyBtn, 'after the refusal a notice says the action did not run, with "Block this action" and "Say why in the chat"', flat(denied?.name, 80));
      await waitText(page, '#pg-status', /Listening in the chat/, 30000);
      const log = await text(page, '#script-log');
      check(/act order\.submit → E_CONSENT/.test(log), 'the refusal reaches the assistant as E_CONSENT');
      check(/act order\.submit → E_RATE/.test(log), 'asking again at once is answered E_RATE: the cool-off');

      // the third button: "Always allow" is the person's rule, set in two presses
      await openPanel(page, cdp, 'the panel is opened');
      await panelTab(page, cdp, 'Chat');
      await sleep(2600); // the cool-off after the refusal
      await say(page, cdp, 'place my order');
      await press(page, cdp, /^Always allow$/, '"Always allow" is pressed on the prompt');
      const note = await overlayText(cdp, { role: 'alertdialog', name: /wants to run an action/ }, /Always allow order\.submit for “Tab assistant” \(a\d+\)\?/, 5000);
      const back = await overlayNode(cdp, { name: /^Back$/ }, 3000);
      check(!!note && !!back && !/placed/.test(await text(page, '#order-confirmation')), 'nothing ran yet: the card says what the rule covers, and offers Back', flat((note ?? '').match(/Always allow order[^]*?disconnects\./)?.[0], 150));
      if (shots) await page.screenshot({ path: join(resolve(shots), 'playground-always-allow.png') });
      await press(page, cdp, /^Always allow$/, 'the second press sets the rule');
      const ruleEvt = await waitFrame(page, 'agent', /evt.*user.*the person's rule for order\.submit: allow/);
      const placed = await waitText(page, '#order-confirmation', /Order A-\d+ placed/, 15000);
      const pill = await overlayNode(cdp, { name: /^AI connected/ }, 3000);
      check(!!ruleEvt && !!placed && /1 rule/.test(pill?.name ?? ''), 'the action runs, evt user (rule allow) reaches the agent, and the indicator shows "1 rule"', `indicator: ${flat(pill?.name, 60)}`);
      await chatLog(cdp, /Done: order A-\d+ is placed/, 10000);
      await say(page, cdp, 'add a flat white');
      await chatLog(cdp, /Added 1 Flat White/i, 10000);
      await say(page, cdp, 'place my order');
      const again = await chatLog(cdp, /Done: order A-\d+ is placed[^]*Done: order A-\d+ is placed/, 15000);
      check(!!again && !(await overlayNode(cdp, { role: 'alertdialog', name: /wants to run/ }, 300)), 'the next order.submit runs with no prompt');
      await page.close();
    }

    console.log('playground, keys at a prompt, a tall card, and what stays');
    {
      // Keys meant for the page answer nothing; the keyboard path itself still works.
      const { page, cdp } = await playground('');
      await page.click('#pg-run');
      await overlayNode(cdp, { role: 'alertdialog', name: /wants to control this page/ });
      const f0 = await axFocused(cdp);
      check(f0?.role === 'alertdialog', 'the prompt takes the focus onto itself, not onto a button', `${f0?.role} "${flat(f0?.name, 50)}"`);
      await page.keyboard.press('Enter');
      await page.keyboard.press('Space');
      await sleep(400);
      check(/Asking to attach/.test(await text(page, '#pg-status')) && !!(await overlayNode(cdp, { role: 'alertdialog', name: /wants to control/ }, 500)), 'Enter and Space, with the focus on the card itself, answer nothing');
      await sleep(700);
      await page.keyboard.type('x'); // a key that types: no key answers for 3 s after it
      // Tab to Allow: on a card with an offer and Later there are other stops before it
      let f1;
      for (let i = 0; i < 8; i++) {
        await page.keyboard.press('Tab');
        f1 = await axFocused(cdp);
        if (f1?.role === 'button' && /^Allow$/.test(f1.name)) break;
      }
      await sleep(700);
      await page.keyboard.press('Enter');
      await sleep(400);
      const locked = await overlayText(cdp, { role: 'alertdialog', name: /wants to control/ }, /Keys do not answer this request right now/, 2000);
      check(f1?.role === 'button' && /^Allow$/.test(f1.name) && !!locked && /Asking to attach/.test(await text(page, '#pg-status')), 'after a typed key, Enter on Allow answers nothing, and the card says that keys do not answer', `focus on ${f1?.role} "${flat(f1?.name, 20)}"; ${flat(locked?.match(/Keys do not[^.]*\./)?.[0], 80)}`);
      await sleep(3300);
      await page.keyboard.press('Enter');
      check(!!(await waitText(page, '#pg-status', /Attached|Working/, 8000)), 'once that time has run out, Enter on Allow, where the focus rested, approves: the keyboard alone still answers');
      await page.close();
    }
    {
      // A card taller than the window: Allow waits until its body was scrolled to the end.
      const { page, cdp } = await playground('', { width: 1360, height: 360 });
      await page.click('#pg-run');
      const hint = await overlayText(cdp, { role: 'alertdialog', name: /wants to control/ }, /Scroll to the end to review everything before allowing/, 8000);
      const allow = await overlayNode(cdp, { name: /^Allow$/ });
      await sleep(700);
      if (allow) await page.mouse.click(allow.x, allow.y);
      await sleep(800);
      check(!!hint && !!allow && /Asking to attach/.test(await text(page, '#pg-status')), 'a card taller than the window says to scroll to the end, and Allow does nothing before that');
      const card = await overlayNode(cdp, { role: 'alertdialog', name: /wants to control/ });
      if (card) await page.mouse.move(card.x, card.y);
      for (let i = 0; i < 8; i++) {
        await page.mouse.wheel({ deltaY: 300 });
        await sleep(120);
      }
      const hintGone = !(await overlayText(cdp, { role: 'alertdialog', name: /wants to control/ }, /Scroll to the end to review/, 600));
      await press(page, cdp, /^Allow$/, 'after the card was scrolled to its end, Allow is pressed');
      check(hintGone && !!(await waitText(page, '#pg-status', /Attached|Working/, 8000)), 'the hint is gone and Allow attaches');
      await page.close();
    }
    {
      // What the person tightened stays with the agent; what loosens ends with the grant.
      const { page, cdp } = await playground('');
      await page.click('#pg-run');
      await press(page, cdp, /^Allow$/, 'what stays: the attach is allowed');
      await waitText(page, '#pg-status', /Your call/, 40000);
      await press(page, cdp, /^Allow$/, 'the order is allowed');
      await waitText(page, '#pg-status', /Listening in the chat/, 30000);
      await openPanel(page, cdp, 'the panel is opened');
      await press(page, cdp, { name: /^Block$/, within: /^cart\.add: what happens when/ }, 'cart.add is set to Block', { arm: 0 });
      await press(page, cdp, { role: 'radio', name: /^Auto/ }, 'Auto is chosen');
      await press(page, cdp, /^Set to Auto$/, 'and confirmed');
      await waitFrame(page, 'agent', /the person set the level: auto/);
      await closePanel(page, cdp);
      await page.click('#pg-leave');
      await waitText(page, '#pg-status', /Finished/, 20000);
      await page.click('#pg-run');
      const again = await overlayText(cdp, { role: 'alertdialog', name: /wants to control this page/ }, /stays/, 8000);
      check(!!again && /cart\.add/.test(again), 'the next attach of the same agent says what the person set before, and that it stays', flat(again?.match(/What you set[^]*?(?=“|$)/)?.[0], 140));
      await press(page, cdp, /^Allow$/, 'the attach is allowed again');
      const log2 = await waitText(page, '#script-log', /act cart\.add latte → E_CONSENT/, 30000);
      check(!!log2 && /kept from before → cart\.add: deny/.test(log2), 'Block is in force from the first request of the new grant, and the agent was told what is kept');
      const keptFrame = await waitFrame(page, 'surface', /res.*ok attach.*kept · cart\.add: deny/);
      check(!!keptFrame && !/level/.test(keptFrame.text), 'the attach answer carries kept, and nothing that loosens: Auto did not come back', flat(keptFrame?.text, 120));
      const pill = await overlayNode(cdp, { name: /^AI connected/ }, 3000);
      check(!!pill && !/Auto/.test(pill.name), 'the indicator shows no Auto for the new grant', flat(pill?.name, 60));
      await page.close();
    }

    console.log('playground, protocol 0.2: Later, the waiting list, and the offer on the attach card');
    {
      // "Later" on the card: the request waits, the agent is told, Review and Allow in the panel, and the repeat with the ticket.
      const { page, cdp } = await playground('');
      await page.click('#pg-run');
      await press(page, cdp, /^Allow$/, 'Later: the attach is allowed');
      await waitText(page, '#pg-status', /Your call/, 40000);
      await press(page, cdp, /^Later$/, '"Later" is pressed on the prompt for order.submit', { arm: 0 });
      const waitingStatus = await waitText(page, '#pg-status', /Waiting for your answer/, 10000);
      const log1 = await text(page, '#script-log');
      const ticket = (log1.match(/E_WAITING: ticket ([A-Za-z0-9_-]{22})/) ?? [])[1];
      check(!!waitingStatus && !!ticket, 'the assistant gets E_WAITING with a 22-character ticket, nothing ran, and it waits', ticket ?? flat(log1.slice(-120)));
      const waitFrame1 = await waitFrame(page, 'agent', /res.*E_WAITING.*ticket [A-Za-z0-9_-]{22} · waits \d+ s/);
      check(!!waitFrame1 && !/placed/.test(await text(page, '#order-confirmation')), 'the inspector shows the E_WAITING answer with its ticket and time, and the order is not placed', flat(waitFrame1?.text, 110));
      const pill1 = await overlayNode(cdp, { name: /^AI connected/ }, 3000);
      check(/1 waiting/.test(pill1?.name ?? ''), 'the indicator reads "1 waiting"', flat(pill1?.name, 70));
      await openPanel(page, cdp, 'the panel is opened from the indicator');
      const listHead = await overlayNode(cdp, { role: 'heading', name: /^Waiting for your answer$/i }, 3000);
      const listText = (await overlayText(cdp, { role: 'dialog', name: /^AI agent permissions/ }, /Waiting for your answer/i, 3000)) ?? '';
      const reviewBtn = await overlayNode(cdp, { name: /^Review\b/ }, 3000);
      const discardBtn = await overlayNode(cdp, { name: /^Discard\b/ }, 3000);
      check(!!listHead && /order\.submit/.test(listText) && /“Tab assistant” \(a\d+\)/.test(listText) && !!reviewBtn && !!discardBtn, 'the panel lists the request under "Waiting for your answer": the agent, the action, Review and Discard', `${flat(reviewBtn?.name, 60)} / ${flat(discardBtn?.name, 60)}`);
      await press(page, cdp, /^Review\b/, 'Review is pressed', { arm: 300 });
      const reviewed = await overlayText(cdp, { role: 'alertdialog', name: /wants to run an action/ }, /order\.submit/, 5000);
      check(!!reviewed && /Stays in the waiting list/.test(reviewed), 'the card comes up again as it was asked, and says that it stays in the list if nobody answers', flat(reviewed?.match(/Stays in the waiting list[^.]*/)?.[0], 60));
      await press(page, cdp, /^Allow$/, 'Allow is pressed on the reviewed card');
      const answerFrame = await waitFrame(page, 'agent', /evt.*user.*the person answered the waiting request order\.submit: allow · ticket/);
      const repeat = await waitFrame(page, 'agent', /req.*act.*order\.submit.*ticket [A-Za-z0-9_-]{22}/);
      const placed1 = await waitText(page, '#order-confirmation', /Order A-\d+ placed/, 15000);
      check(!!answerFrame && !!repeat && !!placed1, 'evt user (answer allow) reaches the agent, it repeats act order.submit with the ticket, and the order is placed', flat(repeat?.text, 110));
      check(/the person answered the waiting request order\.submit: allow/.test(await text(page, '#script-log')), 'the Script tab logs the answer');
      const pill2 = await overlayNode(cdp, { name: /^AI connected/ }, 3000);
      check(!/waiting/.test(pill2?.name ?? ''), 'nothing waits any more', flat(pill2?.name, 70));
      await closePanel(page, cdp);
      await waitText(page, '#pg-status', /Listening in the chat/, 30000);
      if (shots) await page.screenshot({ path: join(resolve(shots), 'playground-waiting-answered.png') });
      await page.close();
    }
    {
      // Discard in the list refuses without a card: E_CONSENT to the agent, which had waited.
      const { page, cdp } = await playground('');
      await page.click('#pg-run');
      await press(page, cdp, /^Allow$/, 'Discard: the attach is allowed');
      await waitText(page, '#pg-status', /Your call/, 40000);
      await press(page, cdp, /^Later$/, '"Later" is pressed', { arm: 0 });
      await waitText(page, '#pg-status', /Waiting for your answer/, 10000);
      await openPanel(page, cdp, 'the panel is opened');
      if (shots) await page.screenshot({ path: join(resolve(shots), 'playground-waiting-list.png') });
      await press(page, cdp, /^Discard\b/, 'Discard is pressed in the list', { arm: 300 });
      const denyFrame = await waitFrame(page, 'agent', /evt.*user.*the person answered the waiting request order\.submit: deny/);
      const consent = await waitText(page, '#script-log', /act order\.submit → E_CONSENT/, 10000);
      check(!!denyFrame && !!consent, 'Discard refuses without a card: evt user (answer deny), and the assistant gets E_CONSENT');
      check(!/act order\.submit → E_RATE/.test(await text(page, '#script-log')) && !(await overlayNode(cdp, { role: 'alertdialog', name: /wants to run/ }, 1500)), 'a discarded request moved no cool-off and the assistant does not ask again at once');
      await closePanel(page, cdp);
      await waitText(page, '#pg-status', /Listening in the chat/, 30000);
      await page.close();
    }
    {
      // The offer on the attach card: a tick, a second step, "Allow with these", a rule for 15 minutes, and no prompt for the order.
      const { page, cdp } = await playground('');
      await page.click('#pg-run');
      await press(page, cdp, { role: 'checkbox', name: /^order\.submit/ }, 'the offer order.submit is ticked on the attach card, once the card is armed');
      const ticked = await overlayNode(cdp, { role: 'checkbox', name: /^order\.submit/ }, 2000);
      check(ticked?.checked === 'true', 'the box is ticked', `checked=${ticked?.checked}`);
      await press(page, cdp, /^Allow$/, 'Allow is pressed: with a box ticked it opens a second step', { arm: 300 });
      const step = await overlayText(cdp, { role: 'alertdialog', name: /wants to control this page/ }, /without asking you, with any arguments/, 4000);
      const withThese = await overlayNode(cdp, { name: /^Allow with these$/ }, 3000);
      check(!!step && /order\.submit/.test(step) && !!withThese && /Asking to attach/.test(await text(page, '#pg-status')), 'the second step names order.submit and offers "Allow with these"; nothing is granted yet', flat(step?.match(/order\.submit[^]{0,60}/)?.[0], 60));
      await press(page, cdp, { role: 'radio', name: /^For 15 min/ }, 'the time limit, "For 15 minutes, then it asks again", is chosen');
      await press(page, cdp, /^Allow with these$/, '"Allow with these" is pressed, armed anew');
      check(!!(await waitText(page, '#pg-status', /Attached|Working/, 10000)), 'the grant starts');
      const ruleFrame = await waitFrame(page, 'agent', /evt.*user.*the person's rule for order\.submit: allow for 15 min/);
      const pill3 = await overlayNode(cdp, { name: /^AI connected/ }, 3000);
      check(!!ruleFrame && /1 rule until \d\d:\d\d/.test(pill3?.name ?? ''), 'the agent is told the rule, with its time, and the indicator says until when it holds', flat(pill3?.name, 70));
      check(/the person's rule for order\.submit: allow/.test(await text(page, '#script-log')), 'the Script tab logs the rule the grant started with, as the agent is told it');
      const placed3 = await waitText(page, '#order-confirmation', /Order A-\d+ placed/, 60000);
      check(!!placed3 && !(await overlayNode(cdp, { role: 'alertdialog', name: /wants to run/ }, 300)) && !/E_WAITING|Waiting for your answer/.test(await text(page, '#script-log')), 'the order is placed with no prompt: the offered action ran unasked');
      await waitText(page, '#pg-status', /Listening in the chat/, 30000);
      if (shots) await page.screenshot({ path: join(resolve(shots), 'playground-offer-rule.png') });
      await page.close();
    }
  }

  if (only === undefined || only === 'pages') {
    // ───────────────────────── without JavaScript, and from the keyboard ─────────────────────────
    console.log('without JavaScript, and from the keyboard');
    {
      const page = await browser.newPage();
      await page.setViewport({ width: 1280, height: 800 });
      await page.setJavaScriptEnabled(false);
      await page.goto(url('wiki/concepts/permission-levels.html'), { waitUntil: 'load' });
      const wiki = await page.evaluate(() => ({
        noJs: document.documentElement.classList.contains('no-js'),
        sidebar: getComputedStyle(document.querySelector('.sidebar')).display !== 'none',
        links: document.querySelectorAll('.sidebar a').length,
        text: document.querySelector('.prose').textContent.length,
        tables: document.querySelectorAll('.prose table').length,
        jsOnly: [...document.querySelectorAll('.needs-js')].every((e) => getComputedStyle(e).display === 'none'),
      }));
      check(wiki.noJs && wiki.sidebar && wiki.links > 50 && wiki.text > 2000 && wiki.tables >= 1 && wiki.jsOnly, 'a wiki page is complete without JavaScript: text, tables, sidebar, no dead buttons', `${wiki.links} sidebar links, ${wiki.text} characters, ${wiki.tables} tables`);
      await page.goto(url('playground.html'), { waitUntil: 'load' });
      const pg = await page.evaluate(() => ({ note: !!document.querySelector('noscript'), run: document.getElementById('pg-run').disabled }));
      check(pg.note && pg.run, 'the playground without JavaScript says what it needs, and offers no live button');
      await page.setViewport({ width: 360, height: 740 });
      await page.goto(url(''), { waitUntil: 'load' });
      const home = await page.evaluate(() => ({
        nav: getComputedStyle(document.querySelector('.site-nav')).display !== 'none',
        stage: document.querySelectorAll('.rs-node.is-done, .rs-node.is-waiting').length,
        overflow: document.documentElement.scrollWidth - innerWidth,
        hands: document.querySelectorAll('.hands .hand').length,
      }));
      check(home.nav && home.stage === 3 && home.overflow <= 0 && home.hands === 3, 'the home page without JavaScript: the menu is there, the picture is a still, the new section is whole', `overflow ${home.overflow}px`);
      await page.close();
    }
    {
      const { page } = await open('wiki/start/quickstart.html', { width: 1280, height: 800 }, 'light');
      await page.keyboard.press('Tab');
      const skip = await page.evaluate(() => {
        const a = document.activeElement;
        const r = a.getBoundingClientRect();
        return { cls: a.className, top: r.top, outline: getComputedStyle(a).outlineStyle };
      });
      await page.keyboard.press('Enter');
      await sleep(100);
      check(skip.cls === 'skip-link' && skip.top >= 0 && page.url().endsWith('#main'), 'the first Tab shows the skip link, and Enter jumps to the content', `top ${skip.top}px`);
      // every interactive element can be reached with Tab and shows a focus ring
      const ring = await page.evaluate(() => {
        const el = document.querySelector('.sidebar a');
        el.focus({ focusVisible: true });
        return getComputedStyle(el).outlineStyle;
      });
      check(ring !== 'none', 'a focused link has a visible outline', ring);
      await page.close();
    }
  }
} catch (err) {
  failed = true;
  console.error(err);
} finally {
  await browser.close();
  server.kill();
}

const bad = results.filter((r) => !r.ok);
if (enterAgain.length) console.log(`\nEnter had to be pressed again in the Chat tab for: ${enterAgain.map((m) => JSON.stringify(m)).join(', ')}`);
console.log(`\n${results.length - bad.length} of ${results.length} checks passed${shots ? `, screenshots in ${resolve(shots)}` : ''}`);
if (bad.length || failed) {
  for (const b of bad) console.log(`  failed: ${b.name}${b.detail ? `: ${b.detail}` : ''}`);
  process.exit(1);
}
