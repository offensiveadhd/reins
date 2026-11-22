// Records one real session of the Brew Kiosk demo for the README film.
//
//   node docs/media/film/record.mjs [--out <file.mp4>] [--scheme light|dark] [--slow 5] [--probe]
//                                   [--hub ws://127.0.0.1:7346] [--kiosk http://127.0.0.1:5173/]
//                                   [--size 1280x800] [--deny]
//
// Needs the demo server (npm run demo) and the hub (npm run demo:hub) running, ffmpeg on PATH, Chrome, and
// puppeteer-core, which comes with the HyperFrames CLI (npm i -g hyperframes).
// CHROME_PATH and PUPPETEER_CORE_DIR override where Chrome and puppeteer-core are looked for.
// Run it from the repository root (the agent's key is read from .reins/token there), or set REINS_TOKEN_FILE.
// --hub and --kiosk name a hub and a kiosk started on other ports (npm run demo:hub -- --port 7446 --no-announce,
// npm run demo -- --hub-port 7446).
// --probe runs the session without recording and saves stills of each moment to qa/.
// --deny (with --probe) has the person refuse the order once first, for a still of the notice that follows.
//
// Headless Chrome shows the kiosk; a Reins agent drives it through the hub; the person's clicks
// (Allow, Later, the indicator, Review, Allow, Close, Stop) are real mouse input sent through the
// DevTools protocol, with the same care a person's hand takes: a button that loosens something
// ignores clicks for 500 ms after it appears, so the script waits for it to arm (and scrolls a
// card to its end when the card is taller than the window) before it presses.
// Frames come from Chrome's screencast and go straight into ffmpeg at a constant 30 fps.
// The pointer itself is not in the frames: its path and click times are written to a JSON log
// so the film can draw it.
import { execSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect, ReinsError } from '@reins/agent';

const here = dirname(fileURLToPath(import.meta.url));
const puppeteerFrom = process.env.PUPPETEER_CORE_DIR ?? join(execSync('npm root -g', { encoding: 'utf8' }).trim(), 'hyperframes');
const puppeteer = createRequire(join(puppeteerFrom, 'package.json'))('puppeteer-core');

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : fallback;
};
const flag = (name) => process.argv.includes(`--${name}`);

// 1280 x 800: at 720 the kiosk's chart squeezes the order column and the confirmation line slides under it.
const size = /^(\d+)x(\d+)$/.exec(arg('size', '1280x800'));
if (!size) {
  console.error('--size needs WIDTHxHEIGHT, for example 1280x800');
  process.exit(1);
}
const W = Number(size[1]);
const H = Number(size[2]);
const DSF = 2;
// Slow motion: the page's clocks, timers and animations run SLOW times slower than real time and the footage is
// written SLOW times faster, so a 2560x1600 capture that manages only a few frames a second still gives every frame of 30.
const SLOW = Number(arg('slow', 5));
const FPS = 30;
const out = arg('out', join(here, 'assets', 'take.mp4'));
mkdirSync(dirname(out), { recursive: true });
mkdirSync(join(here, 'qa'), { recursive: true });
const scheme = arg('scheme', 'light');
const probe = flag('probe');
const denyFirst = probe && flag('deny');
const hubUrl = arg('hub', 'ws://127.0.0.1:7346');
const kioskUrl = arg('kiosk', 'http://127.0.0.1:5173/');
const rawSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Sleep in footage time. */
const sleep = (ms) => rawSleep(ms * SLOW);

const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  headless: true,
  args: [`--window-size=${W},${H}`, '--hide-scrollbars', '--force-color-profile=srgb', `--force-device-scale-factor=${DSF}`],
  defaultViewport: { width: W, height: H, deviceScaleFactor: 0 },
});
const page = await browser.newPage();
await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: scheme }]);
await page.evaluateOnNewDocument((k) => {
  const realNow = performance.now.bind(performance);
  const realDate = Date.now.bind(Date);
  const p0 = realNow();
  const d0 = realDate();
  const slow = (t) => p0 + (t - p0) / k;
  performance.now = () => slow(realNow());
  Date.now = () => Math.round(d0 + (realDate() - d0) / k);
  const st = window.setTimeout;
  const si = window.setInterval;
  const raf = window.requestAnimationFrame;
  window.setTimeout = (fn, ms = 0, ...rest) => st(fn, ms * k, ...rest);
  window.setInterval = (fn, ms = 0, ...rest) => si(fn, ms * k, ...rest);
  window.requestAnimationFrame = (cb) => raf((t) => cb(slow(t)));
}, SLOW);
await page.goto(kioskUrl, { waitUntil: 'load' });
const cdp = await page.createCDPSession();
await cdp.send('DOM.enable');
await cdp.send('Accessibility.enable');
await cdp.send('Animation.enable');
await cdp.send('Animation.setPlaybackRate', { playbackRate: 1 / SLOW });
await rawSleep(1500);

// ---- the log ----
let t0 = 0;
const events = [];
const lines = [];
const at = () => Number(((Date.now() - t0) / 1000 / SLOW).toFixed(3));
const mark = (name, data = {}) => {
  events.push({ t: at(), name, ...data });
  console.log(`${at().toFixed(2).padStart(6)}  ${name} ${Object.keys(data).length ? JSON.stringify(data) : ''}`);
};
const say = (text) => {
  lines.push({ t: at(), text });
  console.log(`${at().toFixed(2).padStart(6)}  > ${text}`);
};
const shot = async (name) => {
  if (probe) await page.screenshot({ path: join(here, 'qa', `probe-${name}.png`) });
};

// ---- finding things on screen (the overlay lives in a closed shadow root: use the accessibility tree) ----
const ROLES = ['button', 'checkbox', 'radio', 'tab', 'dialog', 'alertdialog', 'status'];
async function axNodes() {
  const { nodes } = await cdp.send('Accessibility.getFullAXTree');
  return nodes.filter((n) => !n.ignored && n.backendDOMNodeId && ROLES.includes(n.role?.value));
}
/** An accessibility property of a node (`disabled`, `checked`, `expanded`...), or undefined. */
const prop = (n, name) => n.properties?.find((p) => p.name === name)?.value?.value;
async function boxOf(backendNodeId) {
  try {
    const { model } = await cdp.send('DOM.getBoxModel', { backendNodeId });
    const q = model.border;
    const xs = [q[0], q[2], q[4], q[6]];
    const ys = [q[1], q[3], q[5], q[7]];
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    return { x: Math.round(x), y: Math.round(y), w: Math.round(Math.max(...xs) - x), h: Math.round(Math.max(...ys) - y) };
  } catch {
    return undefined;
  }
}
const roleIs = (n, role) => !role || (role instanceof RegExp ? role.test(n.role.value) : n.role.value === role);
/** The on-screen controls whose role and accessible name match, with their boxes. */
async function matching(nameRe, role) {
  const out = [];
  for (const n of await axNodes()) {
    if (!roleIs(n, role) || !nameRe.test(n.name?.value ?? '')) continue;
    const box = await boxOf(n.backendDOMNodeId);
    if (box && box.w > 0 && box.h > 0) out.push({ name: n.name.value, role: n.role.value, disabled: prop(n, 'disabled') === true, ...box });
  }
  return out;
}
/** What is on screen when an expected control never came: a screenshot and the controls, for the person running this. */
async function failed(nameRe) {
  const file = join(here, 'qa', `fail-${Date.now()}.png`);
  try {
    await page.screenshot({ path: file });
    const names = (await matching(/./)).map((c) => `${c.role} "${c.name.slice(0, 60)}"`);
    console.error(`no control matching ${nameRe}; on screen: ${names.join(', ')}; screenshot: ${file}`);
  } catch {
    // the page is gone
  }
}
/**
 * The on-screen box of the control whose accessible name matches, waiting for it to appear. `role` is a name or a pattern.
 * `timeout` is in footage time, like `sleep`: a slowed page takes SLOW times as long to show anything.
 * `optional`: a look-up for the log only; `timeout` is then real milliseconds, and nothing is said when it finds nothing.
 */
async function control(nameRe, { role, timeout = 30000, optional = false } = {}) {
  const until = Date.now() + (optional ? timeout : timeout * SLOW);
  for (;;) {
    const [found] = await matching(nameRe, role);
    if (found) return found;
    if (Date.now() > until) {
      if (!optional) await failed(nameRe);
      throw new Error(`no control matching ${nameRe} on screen`);
    }
    await rawSleep(80);
  }
}
/** Resolves once no such control is on the screen. */
async function gone(nameRe, { role, timeout = 30000 } = {}) {
  const until = Date.now() + timeout * SLOW;
  for (;;) {
    if ((await matching(nameRe, role)).length === 0) return;
    if (Date.now() > until) throw new Error(`${nameRe} is still on screen`);
    await rawSleep(80);
  }
}
async function dumpControls(label) {
  const found = [];
  for (const n of await axNodes()) {
    const box = await boxOf(n.backendDOMNodeId);
    if (box && box.w > 0) found.push({ role: n.role.value, name: (n.name?.value ?? '').slice(0, 70), ...(prop(n, 'disabled') === true && { disabled: true }), ...(prop(n, 'checked') !== undefined && { checked: prop(n, 'checked') }), ...box });
  }
  mark(`controls:${label}`, { found });
}
const rectOf = (selector) =>
  page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return undefined;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
  }, selector);

// ---- the person's pointer: real mouse input ----
const mouse = { x: W - 6, y: H - 6 };
const ease = (k) => (k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2);
async function glide(to, ms) {
  const from = { ...mouse };
  mark('pointer.move', { from, to, ms });
  const started = Date.now();
  for (;;) {
    const k = Math.min(1, (Date.now() - started) / (ms * SLOW));
    mouse.x = from.x + (to.x - from.x) * ease(k);
    mouse.y = from.y + (to.y - from.y) * ease(k);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: mouse.x, y: mouse.y });
    if (k >= 1) break;
    await rawSleep(12);
  }
}
async function press(label) {
  mark('pointer.click', { label, x: Math.round(mouse.x), y: Math.round(mouse.y) });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: mouse.x, y: mouse.y, button: 'left', clickCount: 1 });
  await sleep(70);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: mouse.x, y: mouse.y, button: 'left', clickCount: 1 });
}
/** The wheel, as a person turns it: the card under the pointer scrolls. */
async function wheel(dy) {
  mark('pointer.wheel', { x: Math.round(mouse.x), y: Math.round(mouse.y), dy });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: mouse.x, y: mouse.y, deltaX: 0, deltaY: dy });
}
const centre = (b) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });

/**
 * A button that approves something, ready to be pressed. It ignores clicks for 500 ms after the
 * card appears or changes (aria-disabled while it waits), and, on a card taller than the window,
 * until the person has scrolled the card to its end. The person moves onto the card, scrolls it
 * when that is what the button waits for, and goes on only when the button takes clicks.
 */
async function armed(nameRe, { role = 'button', card = /wants to/i, settle = 350 } = {}) {
  let b = await control(nameRe, { role });
  const started = Date.now();
  let scrolled = 0;
  while (b.disabled) {
    if (Date.now() - started > 1200 * SLOW && scrolled < 6) {
      // Still waiting after the arming delay: the card asks to be read to the end.
      const c = await control(card, { role: /dialog/ });
      await glide(centre(c), 450);
      await wheel(320);
      scrolled++;
      mark('card.scrolled', { times: scrolled });
      await sleep(500);
    } else await rawSleep(80);
    if (Date.now() - started > 12000 * SLOW) throw new Error(`${nameRe} never armed`);
    b = await control(nameRe, { role });
  }
  await sleep(settle);
  return b;
}

// ---- the recording: screencast frames, re-timed to a constant frame rate, into ffmpeg ----
let ffmpeg;
let ticker;
const queue = [];
let last;
let written = 0;
let distinct = 0;
async function startRecording() {
  ffmpeg = spawn(
    'ffmpeg',
    ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', '-',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '14', '-pix_fmt', 'yuv420p', '-g', String(FPS), '-movflags', '+faststart', out],
    { stdio: ['pipe', 'inherit', 'inherit'] },
  );
  cdp.on('Page.screencastFrame', (frame) => {
    queue.push({ ts: frame.metadata.timestamp * 1000, buf: Buffer.from(frame.data, 'base64') });
    cdp.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).catch(() => {});
  });
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 92, maxWidth: W * DSF, maxHeight: H * DSF, everyNthFrame: 1 });
  // Wait for the first frame, then start the clock on it.
  while (queue.length === 0) await rawSleep(10);
  t0 = Date.now();
  const lag = 250; // frames reach us a little after they were drawn: write this far behind the clock
  ticker = setInterval(() => {
    const upTo = Math.floor(((Date.now() - lag - t0) * FPS) / 1000 / SLOW);
    while (written <= upTo) {
      const due = t0 + (written * 1000 * SLOW) / FPS;
      let fresh = false;
      while (queue.length && queue[0].ts <= due) {
        last = queue.shift();
        fresh = true;
      }
      if (!last) last = queue[0];
      if (fresh) distinct++;
      ffmpeg.stdin.write(last.buf);
      written++;
    }
  }, 10);
}
async function stopRecording() {
  await rawSleep(600);
  clearInterval(ticker);
  await cdp.send('Page.stopScreencast');
  ffmpeg.stdin.end();
  await new Promise((resolve) => ffmpeg.on('close', resolve));
}

// ---- the agent ----
async function attempt(label, fn) {
  try {
    const result = await fn();
    say(`ok   ${label}${result === undefined ? '' : ` -> ${JSON.stringify(result)}`}`);
    return result;
  } catch (err) {
    if (!(err instanceof ReinsError)) throw err;
    say(`held ${label} -> ${err.code}: ${String(err.message).replace(/\n/g, ' ')}`);
    return undefined;
  }
}

const client = await connect({ url: hubUrl, name: 'Barista AI' });
const surfaces = (await client.surfaces()).filter((s) => s.app.id === 'brew-kiosk');
if (surfaces.length !== 1) {
  console.error(`expected one Brew Kiosk surface on the hub, found ${surfaces.length}`);
  client.close();
  await browser.close();
  process.exit(1);
}

if (!probe) await startRecording();
else t0 = Date.now();
mark('start', { w: W, h: H, dsf: DSF, fps: FPS, scheme, slow: SLOW, hub: hubUrl, kiosk: kioskUrl });
await sleep(1500);

// 1. The agent asks to attach: the page shows the consent card. The kiosk offers to let the agent
//    place orders "Without asking each time"; the person leaves the box unticked and allows.
say('attach Brew Kiosk: observe act ui cursor show');
const attaching = client.attach(surfaces[0].s, { scopes: ['observe', 'act', 'ui', 'cursor', 'show'], reason: 'Help you order a coffee' });
const allow1 = await control(/^allow$/i, { role: 'button' });
const offer = await control(/order\.submit/, { role: 'checkbox', timeout: 3000, optional: true }).catch(() => undefined);
mark('consent.shown', { allow: allow1, offer });
await dumpControls('consent');
await sleep(900); // past the arming delay: the still shows Allow as it is read, not faded
await shot('consent');
await sleep(900);
const allowArmed = await armed(/^allow$/i, { settle: 0 });
await glide(centre(allowArmed), 900);
await sleep(350);
await press('consent.allow');
const kiosk = await attaching;
say(`granted: ${kiosk.grant.scopes.join(' ')}`);
mark('attached');
// The person's answer to a request that waited reaches the agent as an event; the SDK then asks again with the ticket.
kiosk.on('answer', (ev) => say(`answer ${ev.answer} for ticket ${ev.tk} -> asking again with it`));
await sleep(500);
await glide({ x: 700, y: H - 42 }, 700);

// 2. The agent drives.
await attempt('cursor.show', () => kiosk.cursor.show('Barista AI', '#7c3aed'));
await attempt('show.toast', () => kiosk.show.toast('Hi! Let me set up your order.', 'info', 2600));
await sleep(700);
mark('drive.latte');
await attempt('cursor.move #menu.latte', () => kiosk.cursor.move('#menu.latte'));
await sleep(450);
await attempt('ui.click #menu.latte', () => kiosk.click('#menu.latte'));
await sleep(700);
mark('drive.mocha');
await attempt('cursor.move #menu.mocha', () => kiosk.cursor.move('#menu.mocha'));
await sleep(350);
await attempt('act cart.add mocha x2', () => kiosk.act('cart.add', { sku: 'mocha', qty: 2 }));
await sleep(800);
mark('drive.name');
await attempt('cursor.move #customer.name', () => kiosk.cursor.move('#customer.name'));
await sleep(300);
await attempt('ui.type #customer.name', () => kiosk.type('#customer.name', 'Sam', { clear: true }));
await sleep(700);
mark('drive.chart');
const sales = JSON.parse(readFileSync(join(here, '..', '..', '..', 'examples', 'kiosk', 'data', 'sales.json'), 'utf8'));
await attempt('cursor.move #insights', () => kiosk.cursor.move('#insights'));
await sleep(300);
await attempt('show.view insights', () => kiosk.show.view('insights', sales));
await sleep(1100);
mark('drive.done', { cart: await rectOf('[data-reins-id="cart"]'), total: await rectOf('#cart-total'), place: await rectOf('#place-order'), insights: await rectOf('[data-reins-id="insights"]') });
await dumpControls('driving');
await shot('driving');

// 2b. (--probe --deny only) The person refuses the order once: a notice follows, for a still.
if (denyFirst) {
  await attempt('cursor.move #order.submit', () => kiosk.cursor.move('#order.submit'));
  const refused = attempt('act order.submit', () => kiosk.act('order.submit'));
  const deny = await control(/^deny$/i, { role: 'button' });
  await sleep(1200);
  await glide(centre(deny), 800);
  await sleep(300);
  await press('approval.deny');
  await refused;
  mark('denied');
  await sleep(900);
  await shot('denied');
  await sleep(2600); // the cool-off after a refusal (2 s) before the agent may ask again
}

// 3. The agent goes for the order: a sensitive action, so the page asks the person. The person
//    presses "Later": the request waits in the panel's list, nothing runs, and the indicator says so.
mark('submit.move');
await attempt('cursor.move #order.submit', () => kiosk.cursor.move('#order.submit'));
await sleep(500);
say('act order.submit: asks the person');
// By default act() waits for the person's answer for as long as the request stays in the list,
// then asks again with the ticket when they allowed it: one call, one result.
const submitting = attempt('act order.submit', () => kiosk.act('order.submit'));
const later = await control(/^later$/i, { role: 'button' });
mark('approval.shown', { later, allow: await control(/^allow$/i, { role: 'button' }), always: await control(/^always allow$/i, { role: 'button', timeout: 2000, optional: true }).catch(() => undefined) });
await dumpControls('approval');
await sleep(900);
await shot('approval');
await sleep(1300);
await glide(centre(later), 850);
await sleep(350);
await press('approval.later');
// What the agent got: E_WAITING, with a ticket. The SDK keeps it and waits.
let waitingReq;
for (let i = 0; i < 60 && !waitingReq; i++) {
  waitingReq = kiosk.waiting()[0];
  if (!waitingReq) await rawSleep(50);
}
if (waitingReq) say(`wait act order.submit -> E_WAITING: nothing ran; it waits in the person's window, ticket ${waitingReq.ticket}, for ${Math.round((waitingReq.until - Date.now()) / 1000)} s`);
const open = await control(/1 waiting/, { role: 'button' });
mark('waiting.shown', { open, waiting: waitingReq && { ticket: waitingReq.ticket, action: waitingReq.action } });
await dumpControls('waiting');
await sleep(600);
await shot('waiting');
await sleep(1200);

// 4. The person opens the panel from the indicator: Permissions, with the levels and the waiting
//    request. Review brings the card back as it was asked; Allow approves it. The agent is told, asks
//    again with the ticket, and the order goes through.
await glide(centre(open), 800);
await sleep(300);
await press('indicator.open');
const review = await control(/^review /i, { role: 'button' });
const panel = await control(/permissions and activity/i, { role: 'dialog', timeout: 3000, optional: true }).catch(() => undefined);
mark('panel.open', { panel, review });
await dumpControls('panel');
await sleep(600);
await shot('panel');
await sleep(1800);
await glide(centre(review), 700);
await sleep(300);
await press('panel.review');
const allow2 = await control(/^allow$/i, { role: 'button' });
mark('review.shown', { allow: allow2, panel: await control(/permissions and activity/i, { role: 'dialog', timeout: 2000, optional: true }).catch(() => undefined) });
await dumpControls('review');
await sleep(900);
await shot('review');
await sleep(600);
const allow2Armed = await armed(/^allow$/i, { settle: 0 });
await glide(centre(allow2Armed), 850);
await sleep(350);
await press('review.allow');
const order = await submitting;
mark('order.placed', { order, confirmation: await rectOf('#order-confirmation') });
await sleep(900);
await shot('approved');
await sleep(900);
// The person closes the panel, and the page is in view again.
const close = await control(/^close$/i, { role: 'button' });
await glide(centre(close), 650);
await sleep(250);
await press('panel.close');
await gone(/permissions and activity/i, { role: 'dialog', timeout: 3000 }).catch(() => {});
mark('panel.closed');
await glide({ x: 720, y: H - 44 }, 650);
await attempt('cursor.move #order.confirmation', () => kiosk.cursor.move('#order.confirmation'));
await sleep(400);
await attempt('show.toast', () => kiosk.show.toast(order ? `Order ${order.id} is in. Enjoy!` : 'Your order is ready to place.', 'ok', 3000));
await sleep(2200);
await shot('placed');

// 5. The person stops the agent: its access is gone.
const stop = await control(/^stop/i, { role: 'button' });
await glide(centre(stop), 800);
await sleep(300);
await press('stop');
mark('stopped', { stop });
await sleep(600);
await attempt('act cart.add espresso', () => kiosk.act('cart.add', { sku: 'espresso' }));
await sleep(2200);
await shot('stopped');
mark('end');

if (!probe) await stopRecording();
client.close();
await browser.close();
writeFileSync(out.replace(/\.mp4$/, '.json'), JSON.stringify({ w: W, h: H, dsf: DSF, fps: FPS, frames: written, distinct, events, lines }, null, 1));
console.log(`\n${written} frames written (${distinct} distinct), ${(written / FPS).toFixed(1)} s -> ${out}`);
process.exit(0);
