// Reins with no hub process: the page, a broker and a scripted assistant all live in this tab.
// Everything comes from one file, the kit bundle. Copy this file as a starting point.
import { Broker, connect, createDriver, linkPair, randomToken, ReinsError } from '/bundle/reins.js';
import * as app from './app.js';
import { registerActions } from './actions.js';
import { CHAT_HELP, serveChat } from './chat-script.js';

const status = document.getElementById('assistant-status');
const runButton = document.getElementById('assistant-run');
const say = (text) => {
  status.textContent = text;
};

// 1. A broker in the tab. The assistant holds one credential; the secret never leaves this page.
const key = randomToken(32);
const broker = new Broker({
  agents: [{ kid: 'tab-assistant', key, name: 'Tab assistant', origins: [location.origin] }],
  surfaces: { origins: [location.origin] },
  policy: 'guarded',
});

// 2. The page side: the driver talks to the broker over an in-memory link.
const [pageEnd, brokerEnd] = linkPair();
broker.accept(brokerEnd, { origin: location.origin });
const driver = createDriver({
  app: { id: 'brew-kiosk', name: 'Brew Kiosk', version: '1.0.0', description: 'Self-service coffee ordering.' },
  link: pageEnd,
  // `offer`: the attach prompt offers to let the assistant place orders without asking each time.
  policy: { profile: 'guarded', nav: [], human: { offer: ['order.submit'] } },
});
registerActions(driver, { app, ReinsError });
app.subscribe(() => driver.notify());
await driver.connect();

// 3. The assistant side: any code in the tab (an AI model, here a script) connects the same way.
async function runAssistant() {
  const [agentEnd, brokerEnd2] = linkPair();
  broker.accept(brokerEnd2, { origin: location.origin });
  const client = await connect({ link: agentEnd, kid: 'tab-assistant', key, name: 'Tab assistant' });
  try {
    const surface = (await client.surfaces()).find((s) => s.app.id === 'brew-kiosk');
    if (!surface) throw new Error('the page is not registered');

    say('Asking to attach: the page will ask you.');
    const page = await client.attach(surface.s, { scopes: ['observe', 'act', 'cursor', 'show', 'chat'], reason: 'Add a drink to your order' });

    say('Attached. Moving the cursor.');
    await page.cursor.show('Assistant');
    await page.cursor.move('#menu.latte');
    await page.act('cart.add', { sku: 'latte' });
    await page.show.toast('Added a latte to your order', 'ok');
    await page.cursor.hide();
    if (page.grant.scopes.includes('chat')) {
      // The same scripted answers as the hub demo's agent, with no model: the person types in
      // the Chat tab of the panel that opens from "AI connected".
      say('Added a latte. Listening in the Chat tab: select "AI connected", then Chat. Type "stop" there to end.');
      const why = await serveChat(page, { hello: `I added a latte. ${CHAT_HELP}` });
      say(why === 'stop' ? 'You said stop. Detaching.' : 'The grant ended.');
    } else {
      say('Added a latte. Detaching.');
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    await page.detach();
    say('Done: the assistant detached.');
  } finally {
    client.close();
  }
}

runButton.disabled = false;
runButton.addEventListener('click', async () => {
  runButton.disabled = true;
  try {
    await runAssistant();
  } catch (err) {
    say(`Stopped: ${err instanceof ReinsError ? `${err.code}: ` : ''}${String(err?.message ?? err).slice(0, 120)}`);
  } finally {
    runButton.disabled = false;
  }
});
window.reinsDriver = driver;
