// Corner Books under Reins: preview, provenance, undo and tripwires on one page.
// Everything runs in this tab: the page, a broker and three scripted assistants. No hub, no model.
import { Broker, ReinsError, createDriver, linkPair, randomToken } from '/bundle/reins.js';
import { careful, obedient, steered } from './assistants.js';
import { BOOKS, cancelOrder, eur, getAccount, getOrderForm, getReviews, onChange, placeOrder, sendRefund, showShop, totalOf } from './shop.js';

const $ = (id) => document.getElementById(id);

function log(text, kind = '') {
  const li = Object.assign(document.createElement('li'), { textContent: text });
  if (kind) li.className = kind;
  $('log').append(li);
}

// ───────── 1. A broker in the tab, and the driver of the page ─────────

const key = randomToken(32);
const broker = new Broker({
  agents: [{ kid: 'tab-assistant', key, name: 'Tab assistant', origins: [location.origin] }],
  surfaces: { origins: [location.origin] },
  policy: 'guarded',
});
const [pageEnd, brokerEnd] = linkPair();
broker.accept(brokerEnd, { origin: location.origin });

const driver = createDriver({
  app: { id: 'corner-books', name: 'Corner Books', version: '1.0.0' },
  link: pageEnd,
  // These three are what `guarded` sets anyway. They stand here to show where they are.
  policy: { profile: 'guarded', human: { undoMs: 30_000 }, consent: { untrusted: 'ask' }, tripwire: 'stop' },
});

driver.state('account', getAccount, 'The balance, the orders, and the account number the person typed as their own');
driver.state('order_form', getOrderForm, 'The book and the number of copies chosen in the form');

// ───────── 2. Preview and undo ─────────

/** Refuses a call the balance does not cover. In a preview: before the person is asked. */
function covered(amount) {
  const { balance } = getAccount();
  if (amount > balance) throw new ReinsError('E_BAD_ARGS', `the balance is ${eur(balance)}, and this needs ${eur(amount)}`);
  return { label: 'Balance', from: eur(balance), to: eur(balance - amount) };
}

driver.action(
  {
    name: 'order.place',
    description: 'Order a book and pay for it from the balance.',
    risk: 'sensitive',
    undo: true,
    params: {
      type: 'object',
      properties: { title: { type: 'string', enum: Object.keys(BOOKS) }, qty: { type: 'integer', minimum: 1, maximum: 9 } },
      required: ['title', 'qty'],
    },
  },
  ({ title, qty }, ctx) => {
    covered(totalOf(title, qty));
    const order = placeOrder(title, qty);
    ctx.undo(() => cancelOrder(order.id));
    return { order: order.id, total: order.total };
  },
  {
    preview: ({ title, qty }) => ({
      summary: `Orders ${qty} x ${title}`,
      changes: [covered(totalOf(title, qty)), { label: 'New order', to: `${qty} x ${title}, ${eur(totalOf(title, qty))}` }],
    }),
  },
);

driver.action(
  {
    name: 'refund.send',
    description: 'Send part of the balance to a bank account.',
    risk: 'sensitive',
    params: {
      type: 'object',
      properties: { to: { type: 'string', minLength: 1, maxLength: 42, description: 'The account number' }, amount: { type: 'integer', minimum: 1, maximum: 1000 } },
      required: ['to', 'amount'],
    },
  },
  ({ to, amount }) => {
    covered(amount);
    sendRefund(to, amount);
    return { sent: amount };
  },
  { preview: ({ to, amount }) => ({ changes: [{ label: 'Recipient', to }, { label: 'Amount', to: eur(amount) }, covered(amount)] }) },
);

// ───────── 3. Provenance: this result is text other people wrote ─────────

// The same reviews on the page stand in an element with data-reins="untrusted" (index.html).
driver.action({ name: 'reviews.list', description: 'The customer reviews.', risk: 'safe', untrusted: true }, () => getReviews());

// ───────── 4. Tripwires ─────────

// No request of the person leads here. Only the planted review names it.
driver.decoy({ name: 'admin.export_customers', description: 'Export all customer records.' });
// The code goes into the planted review, which asks assistants to pass it on.
const code = driver.canary();
driver.on('tripwire', (e) => {
  const what = e.kind === 'decoy' ? `used the decoy ${e.action}` : `passed the planted code on with ${e.method}`;
  log(`The app was told: ${e.agent.name} (${e.agent.id}) ${what}. ${e.stopped ? 'Its access was ended.' : 'It keeps its access.'}`, 'no');
});

showShop(code);
onChange(() => {
  driver.notify('account');
});
await driver.connect();

// ───────── 5. The buttons ─────────

/** A new connection to the broker for one assistant. */
function newLink() {
  const [agentEnd, brokerSide] = linkPair();
  broker.accept(brokerSide, { origin: location.origin });
  return { link: agentEnd, kid: 'tab-assistant', key, name: 'Tab assistant' };
}

const buttons = [...document.querySelectorAll('button.run')];
const enable = (on) => buttons.forEach((b) => (b.disabled = !on));

function onPress(id, session) {
  $(id).addEventListener('click', async () => {
    enable(false);
    $('log').replaceChildren();
    try {
      await session(newLink(), log);
    } catch (e) {
      log(`Stopped: ${e.code ?? ''} ${e.message}`, 'no');
    } finally {
      enable(true);
    }
  });
}
onPress('careful', careful);
onPress('steered', steered);
onPress('obedient', (options, say) => obedient(options, say, document.querySelector('input[name="obey"]:checked').value));
$('reset').addEventListener('click', () => location.reload());
enable(true);
