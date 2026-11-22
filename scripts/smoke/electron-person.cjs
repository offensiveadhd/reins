// The person, for scripts/smoke-electron.mjs and examples/electron/two-agents.mjs: loaded into
// the Electron app under test with `electron -r <this file>`, it does what a person at the
// window does, with real input, and prints what it saw.
//
// By itself it watches each window for a Reins consent prompt, prints what the prompt says,
// and presses Allow. A card that is taller than the window says "Scroll to the end to review
// everything before allowing", and its approving buttons wait until that was done: the
// person then turns the mouse wheel over the card until the hint is gone, and says so in
// its log, before it presses. Everything else it is told, one line at a time, in the file
// named by REINS_PERSON_CONTROL:
//
//   open-panel            press the "AI connected" indicator
//   tab <name>            press a tab of the panel: Permissions, Activity, Chat
//   level <name>          choose a level (Strict, Ask, Auto, Bypass) and, when the panel
//                         asks, press its confirm button once it is armed
//   switch <scope>        press the switch of one scope
//   press <button name>   press a button by the start of its name: Pause, Resume, Stop, Disconnect
//                         (level, switch and press take " @<agent name>" at the end, for
//                         the controls of one agent when several are attached)
//   say <text>            type into the Chat tab's field and press Enter
//   relay on              in the Chat tab, switch "Agents can hear each other" on, and
//                         press its confirm button once it is armed
//   chat-log              print what the Chat tab shows
//   panel-text            print what the panel shows
//   pill                  print what the indicator's button says
//   indicator             print everything the indicator says, its marks included
//   key <name>            press a key: Escape
//   allow on|off          press Allow on prompts by itself (on at the start), or leave them
//   allow-now | deny      press Allow or Deny on the prompt that is showing (Allow after
//                         scrolling the card to its end, where the card asks for that)
//   allow-unread          press Allow on the prompt that is showing without scrolling it,
//                         as a person in a hurry would: on a card that asks to be scrolled
//                         this does nothing, which is the rule a check wants to see
//   load <url>            have the window load another page, as its main process can
//   size <w> <h>          give the window another size (of its content), as a person does by
//                         dragging its edge; answers the size it had
//   reload | window | eval <expression> | quit
//
// It finds things the way a screen reader does, through the accessibility tree, since the
// prompt and the panel live in a closed shadow root that no page script can open. What it
// presses and types is input sent through the window's own debugger, which the page
// receives as trusted. That is exactly why a debugging connection is as good as sitting at
// the keyboard (docs/SECURITY.md), and why this file is a test tool and nothing else.
//
// Every command answers with one line: `PERSON ok <command>` or `PERSON failed <command>: why`.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');

const say = (line) => process.stdout.write(`PERSON ${line.replace(/\s+/g, ' ').trim()}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The window's debugger, attached. */
function debuggerOf(wc) {
  const dbg = wc.debugger;
  if (!dbg.isAttached()) dbg.attach('1.3');
  return dbg;
}

/** The accessibility tree of a window: its nodes, and a way to walk below one. */
async function tree(wc) {
  const { nodes } = await debuggerOf(wc).sendCommand('Accessibility.getFullAXTree');
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const below = (root) => {
    const out = [];
    const walk = (n) => {
      if (!n) return;
      out.push(n);
      for (const id of n.childIds ?? []) walk(byId.get(id));
    };
    for (const id of root.childIds ?? []) walk(byId.get(id));
    return out;
  };
  const is = (n, role, name) => !n.ignored && n.role?.value === role && (name === undefined || name.test(n.name?.value ?? ''));
  return {
    nodes,
    below,
    find: (role, name, among = nodes) => among.find((n) => is(n, role, name)),
    /** Everything a node says, in reading order. */
    text: (root) =>
      [root, ...below(root)]
        .filter((n) => !n.ignored && n.role?.value === 'StaticText' && n.name?.value)
        .map((n) => n.name.value)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim(),
    prop: (n, name) => n.properties?.find((p) => p.name === name)?.value?.value,
  };
}

/** Where a node is on screen, scrolled into view first. */
async function centre(wc, node) {
  const dbg = debuggerOf(wc);
  await dbg.sendCommand('DOM.scrollIntoViewIfNeeded', { backendNodeId: node.backendDOMNodeId }).catch(() => {});
  const { model } = await dbg.sendCommand('DOM.getBoxModel', { backendNodeId: node.backendDOMNodeId });
  const q = model.border;
  const xs = [q[0], q[2], q[4], q[6]];
  const ys = [q[1], q[3], q[5], q[7]];
  const at = { x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2, w: Math.max(...xs) - Math.min(...xs) };
  if (!(at.w > 0)) throw new Error('it has no size on screen');
  return at;
}

/** A real click: move, press, release. */
async function click(wc, node) {
  const dbg = debuggerOf(wc);
  const at = await centre(wc, node);
  await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y });
  await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: at.x, y: at.y, button: 'left', clickCount: 1 });
  await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: at.x, y: at.y, button: 'left', clickCount: 1 });
}

async function key(wc, name) {
  const codes = { Enter: 13, Escape: 27, Tab: 9 };
  const dbg = debuggerOf(wc);
  const event = { key: name, code: name, windowsVirtualKeyCode: codes[name], nativeVirtualKeyCode: codes[name] };
  // A key down and a key up, and no character: Enter in the chat field sends, it does not break the line.
  await dbg.sendCommand('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...event });
  await dbg.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
}

/** Where a node is on screen, as it lies: nothing is scrolled to find it. */
async function boxOf(wc, node) {
  const { model } = await debuggerOf(wc).sendCommand('DOM.getBoxModel', { backendNodeId: node.backendDOMNodeId });
  const q = model.border;
  const xs = [q[0], q[2], q[4], q[6]];
  const ys = [q[1], q[3], q[5], q[7]];
  return { x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2 };
}

/** What a card says while it holds more than fits: its approving buttons wait until it was scrolled to its end. */
const UNREAD = /Scroll to the end/i;

/**
 * Read a card to its end, as its own hint asks a person to: turn the mouse wheel over it
 * until the hint is gone. The wheel is real input, sent through the window's debugger like
 * every click here; nothing is scrolled from script. `pick` finds the card in a fresh tree.
 * Resolves with the number of turns: 0 for a card that fits and asks for nothing.
 */
async function readToEnd(wc, pick) {
  const dbg = debuggerOf(wc);
  for (let turns = 0; ; turns++) {
    const t = await tree(wc);
    const card = pick(t);
    if (!card || !UNREAD.test(t.text(card))) return turns;
    if (turns >= 40) throw new Error('the card still asks to be scrolled after 40 turns of the wheel');
    const at = await boxOf(wc, card);
    await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y });
    await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseWheel', x: at.x, y: at.y, deltaX: 0, deltaY: 240 });
    await sleep(150);
  }
}

/** Look until `pick` finds something, for at most `ms`. */
async function until(wc, pick, ms = 4000) {
  for (const end = Date.now() + ms; ; ) {
    const t = await tree(wc);
    const found = pick(t);
    if (found) return { t, found };
    if (Date.now() > end) return { t, found: undefined };
    await sleep(120);
  }
}

// ───────────────────────────── prompts ─────────────────────────────

let autoAllow = true;

/** The prompt that is showing, with its buttons. */
function promptOf(t) {
  const card = t.find('alertdialog');
  if (!card) return undefined;
  const inside = t.below(card);
  return { card, allow: t.find('button', /^Allow$/, inside), deny: t.find('button', /^Deny$/, inside), text: t.text(card) };
}

async function watch(wc) {
  let pressed = 0;
  while (!wc.isDestroyed()) {
    await sleep(200);
    try {
      if (!autoAllow) continue;
      const p = promptOf(await tree(wc));
      if (!p || !p.allow) continue;
      // Allow is not armed for the first half second, on purpose. A person reads first anyway.
      await sleep(900);
      if (wc.isDestroyed() || !autoAllow) continue;
      const again = promptOf(await tree(wc));
      if (!again || !again.allow) continue;
      say(`sees: ${again.text.slice(0, 400)}`);
      // A card that is taller than the window says so, and its Allow waits until it was read to the end.
      const turns = await readToEnd(wc, (t) => promptOf(t)?.card);
      if (turns > 0) say(`scrolled the card to its end, as it asks (${turns} turns of the mouse wheel)`);
      const ready = promptOf(await tree(wc));
      if (!ready || !ready.allow) continue;
      await click(wc, ready.allow);
      say(`pressed Allow (${++pressed})`);
      await sleep(600);
    } catch {
      // the page is loading, or the window is closing: look again
    }
  }
}

app.on('web-contents-created', (_event, wc) => {
  if (wc.getType() === 'window') void watch(wc);
});

// ───────────────────────────── what the person is told to do ─────────────────────────────

/** The app's windows, oldest first. */
const windows = [];
app.on('browser-window-created', (_event, w) => {
  windows.push(w);
  w.once('closed', () => windows.splice(windows.indexOf(w), 1));
});

const starts = (text) => new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i');

async function run(line) {
  const first = windows[0];
  const [cmd, ...words] = line.split(' ');
  const rest = words.join(' ');
  if (cmd === 'quit') return app.quit();
  if (cmd === 'allow') {
    autoAllow = rest !== 'off';
    return;
  }
  if (!first) throw new Error('no window');
  const wc = first.webContents;
  // "level Auto @Writer": the controls in the panel's section for that agent.
  const at = /^(.*) @(.+)$/.exec(rest);
  const what = at ? at[1] : rest;
  /** Find a control, inside one agent's section of the panel when the command named an agent. */
  const control = (x, role, name) => {
    if (!at) return x.find(role, name);
    // The section is labelled with the agent's name, in whatever punctuation the panel gives it.
    const section = x.find('region', new RegExp(at[2].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
    return section ? x.find(role, name, x.below(section)) : undefined;
  };
  switch (cmd) {
    case 'reload':
      wc.reload();
      return;
    case 'load':
      // From the main process: no will-navigate handler of the app is asked.
      await wc.loadURL(rest);
      return;
    case 'window': {
      const w = new BrowserWindow({ width: 700, height: 500, webPreferences: { contextIsolation: true, sandbox: true } });
      await w.loadURL(wc.getURL());
      return;
    }
    case 'eval':
      return JSON.stringify(await wc.executeJavaScript(rest));
    case 'size': {
      // Drag the window to another size, as a person does by its edge. Answers the size it had.
      const [w, h] = rest.split(' ').map(Number);
      if (!(w > 0) || !(h > 0)) throw new Error('size <width> <height>');
      const was = first.getContentSize();
      first.setContentSize(w, h);
      await sleep(400);
      return `${was[0]} ${was[1]}`;
    }
    case 'open-panel': {
      const { t, found } = await until(wc, (x) => x.find('button', /^AI connected/));
      if (!found) throw new Error('no indicator');
      if (t.find('dialog', /permissions/i)) return 'already open';
      await click(wc, found);
      if (!(await until(wc, (x) => x.find('dialog', /permissions/i))).found) throw new Error('the panel did not open');
      return;
    }
    case 'tab': {
      const { found } = await until(wc, (x) => x.find('tab', starts(rest)));
      if (!found) throw new Error('no such tab');
      await click(wc, found);
      return;
    }
    case 'level': {
      const { found } = await until(wc, (x) => control(x, 'radio', starts(what)));
      if (!found) throw new Error('that level is not on offer');
      await click(wc, found);
      // Raising asks once more. Its button ignores a press for the first half second.
      const step = await until(wc, (x) => x.find('group', /^Set .* to /), 1500);
      if (!step.found) return 'applied at once';
      const said = step.t.text(step.found);
      await sleep(700);
      // A confirm step that holds more than fits waits to be read to its end, like a card.
      const turns = await readToEnd(wc, (x) => x.find('group', /^Set .* to /));
      const armed = await until(wc, (x) => {
        const b = x.find('button', /^Set to /);
        return b && x.prop(b, 'disabled') !== true ? b : undefined;
      });
      if (!armed.found) throw new Error('the confirm button did not arm');
      await click(wc, armed.found);
      return `confirmed${turns > 0 ? ` (after scrolling the step to its end, ${turns} turns of the mouse wheel)` : ''}: ${said.slice(0, 300)}`;
    }
    case 'switch': {
      const { found } = await until(wc, (x) => control(x, 'switch', starts(`${what} `)));
      if (!found) throw new Error('no such switch');
      // Switching back on waits for the list to settle after the last change.
      await sleep(600);
      await click(wc, found);
      return;
    }
    case 'press': {
      const { found } = await until(wc, (x) => control(x, 'button', starts(what)));
      if (!found) throw new Error('no such button');
      await click(wc, found);
      return;
    }
    case 'allow-now':
    case 'allow-unread':
    case 'deny': {
      const { t: seen, found } = await until(wc, (x) => promptOf(x)?.[cmd === 'deny' ? 'deny' : 'allow']);
      if (!found) throw new Error('no prompt is showing');
      // Allow is not armed for the first half second.
      await sleep(700);
      if (cmd === 'deny') {
        await click(wc, found);
        return promptOf(seen).text.slice(0, 300);
      }
      // What the card says now that it is laid out: its hint about scrolling comes with that.
      const shown = promptOf(await tree(wc));
      if (!shown || !shown.allow) throw new Error('the prompt went away');
      const text = shown.text;
      if (cmd === 'allow-unread') {
        // What a person in a hurry does: press Allow on a card they did not read to its end.
        await click(wc, shown.allow);
        return `pressed Allow without scrolling; the card ${UNREAD.test(text) ? 'asks to be scrolled to its end' : 'fits and asks for no scrolling'}: ${text.slice(0, 200)}`;
      }
      const turns = await readToEnd(wc, (x) => promptOf(x)?.card);
      const ready = promptOf(await tree(wc));
      if (!ready || !ready.allow) throw new Error('the prompt went away');
      await click(wc, ready.allow);
      return `${turns > 0 ? `scrolled the card to its end (${turns} turns of the mouse wheel), then pressed Allow` : 'pressed Allow'}: ${text.slice(0, 260)}`;
    }
    case 'say': {
      const { found } = await until(wc, (x) => x.find('textbox', /^Message /));
      if (!found) throw new Error('the Chat tab has no field to type in');
      await click(wc, found);
      await debuggerOf(wc).sendCommand('Input.insertText', { text: rest });
      await sleep(150);
      await key(wc, 'Enter');
      return;
    }
    case 'chat-log': {
      const { t, found } = await until(wc, (x) => x.find('log', /^Chat messages/), 2000);
      if (!found) throw new Error('the Chat tab is not showing');
      return t.text(found) || '(empty)';
    }
    case 'panel-text': {
      const { t, found } = await until(wc, (x) => x.find('dialog', /permissions/i), 2000);
      if (!found) throw new Error('the panel is not open');
      return t.text(found);
    }
    case 'indicator': {
      const { t: seen, found } = await until(wc, (x) => x.find('status', /AI connected/) ?? x.nodes.find((n) => !n.ignored && n.role?.value === 'status' && /AI connected/.test(x.text(n))), 2000);
      if (!found) throw new Error('no indicator');
      return seen.text(found);
    }
    case 'relay': {
      // The switch is the person's: off under the guarded profile until they turn it on.
      const name = /agents can hear each other/i;
      const { found } = await until(wc, (x) => x.find('switch', name) ?? x.find('checkbox', name) ?? x.find('button', name), 3000);
      if (!found) throw new Error('the Chat tab has no switch for agents hearing each other');
      await sleep(600);
      await click(wc, found);
      // Switching on asks once more, in a box that names the agents; its button ignores a press at first.
      const confirm = /^Let (them|it) hear/i;
      const step = await until(wc, (x) => x.nodes.find((n) => !n.ignored && n.role?.value === 'group' && /hear (each other|the others)\?/i.test(n.name?.value ?? '')) ?? x.find('button', confirm), 1500);
      if (!step.found) return 'applied at once';
      const said = step.t.text(step.found) || step.found.name?.value || '';
      await sleep(700);
      const box = (x) => x.nodes.find((n) => !n.ignored && n.role?.value === 'group' && /hear (each other|the others)\?/i.test(n.name?.value ?? ''));
      const turns = await readToEnd(wc, box);
      const armed = await until(wc, (x) => {
        const b = x.find('button', confirm);
        return b && x.prop(b, 'disabled') !== true ? b : undefined;
      });
      if (!armed.found) throw new Error('the confirm button did not arm');
      await click(wc, armed.found);
      return `confirmed${turns > 0 ? ` (after scrolling the step to its end, ${turns} turns of the mouse wheel)` : ''}: ${said.slice(0, 300)}`;
    }
    case 'pill': {
      const { t, found } = await until(wc, (x) => x.find('button', /^AI connected/) ?? x.find('status', /AI connected/), 2000);
      if (!found) throw new Error('no indicator');
      return t.text(found) || found.name?.value;
    }
    case 'key':
      await key(wc, rest);
      return;
    default:
      throw new Error('unknown command');
  }
}

const control = process.env.REINS_PERSON_CONTROL;
if (control) {
  let done = 0;
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    let lines;
    try {
      lines = fs.readFileSync(control, 'utf8').split(/\r?\n/).filter(Boolean);
    } catch {
      return;
    }
    busy = true;
    for (const line of lines.slice(done)) {
      done++;
      try {
        const answer = await run(line);
        say(`ok ${line}${answer ? ` -> ${answer}` : ''}`);
      } catch (e) {
        say(`failed ${line}: ${e.message}`);
      }
    }
    busy = false;
  }, 150);
}
