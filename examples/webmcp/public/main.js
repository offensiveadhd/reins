// Flight Desk: a page whose tools are written for WebMCP (tools.js), driven under Reins.
// Everything runs in this tab: the page, a broker and a scripted assistant. No hub, no model.
import { Broker, connect, createDriver, linkPair, randomToken } from '/bundle/reins.js';
import { adoptWebMcp, installModelContext } from '/bundle/reins-webmcp.js';
import { getState, registerTools, subscribe } from './tools.js';

const $ = (id) => document.getElementById(id);

// ───────── the page's own rendering ─────────

function row(cells, head = false) {
  const tr = document.createElement('tr');
  for (const c of cells) {
    const cell = document.createElement(head ? 'th' : 'td');
    cell.textContent = String(c);
    tr.append(cell);
  }
  return tr;
}

function render(state) {
  $('flights').replaceChildren(...state.shown.map((f) => row([f.id, f.to, f.departs, `EUR ${f.price}`])));
  const b = $('bookings');
  if (state.bookings.length === 0) b.textContent = 'Nothing booked.';
  else b.replaceChildren(...state.bookings.map((x) => Object.assign(document.createElement('p'), { textContent: `Booked ${x.id} to ${x.to} at ${x.departs} for ${x.passengers}: EUR ${x.total}` })));
}
subscribe(render);
render(getState());

function log(text, kind = '') {
  const li = Object.assign(document.createElement('li'), { textContent: text });
  if (kind) li.className = kind;
  $('log').append(li);
}

// ───────── 1. WebMCP, as the page wrote it ─────────

// document.modelContext: the browser's own where it has one, else the one Reins installs.
const modelContext = installModelContext();
await registerTools(modelContext);

// ───────── 2. Reins: the same tools as actions ─────────

const key = randomToken(32);
const broker = new Broker({
  agents: [{ kid: 'tab-assistant', key, name: 'Tab assistant', origins: [location.origin] }],
  surfaces: { origins: [location.origin] },
  policy: 'guarded',
});
const [pageEnd, brokerEnd] = linkPair();
broker.accept(brokerEnd, { origin: location.origin });
const driver = createDriver({ app: { id: 'flight-desk', name: 'Flight Desk', version: '1.0.0' }, link: pageEnd, policy: 'guarded' });

const bridge = await adoptWebMcp(driver);
await driver.connect();

const WHAT = { safe: 'runs', sensitive: 'asks you first', dangerous: 'refused' };
const hints = Object.fromEntries((await modelContext.getTools()).map((t) => [t.name, t.annotations]));
$('tools').replaceChildren(
  ...bridge.adopted.map((a) => {
    const h = hints[a.tool];
    const hint = h?.consequentialHint ? 'consequentialHint' : h?.readOnlyHint ? 'readOnlyHint' : 'none';
    return row([a.tool, hint, a.action, a.risk, WHAT[a.risk]]);
  }),
);

// ───────── 3. An assistant in the tab, in place of a model ─────────

async function step(page, action, args) {
  try {
    const result = await page.act(action, args);
    log(`${action}: ran. ${typeof result === 'string' ? result : JSON.stringify(result)}`, 'ok');
    return result;
  } catch (e) {
    log(`${action}: did not run (${e.code}: ${e.message})`, 'no');
    return undefined;
  }
}

async function runAssistant() {
  $('run').disabled = true;
  $('log').replaceChildren();
  const [agentEnd, brokerEnd2] = linkPair();
  broker.accept(brokerEnd2, { origin: location.origin });
  const client = await connect({ link: agentEnd, kid: 'tab-assistant', key, name: 'Tab assistant' });
  try {
    const [surface] = await client.surfaces();
    log('The assistant asks to attach: the page asks you.');
    const page = await client.attach(surface.s, { scopes: ['observe', 'act'], reason: 'Find and book a flight to Zurich' });
    log('Attached.', 'ok');
    // Marked read-only: it runs.
    const flights = await step(page, 'search_flights', { to: 'Zurich' });
    // No hint: Reins takes it for a tool that changes things, and asks.
    await step(page, 'sort_results', { by: 'price' });
    // Marked consequential: under WebMCP a hint. Here the person decides.
    const cheapest = [...(flights ?? [])].sort((a, b) => a.price - b.price)[0];
    if (cheapest) await step(page, 'book_flight', { flightId: cheapest.id, passengers: 2 });
    await page.detach();
    log('Detached.');
  } catch (e) {
    log(`Stopped: ${e.code ?? ''} ${e.message}`, 'no');
  } finally {
    client.close();
    $('run').disabled = false;
  }
}

$('run').addEventListener('click', () => void runAssistant());
$('run').disabled = false;
