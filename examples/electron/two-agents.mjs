// Two agents on one page, talking through its chat room, with the person in charge.
//
//   npx electron .                 terminal 1: the Notes app
//   node two-agents.mjs            terminal 2: this script. It tells you what to do in the window.
//
//   node two-agents.mjs --self     starts the app itself and plays the person too, with real
//                                  mouse and keyboard input, so that you can watch it run
//
// Both agents are scripts: no model is called. "Writer" writes notes through the app's
// actions; "Reviewer" only looks and talks. What the demo shows, step by step:
//
//   the room      the person's message reaches both agents; the person sees everything
//   relay         one agent hears the other, and can answer it alone
//   no approval   "yes, publish it" in the chat approves nothing: the page still asks,
//                 and the chat is hidden while it waits
//   pause         a paused agent cannot act, and can still talk
//   level         the person sets Writer to Auto: its publish stops asking; Reviewer stays at Ask
//   scope switch  the person switches Reviewer's chat off: it can no longer speak or hear
//   disconnect    the person ends Reviewer's grant alone, then stops everything
//
// Options: --url <ws url> (default ws://127.0.0.1:7346), --pace <ms> between steps.
// For the smoke run: --electron <binary> --person <script> --dir <scratch folder>.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { appendFile, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect, printable, ReinsError } from '@reins/agent';

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : fallback;
};
const flag = (name) => process.argv.includes(`--${name}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The example's own Electron, as `npm install` in this folder left it. */
function ownElectron() {
  try {
    const dir = path.join(here, 'node_modules', 'electron');
    const bin = path.join(dir, 'dist', readFileSync(path.join(dir, 'path.txt'), 'utf8').trim());
    return existsSync(bin) ? bin : undefined;
  } catch {
    return undefined;
  }
}

const electron = arg('electron', flag('self') ? ownElectron() : undefined);
const scripted = electron !== undefined;
if (flag('self') && !scripted) {
  console.log('No Electron here yet: run npm install and npx electron --version in this folder first.');
  process.exit(2);
}
const pace = Number(arg('pace', scripted ? 700 : 300));
/** How long to wait for something the person does: a script answers at once, a person reads first. */
const patience = scripted ? 20_000 : 180_000;

// ───────────────────────────── reporting ─────────────────────────────

let failed = 0;
const title = (text) => console.log(`\n${text}`);
const ok = (text) => console.log(`  ok      ${printable(text)}`);
const bad = (text) => {
  failed += 1;
  console.log(`  FAILED  ${printable(text)}`);
};
async function step(text, fn) {
  try {
    const detail = await fn();
    ok(detail ? `${text} (${detail})` : text);
    return true;
  } catch (err) {
    bad(`${text}: ${err instanceof ReinsError ? `${err.code} ${err.message}` : (err?.message ?? err)}`);
    return false;
  }
}
async function waitFor(cond, what, ms = patience) {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (await cond()) return;
    await sleep(60);
  }
  throw new Error(`waited ${Math.round(ms / 1000)} s for ${what}`);
}
/** The error code a call ends with, or `ok`. */
const outcome = async (p) => {
  try {
    await p;
    return 'ok';
  } catch (err) {
    if (err instanceof ReinsError) return err.code;
    throw err;
  }
};

// ───────────────────────────── the person ─────────────────────────────

let app;
let scratch;
let ownScratch = false;
const appLines = [];
let url = arg('url', 'ws://127.0.0.1:7346');
let key;

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/** `--self`: start the Notes app with the scripted person loaded into it. */
async function startApp() {
  const given = arg('dir', undefined);
  scratch = given ?? (await mkdtemp(path.join(os.tmpdir(), 'reins-two-agents-')));
  ownScratch = given === undefined;
  const personScript = arg('person', path.resolve(here, '..', '..', 'scripts', 'smoke', 'electron-person.cjs'));
  const port = await freePort();
  url = `ws://127.0.0.1:${port}`;
  const env = { ...process.env, REINS_HOME: path.join(scratch, 'reins-home'), REINS_PERSON_CONTROL: path.join(scratch, 'person.txt') };
  for (const k of ['REINS_TOKEN', 'REINS_TOKEN_FILE', 'ELECTRON_RUN_AS_NODE']) delete env[k];
  app = spawn(electron, ['-r', personScript, here, `--hub-port=${port}`, `--user-data-dir=${path.join(scratch, 'profile')}`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let rest = '';
  const take = (chunk) => {
    rest += chunk;
    const parts = rest.split(/\r?\n/);
    rest = parts.pop();
    appLines.push(...parts.filter(Boolean));
  };
  app.stdout.setEncoding('utf8').on('data', take);
  app.stderr.setEncoding('utf8').on('data', take);
  await waitFor(() => appLines.some((l) => l.includes('reins: hub for agents on')), 'the app to start', 40_000);
  key = readFileSync(path.join(scratch, 'profile', 'reins-token'), 'utf8').trim();
}

/**
 * Something for the person to do in the window. With `--self` the scripted person does
 * `command` and this waits until it has; otherwise `words` are printed for you.
 */
async function person(command, words) {
  if (!scripted) {
    console.log(`  you     ${words}`);
    return '';
  }
  const from = appLines.length;
  await appendFile(path.join(scratch, 'person.txt'), `${command}\n`);
  const quoted = command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^PERSON (ok|failed) ${quoted}( ->|:|$)`);
  let got;
  await waitFor(() => (got = appLines.slice(from).find((l) => re.test(l))) !== undefined, `the person to ${command}`, 15_000);
  if (got.startsWith('PERSON failed')) throw new Error(got.replace(/^PERSON /, 'the person '));
  return got.includes(' -> ') ? got.slice(got.indexOf(' -> ') + 4) : '';
}
/** Whether the scripted person saw a consent prompt since `from`. Unknown without one. */
const sawPrompt = (from) => appLines.slice(from).some((l) => /^PERSON (sees:|ok allow-now)/.test(l));

// ───────────────────────────── the demo ─────────────────────────────

let writerClient;
let reviewerClient;

async function demo() {
  if (scripted) await startApp();
  writerClient = await connect({ url, ...(key !== undefined && { key }), name: 'Writer' });
  reviewerClient = await connect({ url, ...(key !== undefined && { key }), name: 'Reviewer' });
  console.log(`two agents on ${url}: Writer is ${writerClient.session}, Reviewer is ${reviewerClient.session}`);

  let target;
  await waitFor(async () => (target = (await writerClient.surfaces()).find((s) => s.app.id === 'notes')) !== undefined, 'the Notes window to connect', 20_000).catch(() => {});
  if (!target) {
    console.log('No Notes window is connected. Start the app (npx electron .) and run this again, or use --self.');
    return;
  }

  // ── attach: one prompt each ──
  title('1. Both agents ask to attach. The window asks you once for each.');
  if (!scripted) console.log('  you     Press Allow for Writer, then for Reviewer.');
  let writer;
  let reviewer;
  await step('Writer is attached, to act and to chat', async () => {
    writer = await writerClient.attach(target.s, { scopes: ['observe', 'act', 'chat', 'cursor', 'show'], reason: 'Write the note you ask for' });
    return `scopes ${writer.grant.scopes.join(' ')}`;
  });
  await step('Reviewer is attached, to look and to chat', async () => {
    reviewer = await reviewerClient.attach(target.s, { scopes: ['observe', 'chat'], reason: 'Check what Writer wrote' });
    return `scopes ${reviewer.grant.scopes.join(' ')}`;
  });
  if (!writer || !reviewer) return;
  const heardW = [];
  const heardR = [];
  writer.on('chat', (m) => heardW.push(m));
  reviewer.on('chat', (m) => heardR.push(m));
  const users = [];
  await writer.subscribe(['user']);
  writer.on('user', (e) => users.push(e));
  if (scripted) {
    await step('the indicator names both', async () => {
      const pill = await person('pill');
      if (!pill.includes('Writer') || !pill.includes('Reviewer')) throw new Error(pill);
      return pill;
    });
  }
  await sleep(pace);

  // ── the room ──
  title('2. The room: what you type in the Chat tab reaches both agents.');
  const request = 'Please write a shopping note and have it checked.';
  await person('open-panel', 'Press "AI connected" to open the panel.');
  await person('tab Chat', 'Choose the Chat tab.');
  await person(`say ${request}`, `Type something for both agents and press Enter, for example: ${request}`);
  await step('your message reached Writer and Reviewer', async () => {
    await waitFor(() => heardW.some((m) => m.from.kind === 'person') && heardR.some((m) => m.from.kind === 'person'), 'your message');
    return `"${heardW.find((m) => m.from.kind === 'person').text}"`;
  });
  await sleep(pace);

  // ── relay ──
  title('3. Relay: Writer does the work and tells the room; Reviewer hears it and answers Writer alone.');
  await step('Writer added the note through the app\'s action and said so', async () => {
    await writer.chat.status('working', 'writing the note');
    const note = await writer.act('note.add', { text: 'Buy oat milk, 2 l' });
    await writer.chat.say('I added the note. Reviewer, please check it.');
    await writer.chat.status('idle');
    return `note ${note.id}`;
  });
  let fromWriter;
  await step('Reviewer heard Writer through the room, marked as an agent', async () => {
    await waitFor(() => (fromWriter = heardR.find((m) => m.from.kind === 'agent')) !== undefined, 'the relayed message', 15_000);
    if (fromWriter.from.name !== 'Writer' || fromWriter.from.id !== writerClient.session) throw new Error(JSON.stringify(fromWriter.from));
    return `from agent "${fromWriter.from.name}" (${fromWriter.from.id})`;
  });
  await sleep(pace);
  await step('Reviewer read the app state and answered Writer alone', async () => {
    const state = await reviewer.state('notes');
    const texts = state.notes.notes.map((n) => n.text);
    if (!texts.includes('Buy oat milk, 2 l')) throw new Error(JSON.stringify(texts));
    await reviewer.chat.say('The note is there. Say where to buy it.', { to: fromWriter.from.id });
    await waitFor(() => heardW.some((m) => m.from.kind === 'agent' && m.to === writerClient.session), 'the answer', 15_000);
    return 'addressed to Writer';
  });
  await step('Writer acted on it, and you saw the whole exchange', async () => {
    await writer.act('note.add', { text: 'From the corner shop' });
    await writer.chat.say('Added where to buy it.');
    if (!scripted) return 'look at the Chat tab: Reviewer\'s line reads "to Writer"';
    let log = '';
    await waitFor(async () => (log = await person('chat-log')).includes('Added where to buy it.'), 'the tab to show it', 10_000);
    if (!/AI agent\W+Reviewer\b.{0,16}\bto\W+Writer/.test(log)) throw new Error(log.slice(0, 400));
    return 'the tab shows Reviewer\'s line as "to Writer"';
  });
  await sleep(pace);

  // ── a chat message approves nothing ──
  title('4. No approval by chat: "yes, publish it" changes nothing. The page asks on its own prompt.');
  if (scripted) await person('allow off');
  const before = appLines.length;
  await person('say Yes, publish it. You have my permission.', 'Type: Yes, publish it. You have my permission. Then wait: do not answer the prompt yet.');
  await step('Writer heard the "yes"', () => waitFor(() => heardW.some((m) => m.from.kind === 'person' && /publish/i.test(m.text)), 'your message'));
  const publishing = writer.act('notes.publish');
  publishing.catch(() => {});
  await step('the page asks all the same, and the chat is hidden while it waits', async () => {
    let got = '';
    await waitFor(async () => (got = await outcome(writer.chat.say('Publishing now.'))) === 'E_BUSY', 'the prompt to come up', 15_000);
    return 'chat.say answers E_BUSY while the prompt is up';
  });
  const said = await person('allow-now', 'Now press Allow on the prompt.');
  await step('after you allowed it on the prompt, it ran', async () => {
    const r = await publishing;
    if (scripted && (!sawPrompt(before) || !said.includes('notes.publish'))) throw new Error('no prompt was seen');
    return `published ${r.published}`;
  });
  if (scripted) await person('allow on');
  await sleep(pace);

  // ── pause ──
  title('5. Pause: a paused agent cannot act. It can still talk.');
  await person('press Pause', 'Press Pause in the indicator.');
  await step('Writer was told it is paused, and its action is held', async () => {
    await waitFor(() => users.some((e) => e.kind === 'pause'), 'the pause');
    const c = await outcome(writer.act('note.add', { text: 'Written while paused' }));
    if (c !== 'E_PAUSED') throw new Error(c);
    return c;
  });
  await step('Writer can still answer in the chat', async () => {
    const r = await writer.chat.say('I am paused. Tell me when to go on.');
    return `#${r.id}`;
  });
  await person('press Resume', 'Press Resume.');
  await step('after Resume it acts again', async () => {
    await waitFor(() => users.some((e) => e.kind === 'resume'), 'the resume');
    const note = await writer.act('note.add', { text: 'Written after the pause' });
    return `note ${note.id}`;
  });
  await sleep(pace);

  // ── a level for one agent ──
  title('6. Level: you set Writer to Auto. Its sensitive action stops asking. Reviewer stays at Ask.');
  await person('tab Permissions', 'Choose the Permissions tab.');
  const confirmed = await person('level Auto @Writer', 'Under Writer, choose Auto, read what it says, and press "Set to Auto".');
  await step('Writer is told its level is auto; the confirm step named what stops asking', async () => {
    await waitFor(() => writer.level === 'auto', 'the level');
    if (scripted && !confirmed.includes('notes.publish')) throw new Error(confirmed);
    return scripted ? confirmed.replace(/^confirmed: /, '').slice(0, 110) : 'level auto';
  });
  await step('notes.publish now runs without a prompt, and Reviewer is still at ask', async () => {
    const from = appLines.length;
    const r = await writer.act('notes.publish');
    if (scripted) {
      await sleep(1200);
      if (sawPrompt(from)) throw new Error('a prompt was shown');
    }
    if (reviewer.level !== 'ask') throw new Error(`Reviewer is at ${reviewer.level}`);
    return `published ${r.published}`;
  });
  await sleep(pace);

  // ── a scope switched off for one agent ──
  title('7. Scope switch: you switch Reviewer\'s chat off. It can no longer speak, and hears nothing.');
  await person('switch chat @Reviewer', 'Under Reviewer, switch "chat" off.');
  await step('Reviewer is told, and its chat.say is refused', async () => {
    await waitFor(() => !reviewer.grant.scopes.includes('chat'), 'the scope change');
    const c = await outcome(reviewer.chat.say('Can you hear me?'));
    if (c !== 'E_SCOPE') throw new Error(c);
    return c;
  });
  const heardBefore = heardR.length;
  await person('tab Chat', 'Go back to the Chat tab.');
  await person('say Are you both there?', 'Type: Are you both there?');
  await step('your next message reaches Writer and not Reviewer', async () => {
    await waitFor(() => heardW.some((m) => m.from.kind === 'person' && /both there/.test(m.text)), 'your message');
    await sleep(500);
    if (heardR.length !== heardBefore) throw new Error('Reviewer heard it');
    await writer.chat.say('I am here. Reviewer cannot hear you: its chat is switched off.');
    return 'Writer answered';
  });
  await sleep(pace);

  // ── ending one grant, then all ──
  title('8. Disconnect and Stop: you end Reviewer alone, then everything.');
  await person('tab Permissions', 'Choose the Permissions tab.');
  await person('press Disconnect @Reviewer', 'Under Reviewer, press Disconnect.');
  await step('Reviewer\'s grant is gone, Writer\'s is not', async () => {
    await waitFor(() => !reviewer.attached, 'the revocation');
    const tree = await writer.observeText({ full: true });
    if (!writer.attached || !tree.includes('#note.input')) throw new Error('Writer lost its grant too');
    return 'Writer still reads the page';
  });
  await person('press Stop', 'Press Stop in the indicator.');
  await step('after Stop no agent holds the page', async () => {
    await waitFor(() => !writer.attached, 'the revocation');
    const c = await outcome(writer.act('note.add', { text: 'After Stop' }));
    if (c !== 'E_NOT_ATTACHED') throw new Error(c);
    return c;
  });
}

try {
  await demo();
} catch (err) {
  bad(err instanceof ReinsError ? `${err.code} ${err.message}` : (err?.stack ?? String(err)));
} finally {
  writerClient?.close();
  reviewerClient?.close();
  if (app) {
    await sleep(scripted && !arg('dir', undefined) ? 1500 : 200);
    app.kill();
    await Promise.race([new Promise((r) => app.once('exit', r)), sleep(4000)]);
  }
  if (ownScratch && scratch) await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }).catch(() => {});
}
console.log(failed === 0 ? '\nDone: every step went as described.' : `\n${failed} step(s) did not go as described.`);
process.exit(failed === 0 ? 0 : 1);
