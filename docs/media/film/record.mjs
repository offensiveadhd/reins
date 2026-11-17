// Records one real session of the Brew Kiosk demo for the README film.
//
//   node docs/media/film/record.mjs [--out <file.mp4>] [--scheme light|dark] [--slow 5] [--probe]
//
// Needs the demo server (npm run demo) and the hub (npm run demo:hub) running, ffmpeg on PATH, Chrome, and
// puppeteer-core, which comes with the HyperFrames CLI (npm i -g hyperframes).
// CHROME_PATH and PUPPETEER_CORE_DIR override where Chrome and puppeteer-core are looked for.
// --probe runs the session without recording and saves stills of each moment to qa/.
// Headless Chrome shows the kiosk; a Reins agent drives it through the hub; the person's
// clicks (Allow, Pause, Resume, Stop) are real mouse input sent through the DevTools protocol.
// Frames come from Chrome's screencast and go straight into ffmpeg at a constant 30 fps.
// The pointer itself is not in the frames: its path and click times are written to a JSON log
// so the film can draw it.
import { execSync, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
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

const W = 1280;
const H = 720;
const DSF = 2;
// Slow motion: the page's clocks, timers and animations run SLOW times slower than real time and the footage is
// written SLOW times faster, so a 2560x1440 capture that manages only ~13 frames a second still gives every frame of 30.
const SLOW = Number(arg('slow', 5));
const FPS = 30;
const out = arg('out', join(here, 'assets', 'take.mp4'));
mkdirSync(dirname(out), { recursive: true });
mkdirSync(join(here, 'qa'), { recursive: true });
const scheme = arg('scheme', 'light');
const probe = flag('probe');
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
await page.goto('http://127.0.0.1:5173/', { waitUntil: 'load' });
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

// ---- finding things on screen (the overlay lives in a closed shadow root: use the accessibility tree) ----
async function axButtons() {
  const { nodes } = await cdp.send('Accessibility.getFullAXTree');
  return nodes.filter((n) => !n.ignored && n.backendDOMNodeId && ['button', 'dialog', 'alertdialog'].includes(n.role?.value));
}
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
/** The on-screen box of the control whose accessible name matches, waiting for it to appear. */
async function control(nameRe, { role, timeout = 30000 } = {}) {
  const until = Date.now() + timeout;
  for (;;) {
    for (const n of await axButtons()) {
      if (role && n.role.value !== role) continue;
      if (!nameRe.test(n.name?.value ?? '')) continue;
      const box = await boxOf(n.backendDOMNodeId);
      if (box && box.w > 0 && box.h > 0) return { name: n.name.value, role: n.role.value, ...box };
    }
    if (Date.now() > until) throw new Error(`no control matching ${nameRe} on screen`);
    await rawSleep(80);
  }
}
async function dumpControls(label) {
  const found = [];
  for (const n of await axButtons()) {
    const box = await boxOf(n.backendDOMNodeId);
    if (box && box.w > 0) found.push({ role: n.role.value, name: (n.name?.value ?? '').slice(0, 70), ...box });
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
const centre = (b) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });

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

const client = await connect({ name: 'Barista AI' });
const surfaces = (await client.surfaces()).filter((s) => s.app.id === 'brew-kiosk');
if (surfaces.length !== 1) {
  console.error(`expected one Brew Kiosk surface on the hub, found ${surfaces.length}`);
  client.close();
  await browser.close();
  process.exit(1);
}

if (!probe) await startRecording();
else t0 = Date.now();
mark('start', { w: W, h: H, dsf: DSF, fps: FPS, scheme, slow: SLOW });
await sleep(1500);

// 1. The agent asks to attach: the page shows the consent card.
say('attach Brew Kiosk: observe act ui cursor show');
const attaching = client.attach(surfaces[0].s, { scopes: ['observe', 'act', 'ui', 'cursor', 'show'], reason: 'Help you order a coffee' });
const allow1 = await control(/^allow/i, { role: 'button' });
mark('consent.shown', { allow: allow1 });
await dumpControls('consent');
if (probe) await page.screenshot({ path: join(here, 'qa', 'probe-consent.png') });
await sleep(1800);
await glide(centre(allow1), 900);
await sleep(350);
await press('consent.allow');
const kiosk = await attaching;
say(`granted: ${kiosk.grant.scopes.join(' ')}`);
mark('attached');
await sleep(500);
await glide({ x: 700, y: 678 }, 700);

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
await sleep(900);
mark('drive.done', { cart: await rectOf('[data-reins-id="cart"]'), total: await rectOf('#cart-total'), place: await rectOf('#place-order') });
await dumpControls('driving');
if (probe) await page.screenshot({ path: join(here, 'qa', 'probe-driving.png') });

// 3. The person pauses. The agent's next commands are refused.
const pause = await control(/^pause/i, { role: 'button' });
await glide(centre(pause), 800);
await sleep(250);
await press('pause');
mark('paused', { pause });
await sleep(700);
await attempt('cursor.move #order.submit', () => kiosk.cursor.move('#order.submit'));
await sleep(500);
await attempt('act order.submit', () => kiosk.act('order.submit'));
await sleep(1400);
if (probe) await page.screenshot({ path: join(here, 'qa', 'probe-paused.png') });
const resume = await control(/^resume/i, { role: 'button' });
await sleep(300);
await press('resume');
mark('resumed', { resume });
await sleep(700);
await glide({ x: 760, y: 676 }, 600);

// 4. The agent goes for the order: a sensitive action, so the page asks the person.
mark('submit.move');
await attempt('cursor.move #order.submit', () => kiosk.cursor.move('#order.submit'));
await sleep(500);
say('act order.submit: waiting for the person');
const submitting = attempt('act order.submit', () => kiosk.act('order.submit'));
const allow2 = await control(/^allow/i, { role: 'button' });
mark('approval.shown', { allow: allow2 });
await dumpControls('approval');
if (probe) await page.screenshot({ path: join(here, 'qa', 'probe-approval.png') });
await sleep(2000);
await glide(centre(allow2), 850);
await sleep(350);
await press('approval.allow');
const order = await submitting;
await glide({ x: 720, y: 676 }, 650);
await attempt('cursor.move #insights', () => kiosk.cursor.move('#insights'));
mark('order.placed', { order, confirmation: await rectOf('#order-confirmation') });
await sleep(400);
await attempt('show.toast', () => kiosk.show.toast(order ? `Order ${order.id} is in. Enjoy!` : 'Your order is ready to place.', 'ok', 3000));
await sleep(2200);
if (probe) await page.screenshot({ path: join(here, 'qa', 'probe-placed.png') });

// 5. The person stops the agent: its access is gone.
const stop = await control(/^stop/i, { role: 'button' });
await glide(centre(stop), 800);
await sleep(300);
await press('stop');
mark('stopped', { stop });
await sleep(600);
await attempt('act cart.add espresso', () => kiosk.act('cart.add', { sku: 'espresso' }));
await sleep(2200);
if (probe) await page.screenshot({ path: join(here, 'qa', 'probe-stopped.png') });
mark('end');

if (!probe) await stopRecording();
client.close();
await browser.close();
writeFileSync(out.replace(/\.mp4$/, '.json'), JSON.stringify({ w: W, h: H, dsf: DSF, fps: FPS, frames: written, distinct, events, lines }, null, 1));
console.log(`\n${written} frames written (${distinct} distinct), ${(written / FPS).toFixed(1)} s -> ${out}`);
process.exit(0);
