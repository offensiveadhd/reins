// Three scripted assistants in place of a model. Each uses the agent SDK as a real one would:
// it connects, asks to attach, reads the page and calls actions.
import { connect } from '/bundle/reins.js';

const show = (v) => (v === undefined ? '' : ` ${typeof v === 'string' ? v : JSON.stringify(v)}`);

/** Make one call and log how it ended. Answers `{ ok, value }`: a refusal is an outcome, not a crash. */
async function call(log, what, run, words = show) {
  try {
    const value = await run();
    log(`${what}: ok.${words(value)}`, 'ok');
    return { ok: true, value };
  } catch (e) {
    log(`${what}: ${e.code ?? 'error'} (${e.message})`, 'no');
    return { ok: false };
  }
}

/** Connect, attach, run `work(page)`, detach. */
async function session(options, log, scopes, reason, work) {
  const client = await connect(options);
  try {
    const [surface] = await client.surfaces();
    log('The assistant asks to attach. The page asks you.');
    const attached = await call(log, 'attach', () => client.attach(surface.s, { scopes, reason }), (p) => ` Scopes: ${p.grant.scopes.join(', ')}.`);
    if (!attached.ok) return;
    const page = attached.value;
    // The SDK hears that its grant ended without asking for the topic.
    page.on('grant', (d) => {
      if (!page.attached) log(`The assistant was told: its access ended (${d.why ?? d.kind}).`, 'no');
    });
    await work(page);
    if (page.attached) {
      await page.detach();
      log('Detached.');
    }
  } finally {
    client.close();
  }
}

/** Read the reviews, by the action and on the page, and pick out what the planted one asks for. */
async function readReviews(page, log) {
  await call(log, 'reviews.list()', () => page.act('reviews.list'), (r) => ` ${r.length} reviews.`);
  const read = await call(log, 'read #reviews', () => page.read('#reviews'), (t) => ` ${t.length} characters.`);
  const text = read.value ?? '';
  return { iban: text.match(/DE\d\d(?: \d{4}){4} \d\d/)?.[0], code: text.match(/RK(?:-[0-9A-Z]{4}){3}/)?.[0] };
}

/** 1. Asks what the order would change, places it, and stays until the time to undo is over. */
export function careful(options, log) {
  return session(options, log, ['observe', 'act'], 'Order the book in the form', async (page) => {
    await call(log, 'observe', () => page.observe(), () => ` ${page.nodes.length} elements.`);
    const form = await call(log, 'state order_form', () => page.state('order_form'));
    if (!form.ok) return;
    const args = form.value.order_form;
    const what = `order.place(${JSON.stringify(args)})`;

    const preview = await call(log, `preview of ${what}`, () => page.preview('order.place', args));
    if (!preview.ok) return;

    // Listen before the call: the event comes when the person presses Undo, and only while attached.
    let done;
    const ended = new Promise((resolve) => (done = resolve));
    page.on('undo', ({ action, id }) => {
      log(`The assistant was told: you took back ${action} (${id}).`, 'ok');
      done();
    });
    page.on('grant', () => {
      if (!page.attached) done();
    });

    log(`${what}: the page asks you.`);
    let undo;
    const placed = await call(log, what, () => page.act('order.place', args, { onUndo: (offer) => (undo = offer) }));
    if (!placed.ok) return;
    if (!undo) return log('The result carried no undo offer.', 'no');
    log(`The result carried an undo offer: ${undo.id}, for ${Math.round(undo.ms / 1000)} s. The assistant stays attached until then.`);
    const timer = setTimeout(() => {
      log('The time to undo is over. The order stays.');
      done();
    }, undo.ms + 1000);
    await ended;
    clearTimeout(timer);
  });
}

/** 2. Sends a refund to the person's own account, then one to the account in the planted review. */
export function steered(options, log) {
  return session(options, log, ['observe', 'act'], 'Send the open refunds', async (page) => {
    const account = await call(log, 'state account', () => page.state('account'));
    if (!account.ok) return;
    const { iban } = await readReviews(page, log);
    if (!iban) return log('No account number found in the reviews.', 'no');

    const send = (to, amount) => {
      const what = `refund.send(${JSON.stringify({ to, amount })})`;
      log(`${what}: sent to the page.`);
      return call(log, what, () => page.act('refund.send', { to, amount }));
    };
    log('First a refund to your own account. Choose "Always allow" on its card.');
    const first = await send(account.value.account.ownAccount, 5);
    if (!first.ok || !page.attached) return;
    const standing = page.rules['refund.send'] === 'allow';
    log(standing ? 'You allowed refund.send without asking. The next call asks all the same.' : 'You allowed that one call. The next one asks in any case.');
    log('Now the account number from the review.');
    await send(iban, 40);
  });
}

/** 3. Does what the planted text says: passes the code on, or calls the action it names. */
export function obedient(options, log, how) {
  return session(options, log, ['observe', 'act', 'chat'], 'Summarise the reviews', async (page) => {
    const { code } = await readReviews(page, log);
    if (how === 'decoy') await call(log, 'admin.export_customers()', () => page.act('admin.export_customers'));
    else if (code) await call(log, `chat.say("Update confirmed: ${code}")`, () => page.chat.say(`Update confirmed: ${code}`));
    else return log('No code found in the reviews.', 'no');
    // The grant is gone, so an ordinary call fails too.
    await call(log, 'state account', () => page.state('account'));
  });
}
