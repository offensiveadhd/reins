/**
 * The extension's window: what the person sees when they open it on a tab. It says what
 * state that tab is in, hands it over or takes it back, and keeps the hub's address.
 *
 * Opening the window is what lets the extension into the tab at all (`activeTab`): the
 * browser grants that for the tab the person opened it on, and for no other.
 */
import { tabOrigin } from '../relay.js';
import type { TabState } from '../relay.js';
import type { ActionAnswer, PopupRequest, SettingsAnswer, StateAnswer } from './messages.js';

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
const ask = <A>(m: PopupRequest): Promise<A> => chrome.runtime.sendMessage(m) as Promise<A>;

const id = chrome.runtime.id ?? '';
/** `?tab=<id>` names the tab when the window is opened as a page of its own, which a test does. */
const named = Number(new URLSearchParams(location.search).get('tab'));

let tabId: number | undefined;
let busy = false;

function show(el: HTMLElement, on: boolean): void {
  el.hidden = !on;
}

function chip(kind: 'on' | 'wait' | 'ask' | 'bad' | '', text = ''): void {
  const c = $('chip');
  c.className = `chip ${kind}`;
  c.textContent = text;
  show(c, kind !== '');
}

/** Why the hub refused, in words, for the codes a person can do something about. */
function refusal(code: string | undefined): string {
  switch (code) {
    case 'E_ORIGIN':
      return 'The hub takes tabs from this extension, but not this kind of page. A local file or a page the browser sandboxed has to be named when the hub is started (--allow-origin).';
    case 'E_AUTH':
      return 'The hub wants a surface key for browser-tab, or the key stored here is not the one it holds. Check the key in the settings.';
    case 'E_BUSY':
    case 'E_RATE':
      return 'The hub is full or busy. The extension keeps trying.';
    case 'E_VERSION':
      return 'The hub speaks another version of the protocol than this extension.';
    default:
      return `The hub refused this tab${code ? ` (${code})` : ''}.`;
  }
}

function render(s: TabState, hub: string, canAdopt: boolean): void {
  const line = $('line');
  const help = $('help');
  show(help, false);
  show($('adopt'), !s.adopted && canAdopt);
  show($('release'), s.adopted);
  show($('note'), canAdopt || s.adopted);
  $('where').textContent = s.origin ?? '';

  if (!s.adopted) {
    chip('');
    line.textContent = canAdopt
      ? 'This tab is yours alone. No agent can see it or reach it.'
      : 'This tab cannot be handed over. It shows a page of the browser itself or of another extension.';
    return;
  }
  if (s.asking + s.waiting > 0) {
    chip('ask', 'asking');
    line.textContent = 'A request is waiting for your answer in the page. Nothing has run.';
    return;
  }
  switch (s.link) {
    case 'connected':
      chip('on', 'handed over');
      line.textContent = 'The hub lists this tab. An agent may now ask to connect, and you are asked in the page before it can.';
      return;
    case 'refused':
      chip('bad', 'refused');
      line.textContent = refusal(s.code);
      return;
    case 'unreachable':
      chip('bad', 'no hub');
      line.textContent = `No hub took the connection at ${hub}.`;
      $('help-text').textContent = 'Either none is running, or it was not told to take tabs from this extension. Start one that is:';
      $('cmd-up').textContent = `node "$HOME/.reins/reins.mjs" up --allow-extension ${id}`;
      $('cmd-hub').textContent = `npx --no -- reins-hub --profile guarded --allow-extension ${id}`;
      show(help, true);
      return;
    default:
      chip('wait', 'handed over');
      line.textContent = s.live ? `Connecting to the hub at ${hub}…` : 'Handed over. Waiting for the page.';
  }
}

async function refresh(): Promise<void> {
  if (tabId === undefined || busy) return;
  let url: string | undefined;
  try {
    url = (await chrome.tabs.get(tabId)).url;
  } catch {
    url = undefined;
  }
  const a = await ask<StateAnswer>({ op: 'state', tabId });
  if (a?.state === undefined) return;
  const origin = tabOrigin(url);
  render(origin !== undefined && a.state.origin === undefined ? { ...a.state, origin } : a.state, a.hub, origin !== undefined);
}

async function act(op: 'adopt' | 'release'): Promise<void> {
  if (tabId === undefined || busy) return;
  busy = true;
  const error = $('error');
  show(error, false);
  for (const b of [$<HTMLButtonElement>('adopt'), $<HTMLButtonElement>('release')]) b.disabled = true;
  try {
    const r = await ask<ActionAnswer>({ op, tabId });
    if (r?.ok === false) {
      error.textContent = r.why;
      show(error, true);
    }
  } finally {
    busy = false;
    for (const b of [$<HTMLButtonElement>('adopt'), $<HTMLButtonElement>('release')]) b.disabled = false;
    await refresh();
  }
}

async function loadSettings(): Promise<void> {
  const s = await ask<SettingsAnswer>({ op: 'settings' });
  if (s === undefined) return;
  $<HTMLInputElement>('hub').value = s.hub;
  $<HTMLInputElement>('key').value = '';
  $<HTMLInputElement>('key').placeholder = s.hasKey ? 'a key is stored; leave empty to keep it' : 'content of the key file';
  $('key-note').textContent = s.hasKey
    ? 'With the key, the page and the hub prove themselves to each other.'
    : 'Without one, pages say "Unverified hub": the extension cannot tell the hub from another program on its port. Give the hub a key (--surface-key browser-tab=<file>) and paste it here.';
  show($('forget'), s.hasKey);
}

async function save(forget: boolean): Promise<void> {
  const saved = $('saved');
  const key = $<HTMLInputElement>('key').value;
  const r = await ask<ActionAnswer>({ op: 'save', hub: $<HTMLInputElement>('hub').value, ...(key !== '' && !forget && { key }), ...(forget && { forget: true }) });
  saved.textContent = r?.ok === false ? r.why : 'Saved. It applies to tabs you hand over from now on.';
  saved.className = r?.ok === false ? 'small error' : 'small';
  if (r?.ok !== false) await loadSettings();
}

async function main(): Promise<void> {
  $('id').textContent = id;
  if (Number.isInteger(named) && named > 0) tabId = named;
  else {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    tabId = tab?.id;
  }
  $('adopt').addEventListener('click', () => void act('adopt'));
  $('release').addEventListener('click', () => void act('release'));
  $('form').addEventListener('submit', (e) => {
    e.preventDefault();
    void save(false);
  });
  $('forget').addEventListener('click', () => void save(true));
  for (const b of document.querySelectorAll<HTMLButtonElement>('button.copy')) {
    b.addEventListener('click', () => {
      const text = $(b.dataset['copy'] ?? '').textContent ?? '';
      void navigator.clipboard.writeText(text).then(
        () => {
          b.textContent = 'Copied';
          setTimeout(() => (b.textContent = 'Copy'), 1200);
        },
        () => {},
      );
    });
  }
  await loadSettings();
  if (tabId === undefined) {
    $('line').textContent = 'There is no tab to hand over here.';
    return;
  }
  await refresh();
  // The state moves while the window is open: the hub answers, an agent asks.
  setInterval(() => void refresh(), 700);
}

void main();
