// Connects Brew Kiosk to Reins: what an agent may do here, and under which policy.
// Open the page with ?profile=open, ?profile=guarded (default) or ?profile=kiosk.
import { createDriver, ReinsError } from '/reins-driver.js';
import * as app from './app.js';

const PROFILES = ['guarded', 'kiosk', 'open'];
const requested = new URLSearchParams(location.search).get('profile');
const profile = PROFILES.includes(requested) ? requested : 'guarded';

// The surface key lets the page and the hub prove themselves to each other. Without one
// the driver treats the hub as unverified: every attach asks the person, and the kiosk
// profile, which has nobody to ask, refuses to start.
const { default: surfaceKey } = await import('/surface-key.js').catch(() => ({ default: '' }));

const hud = document.getElementById('reins-hud');
let driver;
try {
  driver = createDriver({
    app: { id: 'brew-kiosk', name: 'Brew Kiosk', version: '1.0.0', description: 'Self-service coffee ordering.' },
    hub: 'ws://127.0.0.1:7346',
    key: surfaceKey || undefined,
    // One page, so no agent navigation at all: that also keeps `?profile=` out of an agent's reach.
    policy: { profile, nav: [] },
  });
} catch (err) {
  if (hud) hud.textContent = `Reins is off: ${String(err?.message ?? err)}`;
  throw err;
}

/** A refusal by the app is the agent's to fix, so it goes back as bad arguments, not as a crash. */
const guard = (fn) => (args, ctx) => {
  try {
    return fn(args ?? {}, ctx);
  } catch (err) {
    throw new ReinsError('E_BAD_ARGS', String(err?.message ?? 'refused').slice(0, 120));
  }
};

const skus = app.MENU.map((item) => item.sku);
const sku = { type: 'string', enum: skus };
const totals = (cart) => ({ count: cart.count, total: cart.total, items: cart.items.map((i) => `${i.qty} ${i.sku}`) });

driver
  .action(
    { name: 'menu.list', description: 'List the drinks and their prices.', risk: 'safe', returns: 'menu' },
    () => app.MENU.map((item) => ({ sku: item.sku, name: item.name, price: item.price })),
  )
  .action(
    {
      name: 'cart.add',
      description: 'Add a drink to the order.',
      risk: 'safe',
      returns: 'cart totals',
      params: { type: 'object', properties: { sku, qty: { type: 'integer', minimum: 1, maximum: 9 } }, required: ['sku'] },
    },
    guard((args) => totals(app.addToCart(args.sku, args.qty ?? 1))),
  )
  .action(
    {
      name: 'cart.remove',
      description: 'Take a drink off the order.',
      risk: 'safe',
      returns: 'cart totals',
      params: { type: 'object', properties: { sku }, required: ['sku'] },
    },
    guard((args) => totals(app.removeFromCart(args.sku))),
  )
  .action({ name: 'cart.clear', description: 'Empty the order.', risk: 'safe' }, () => {
    app.clearCart();
  })
  .action(
    {
      name: 'customer.set',
      description: 'Set the name the order is called out under.',
      risk: 'safe',
      params: { type: 'object', properties: { name: { type: 'string', maxLength: 40 } }, required: ['name'] },
    },
    (args) => {
      app.setCustomer(args.name);
    },
  )
  .action(
    { name: 'order.submit', description: 'Place the order.', risk: 'sensitive', returns: 'order id and total' },
    guard(() => {
      const order = app.submitOrder();
      return { id: order.id, total: order.total };
    }),
  )
  .action(
    {
      name: 'order.refund',
      description: 'Refund a placed order.',
      risk: 'dangerous',
      params: { type: 'object', properties: { order: { type: 'string', maxLength: 12 } }, required: ['order'] },
    },
    guard((args) => app.refundOrder(args.order)),
  )
  .view(
    {
      name: 'insights',
      description: 'Bar chart in the Insights panel.',
      params: {
        type: 'object',
        properties: {
          title: { type: 'string', maxLength: 60 },
          unit: { type: 'string', maxLength: 12 },
          series: {
            type: 'array',
            maxItems: 8,
            items: {
              type: 'object',
              properties: { label: { type: 'string', maxLength: 24 }, value: { type: 'number', minimum: 0 } },
              required: ['label', 'value'],
            },
          },
        },
        required: ['title', 'series'],
      },
    },
    (data) => {
      app.showInsights(data);
    },
  )
  .state('cart', () => app.getState().cart, 'items and totals')
  .state('order', () => app.getState().lastOrder, 'the last order placed');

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
let last = '';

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
  if (status !== 'idle' && status !== 'connecting' && status !== 'offline' && driver.hubVerified === false) {
    head.append(node('span', 'hud-warn', 'hub unverified'));
  }

  const detail = node('p', 'hud-line hud-detail');
  detail.append(node('span', '', `${commands} commands, ${refused} held${last ? `, last ${last}` : ''}`));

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
  last = `${e?.a ?? e?.m ?? ''}${e?.ok ? '' : ` (${e?.code ?? 'error'})`}`;
  renderHud();
});
renderHud();

driver.connect().catch(() => renderHud());
window.reinsDriver = driver;
