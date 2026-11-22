// A scripted agent that drives the Notes app through Reins, step by step.
//
//   node agent-demo.mjs [--url ws://127.0.0.1:7346] [--pace 800]
//
// Start the app first (`npx electron .`), or adopt the foreign one (`reins-electron -- ...`).
// The hub announced itself in the user's Reins folder, so the token is found without a path.
// Whatever the page's policy refuses is printed and the script carries on.
import { connect, printable, ReinsError } from '@reins/agent';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const pace = Number(arg('pace', 800));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const step = (n, text) => console.log(`\n[${n}] ${text}`);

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

const client = await connect({ url: arg('url', undefined), name: 'Demo agent' });
console.log(`connected to the hub as ${client.session}`);

// The page connects a moment after its window opens: give it a few seconds.
let surfaces = await client.surfaces();
for (const until = Date.now() + 10_000; surfaces.length === 0 && Date.now() < until; ) {
  await sleep(250);
  surfaces = await client.surfaces();
}
if (surfaces.length === 0) {
  console.log('No surface is connected. Start the app (npx electron .) and run this again.');
  client.close();
  process.exit(1);
}
const target = surfaces[0];
console.log(`surface ${target.s}: ${printable(target.app.name)} at ${printable(target.origin)}${target.verified ? ' (verified)' : ''}`);

step(1, 'Attach. The window asks the person; press Allow there.');
let notes;
await attempt('attach', async () => {
  notes = await client.attach(target.s, { scopes: ['observe', 'act', 'ui', 'cursor', 'show'], reason: 'Write two notes and publish them' });
});
if (!notes) {
  client.close();
  process.exit(1);
}
console.log(printable(notes.card()));
const declared = new Set(notes.manifest.actions.map((a) => a.name));

step(2, 'Read the screen as a compact tree.');
console.log(printable(await notes.observeText()));
await sleep(pace);

step(3, 'Type a note and press Add, as a person would.');
await notes.cursor.show('Demo agent');
await attempt('ui.type #note.input', () => notes.type('#note.input', 'Water the plants'));
await attempt('ui.click #note.add', () => notes.click('#note.add'));
await sleep(pace);

if (declared.has('note.add')) {
  step(4, "Add another through the app's own action: one message, no clicking.");
  await attempt('act note.add', () => notes.act('note.add', { text: 'Call the dentist' }));
  await sleep(pace);

  step(5, 'Publish. The action is sensitive, so the window asks the person first.');
  await attempt('act notes.publish', () => notes.act('notes.publish'));

  step(6, 'Try to delete everything. The guarded profile refuses a dangerous action outright.');
  await attempt('act notes.clear', () => notes.act('notes.clear'));

  step(7, 'Read the app state.');
  console.log(printable(JSON.stringify(await notes.state())));
} else {
  step(4, 'This app declares no actions (it was adopted, not built for Reins): the UI tree is all there is.');
}

step(8, 'What changed on screen since the last look.');
console.log(printable(await notes.observeText()));

await notes.show.toast('Done. Thank you.', 'success', 2500).catch(() => {});
await sleep(pace);
await notes.detach();
client.close();
console.log('\ndetached.');
