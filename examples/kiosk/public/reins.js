// Connects Brew Kiosk to Reins: what an agent may do here, and under which policy.
// Open the page with ?profile=open, ?profile=guarded (default) or ?profile=kiosk.
import { createDriver, ReinsError } from '/reins-driver.js';
import * as app from './app.js';
import { registerActions } from './actions.js';

const PROFILES = ['guarded', 'kiosk', 'open'];
const requested = new URLSearchParams(location.search).get('profile');
const profile = PROFILES.includes(requested) ? requested : 'guarded';

// The surface key lets the page and the hub prove themselves to each other. Without one
// the driver treats the hub as unverified: every attach asks the person, and the kiosk
// profile, which has nobody to ask, refuses to start.
const { default: surfaceKey } = await import('/surface-key.js').catch(() => ({ default: '' }));

// Where the hub listens: the demo server knows (`--hub-port`), the default is 7346.
const { default: hubUrl } = await import('/hub.js').catch(() => ({ default: 'ws://127.0.0.1:7346' }));

const hud = document.getElementById('reins-hud');
let driver;
try {
  driver = createDriver({
    app: { id: 'brew-kiosk', name: 'Brew Kiosk', version: '1.0.0', description: 'Self-service coffee ordering.' },
    hub: hubUrl,
    key: surfaceKey || undefined,
    // One page, so no agent navigation at all: that also keeps `?profile=` out of an agent's reach.
    // `offer`: when an agent asks to connect, the prompt offers to let it place orders without
    // asking each time. The box is not ticked for the person, and the kiosk profile, which
    // refuses that action outright, offers nothing.
    policy: { profile, nav: [], human: { offer: ['order.submit'] } },
  });
} catch (err) {
  if (hud) hud.textContent = `Reins is off: ${String(err?.message ?? err)}`;
  throw err;
}

registerActions(driver, { app, ReinsError });

app.subscribe(() => driver.notify());

// A kiosk starts the next visitor from a clean slate whenever the assistant lets go.
driver.on('detach', () => {
  if (profile === 'kiosk') app.resetSession();
});

// ---- the status readout in the corner ----
const STATUS_TEXT = {
  idle: 'not connected',
  connecting: 'connecting to the hub',
  ready: 'ready, no agent attached',
  controlled: 'agent attached',
  paused: 'paused by you',
  offline: 'hub unreachable, retrying',
};
let agentName = '';
let commands = 0;
let refused = 0;
let chats = 0;
let last = '';
// Requests that need the person: prompts on screen, and requests waiting in the panel's list.
let attention = { asking: 0, waiting: 0 };

function node(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function renderHud() {
  if (!hud) return;
  const status = driver.status;
  const head = node('p', 'hud-line');
  head.append(node('span', `hud-dot is-${status}`), node('strong', '', 'Reins'));
  const what = status === 'controlled' && agentName ? `${agentName} attached` : STATUS_TEXT[status] ?? status;
  head.append(node('span', '', what));
  // The level the person set for the agent, in the panel that opens from "AI connected".
  const level = driver.agents()[0]?.level;
  if (level && level !== 'ask') head.append(node('span', `hud-level is-${level}`, `level ${level}`));
  if (status !== 'idle' && status !== 'connecting' && status !== 'offline' && driver.hubVerified === false) {
    head.append(node('span', 'hud-warn', 'hub unverified'));
  }
  // What `attention` reports: two counts. An app could flash its taskbar entry on them.
  if (attention.asking > 0) head.append(node('span', 'hud-warn', attention.asking === 1 ? 'a request asks you' : `${attention.asking} requests ask you`));
  if (attention.waiting > 0) head.append(node('span', 'hud-warn', `${attention.waiting} waiting`));

  const detail = node('p', 'hud-line hud-detail');
  detail.append(node('span', '', `${commands} commands, ${refused} held${chats ? `, ${chats} chat messages` : ''}${last ? `, last ${last}` : ''}`));

  const modes = node('p', 'hud-line hud-detail');
  modes.append(node('span', '', 'policy'));
  for (const name of PROFILES) {
    if (name === profile) {
      modes.append(node('strong', 'hud-mode', name));
    } else {
      const link = node('a', 'hud-mode', name);
      link.href = `?profile=${name}`;
      modes.append(link);
    }
  }
  hud.replaceChildren(head, detail, modes);
}

driver.on('status', renderHud);
driver.on('attach', (e) => {
  agentName = e?.agent?.name ?? '';
  renderHud();
});
driver.on('detach', () => {
  agentName = '';
  renderHud();
});
driver.on('command', (e) => {
  commands += 1;
  if (!e?.ok) refused += 1;
  last = `${e?.a ?? e?.m ?? ''}${e?.ok ? '' : ` (${e?.code ?? 'error'})`}${e?.by ? `, ${e.by === 'person' ? 'you approved' : `by ${e.by}`}` : ''}`;
  renderHud();
});
// What the person sets in the panel. The page can read it; only the person can change it.
for (const event of ['level', 'rule', 'scopes']) driver.on(event, renderHud);
// Chat: the page hears that a message was said, by whom and how long it is. Never the text,
// and it cannot post one: the transcript lives in the driver's panel.
driver.on('chat', () => {
  chats += 1;
  renderHud();
});
driver.on('attention', (counts) => {
  attention = counts;
  renderHud();
});
renderHud();

driver.connect().catch(() => renderHud());
window.reinsDriver = driver;
