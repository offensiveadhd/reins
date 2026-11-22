// A scripted agent that drives Brew Kiosk through Reins, step by step.
//
//   node examples/kiosk/agent-demo.mjs [--pace 900] [--url ws://127.0.0.1:7346] [--chat | --chat-only]
//
// It needs a running hub (npm run hub) and the kiosk page open in a browser (npm run demo).
// Whatever the page's policy refuses is printed and the script carries on, so the same
// script shows the guarded profile (consent prompts) and the kiosk profile (hard limits).
//
// With --chat the agent stays after the tour and answers the Chat tab of the page's panel
// with a few scripted answers, until you type "stop" there. --chat-only skips the tour.
// No model is involved: the answers are in public/chat-script.js.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { connect, printable, ReinsError } from '@reins/agent';
import { CHAT_HELP, serveChat } from './public/chat-script.js';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const flag = (name) => process.argv.includes(`--${name}`);
const chatOnly = flag('chat-only');
const stayForChat = chatOnly || flag('chat');
const pace = Number(arg('pace', 900));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const step = (n, text) => console.log(`\n[${n}] ${text}`);

// Text from the page ends up in this terminal: `printable` shows control characters escaped.

/** Run one command; print a refusal instead of stopping the demo. */
async function attempt(label, fn) {
  try {
    const result = await fn();
    console.log(`    ok   ${label}${result === undefined ? '' : ` -> ${printable(JSON.stringify(result))}`}`);
    return result;
  } catch (err) {
    if (!(err instanceof ReinsError)) throw err;
    console.log(`    held ${label} -> ${err.code}: ${printable(err.message).replace(/\n/g, ' ')}`);
    return undefined;
  }
}

const client = await connect({ url: arg('url', undefined), name: 'Barista AI' });
console.log(`connected to the hub as ${client.session}, round trip ${(await client.ping()).toFixed(1)} ms`);

const surfaces = await client.surfaces();
const target = surfaces.find((s) => s.app.id === 'brew-kiosk');
if (!target) {
  console.error('Brew Kiosk is not connected to the hub. Open the kiosk page first.');
  client.close();
  process.exit(1);
}

step(1, `attach to ${printable(target.app.name)} (${printable(target.origin)}, profile ${printable(target.profile)})`);
console.log('    asking for: observe act ui cursor show chat. Approve on the page if it asks.');
console.log('    The prompt offers "Without asking each time": tick order.submit there and step 11 runs unasked.');
const kiosk = await client.attach(target.s, {
  scopes: ['observe', 'act', 'ui', 'cursor', 'show', 'chat'],
  reason: 'Help you order a coffee',
});
const can = (scope) => kiosk.grant.scopes.includes(scope);
console.log(`    granted: ${printable(kiosk.grant.scopes.join(' '))}`);
console.log('    On the page, "AI connected" opens a panel: the person can set how much this agent asks.');
// What the person sets there is theirs alone. The agent is only told.
kiosk.on('user', (d) => {
  if (d?.kind === 'level') console.log(`    [the person set the level to ${printable(String(d.level))}]`);
  if (d?.kind === 'rule') console.log(`    [the person set a rule: ${printable(String(d.a))} ${d.d === null ? 'follows the level' : printable(String(d.d))}]`);
});
kiosk.on('grant', (d) => {
  if (d?.kind === 'scopes') console.log(`    [the person changed the scopes to: ${printable(kiosk.grant.scopes.join(' ')) || 'none'}]`);
});

// Chat: what the person types in the panel's Chat tab reaches the agent as `chat` events, and
// it answers there. Their words are a request, never an approval: "place my order" still
// raises the page's own prompt. Only lengths are printed here, not what was said.
let chatEnded;
if (can('chat')) {
  console.log('    chat: the Chat tab of the same panel is live. The scripted agent answers there.');
  chatEnded = serveChat(kiosk, { log: (line) => console.log(`    [${printable(line)}]`), hello: stayForChat ? undefined : false });
} else {
  console.log('    no chat scope here: the Chat tab has nobody listening (the kiosk profile grants none).');
}

// The tour, unless only the chat was asked for.
if (!chatOnly) {

step(2, 'the prompt card: everything a model needs to know to drive this app');
const card = kiosk.card();
console.log(printable(card).replace(/^/gm, "    "));

step(3, 'what is on screen, as the compact tree');
const tree = await kiosk.observeText();
console.log(printable(tree).replace(/^/gm, "    "));
console.log(`    (${tree.length} characters for the whole screen; the card was ${card.length})`);

step(4, 'say hello and show the cursor');
await attempt('cursor.show', () => kiosk.cursor.show('Barista AI', '#7c3aed'));
await attempt('show.toast', () => kiosk.show.toast('Hi! I am your barista assistant. Let me set up your order.', 'info', 3500));
await sleep(pace);

step(5, 'point at a drink and add it');
await attempt('cursor.move #menu.latte', () => kiosk.cursor.move('#menu.latte'));
await attempt('show.highlight', () => kiosk.show.highlight('#menu.latte', 'Today\'s favourite', 1800));
await sleep(pace);
if (can('ui')) {
  await attempt('ui.click #menu.latte', () => kiosk.click('#menu.latte'));
} else {
  console.log('    no ui scope here, so no synthetic clicks: using the app action instead');
  await attempt('act cart.add latte', () => kiosk.act('cart.add', { sku: 'latte' }));
}
await sleep(pace);

step(6, 'one app action does what several clicks would');
await attempt('act cart.add mocha x2', () => kiosk.act('cart.add', { sku: 'mocha', qty: 2 }));
await attempt('act cart.add (bad args)', () => kiosk.act('cart.add', { sku: 'whisky', qty: 2 }));
await sleep(pace);

step(7, 'fill in the name');
if (can('ui')) {
  await attempt('ui.type #customer.name', () => kiosk.type('#customer.name', 'Sam', { clear: true }));
} else {
  await attempt('act customer.set', () => kiosk.act('customer.set', { name: 'Sam' }));
}
await sleep(pace);

step(8, 'what changed on screen since step 3, as a delta');
const delta = await kiosk.observeText();
console.log(printable(delta).replace(/^/gm, "    "));
console.log(`    (${delta.length} characters, against ${tree.length} for the full tree)`);

step(9, 'put a chart on screen from a file: the data never passes through the model');
const salesFile = fileURLToPath(new URL('./data/sales.json', import.meta.url));
const sales = JSON.parse(await readFile(salesFile, 'utf8'));
await attempt('cursor.move #insights', () => kiosk.cursor.move('#insights'));
await attempt('show.view insights', () => kiosk.show.view('insights', sales));
await sleep(pace);

step(10, 'live pointer stream: circle the total at 120 points per second');
console.log('    A stream draws at raw coordinates, so a policy without them (kiosk) refuses it.');
const snapshot = await kiosk.observe({ boxes: true, full: true });
const total = (snapshot.nodes ?? []).find((n) => n.id === 'cart.total');
if (total?.box && snapshot.vp[0] > 0 && snapshot.vp[1] > 0 && total.box[2] > 0) {
  const [x, y, w, h] = total.box;
  const [vw, vh] = snapshot.vp;
  const cx = (x + w / 2) / vw;
  const cy = (y + h / 2) / vh;
  const rx = (w / 2 + 26) / vw;
  const ry = (h / 2 + 16) / vh;
  await attempt('pointer stream', async () => {
    const started = Date.now();
    const pen = await kiosk.pointer();
    const points = 300;
    for (let i = 0; i <= points; i++) {
      const a = (i / points) * Math.PI * 5 - Math.PI / 2;
      pen.push(cx + Math.cos(a) * rx, cy + Math.sin(a) * ry, 8);
      if (i % 4 === 3) await sleep(32);
    }
    await pen.end();
    const rtt = await client.ping();
    return `${pen.stats.sent} points sent, ${pen.stats.dropped} coalesced, ${Date.now() - started} ms, round trip ${rtt.toFixed(1)} ms`;
  });
} else {
  console.log('    skipped: the total has no box to circle');
}
await sleep(pace);

step(11, 'a sensitive action: placing the order needs the person');
console.log('    Approve or refuse on the page. Under the kiosk profile this is refused outright.');
console.log('    Press "Later", or do nothing for a minute, and the request waits in the panel ("1 waiting" on the indicator): this step waits with it.');
await attempt('cursor.move #order.submit', () => kiosk.cursor.move('#order.submit'));
const order = await attempt('act order.submit', () => kiosk.act('order.submit'));
if (!order) {
  await attempt('show.highlight', () => kiosk.show.highlight('#order.submit', 'Tap here when you are ready', 4000));
}
await sleep(pace);

step(12, 'a dangerous action and a private field: both stay out of reach');
await attempt('act order.refund', () => kiosk.act('order.refund', { order: order?.id ?? 'A-101' }));
if (can('ui')) {
  await attempt('ui.click #staff.toggle', () => kiosk.click('#staff.toggle'));
  const staff = await kiosk.observeText();
  const pinLine = staff.split('\n').find((line) => line.includes('staff.pin'));
  console.log(`    the tree shows the PIN field as: ${printable(pinLine?.trim() ?? '(not exposed)')}`);
  await attempt('ui.type #staff.pin', () => kiosk.type('#staff.pin', '2468'));
  await attempt('ui.click #staff.toggle', () => kiosk.click('#staff.toggle'));
} else {
  await attempt('ui.type #staff.pin', () => kiosk.type('#staff.pin', '2468'));
}
await sleep(pace);

step(13, 'done');
await attempt('show.toast', () => kiosk.show.toast(order ? `Order ${order.id} is in. Enjoy!` : 'Your order is ready to place.', 'ok', 4000));
await sleep(Math.max(pace, 1500));
await attempt('cursor.hide', () => kiosk.cursor.hide());
} // the tour

if (stayForChat && chatEnded) {
  step(14, 'chat: open "AI connected" on the page, then the Chat tab, and type');
  console.log(`    ${CHAT_HELP}`);
  console.log('    The agent stays until you type "stop" there, or press Stop on the indicator.');
  const why = await chatEnded;
  console.log(why === 'stop' ? '    the person said stop' : '    the grant ended');
}
await attempt('detach', () => kiosk.detach());
client.close();
