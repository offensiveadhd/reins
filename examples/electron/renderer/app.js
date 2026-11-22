// The Notes page. It works by itself; the second half makes it a Reins surface when the
// window was prepared for that (the preload put `window.reinsElectron` there).

const notes = [];
let nextId = 1;
let published = 0;

const $ = (id) => document.getElementById(id);

function render() {
  const list = $('notes');
  list.replaceChildren(
    ...notes.map((n) => {
      const li = document.createElement('li');
      const text = document.createElement('span');
      text.textContent = n.text;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = 'Remove';
      remove.setAttribute('aria-label', `Remove note ${n.id}`);
      remove.addEventListener('click', () => removeNote(n.id));
      li.append(text, remove);
      return li;
    }),
  );
  $('published').textContent = published ? `Published ${published} note${published === 1 ? '' : 's'}.` : '';
  changed?.();
}

function addNote(text) {
  const clean = String(text).trim().slice(0, 200);
  if (!clean) throw new Error('a note needs some text');
  const note = { id: nextId++, text: clean };
  notes.push(note);
  render();
  return note;
}

function removeNote(id) {
  const i = notes.findIndex((n) => n.id === id);
  if (i === -1) return false;
  notes.splice(i, 1);
  render();
  return true;
}

function publish() {
  published = notes.length;
  render();
  return { published };
}

$('add-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const input = $('note-input');
  if (!input.value.trim()) return;
  addNote(input.value);
  input.value = '';
});
$('publish').addEventListener('click', publish);

/** Set once the driver runs: tells it that the `notes` state changed. */
let changed;
render();

// ───────── Reins ─────────

async function reins() {
  const status = $('reins-status');
  if (!window.reinsElectron) {
    status.textContent = 'This window was started without Reins.';
    return;
  }
  // The two bundles: served next to the page under app://, read from the repository under file://.
  const base = location.protocol === 'file:' ? '../../../dist/bundle/' : './reins/';
  const [{ createDriver, ReinsError }, { electronLink, electronAttention }] = await Promise.all([import(`${base}reins-driver.js`), import(`${base}reins-electron.js`)]);

  const driver = createDriver({
    app: { id: 'notes', name: 'Notes', version: '0.1.0', description: 'A small note pad.' },
    // The link to the broker in the main process. The app built it, so it counts as verified.
    link: await electronLink(),
    // The same policy as the hub in main.mjs, where the reason for chatRelay is written down:
    // this app lets the agents attached to it hear each other in its chat.
    // The card on which the person lets an agent connect offers to publish without asking
    // each time: a box to tick there, the same rule they could set in the panel later.
    policy: { profile: 'guarded', chatRelay: true, human: { offer: ['notes.publish'] } },
  });
  // How many requests ask or wait goes to the main process, which flashes the taskbar button
  // while this window is not in front (main.mjs, `attention`). Two numbers, no text.
  electronAttention(driver);

  driver
    .action(
      {
        name: 'note.add',
        description: 'Add a note.',
        risk: 'safe',
        returns: 'the note',
        params: { type: 'object', properties: { text: { type: 'string', minLength: 1, maxLength: 200 } }, required: ['text'] },
      },
      ({ text }) => addNote(text),
    )
    .action(
      {
        name: 'note.remove',
        description: 'Remove a note by its id.',
        risk: 'safe',
        params: { type: 'object', properties: { id: { type: 'integer', minimum: 1 } }, required: ['id'] },
      },
      ({ id }) => {
        if (!removeNote(id)) throw new ReinsError('E_BAD_ARGS', 'no note has that id');
        return { removed: id };
      },
    )
    // Sensitive: the person is asked in the window before it runs.
    .action({ name: 'notes.publish', description: 'Publish every note.', risk: 'sensitive', returns: 'how many were published' }, () => publish())
    // Dangerous: the guarded profile refuses it outright.
    .action({ name: 'notes.clear', description: 'Delete every note.', risk: 'dangerous' }, () => {
      notes.length = 0;
      render();
    })
    .state('notes', () => ({ notes: notes.map((n) => ({ ...n })), published }), 'the notes and how many are published');

  changed = () => driver.notify('notes');
  driver.on('status', (s) => (status.textContent = `Reins: ${s}`));
  await driver.connect();
}

reins().catch((e) => {
  $('reins-status').textContent = `Reins: ${e.code ?? 'error'}: ${e.message}`;
});
