/**
 * The extension's service worker: `relay.ts` with the browser's API under it.
 *
 * It asks for three permissions. `activeTab`: the tab the person opened the extension's
 * window on, and no other, for as long as that tab stays on the same site. `scripting`: to
 * run the driver in that tab. `storage`: the hub's address and, when the person gave one, a
 * surface key. It has no access to any site by itself, and reads no page it was not handed.
 */
import { DEFAULT_HUB, Relay, loopbackHub } from '../relay.js';
import type { Badge, Settings } from '../relay.js';
import type { ActionAnswer, PopupRequest, SettingsAnswer, StateAnswer } from './messages.js';

const ADOPTED = 'adopted';

async function settings(): Promise<Settings> {
  const s = await chrome.storage.local.get(['hub', 'key']);
  const hub = typeof s['hub'] === 'string' && s['hub'] !== '' ? s['hub'] : DEFAULT_HUB;
  const key = typeof s['key'] === 'string' && s['key'] !== '' ? s['key'] : undefined;
  return key !== undefined ? { hub, key } : { hub };
}

const BADGES: Record<Badge, { text: string; color: string; title: string }> = {
  off: { text: '', color: '#6b6b76', title: 'Reins: hand this tab to an AI agent' },
  waiting: { text: '…', color: '#6b6b76', title: 'Reins: this tab is handed over, and not connected to a hub' },
  on: { text: 'on', color: '#1a7f4b', title: 'Reins: this tab is handed over. An agent may ask to connect' },
  asking: { text: '?', color: '#b25e00', title: 'Reins: a request is waiting for your answer in this tab' },
};

function badge(tabId: number, state: Badge): void {
  const b = BADGES[state];
  // A tab that closed meanwhile has no badge to set.
  chrome.action.setBadgeText({ tabId, text: b.text }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color: b.color }).catch(() => {});
  chrome.action.setTitle({ tabId, title: b.title }).catch(() => {});
}

const relay = new Relay({
  settings,
  // Session storage: gone when the browser closes, and not readable from a content script.
  load: async () => ((await chrome.storage.session.get(ADOPTED))[ADOPTED] ?? {}) as Record<string, { origin: string; since: number }>,
  save: (all) => chrome.storage.session.set({ [ADOPTED]: all }),
  tabUrl: async (tabId) => {
    try {
      return (await chrome.tabs.get(tabId)).url;
    } catch {
      return undefined;
    }
  },
  inject: async (tabId) => {
    await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ['content.js'], world: 'ISOLATED', injectImmediately: true });
  },
  badge,
  socket: (url, protocol) => new WebSocket(url, protocol) as unknown as import('../relay.js').SocketLike,
  every: (ms, fn) => {
    const t = setInterval(fn, ms);
    return () => clearInterval(t);
  },
  now: () => Date.now(),
});

chrome.runtime.onConnect.addListener((port) => relay.connected(port));
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'complete') void relay.navigated(tabId);
});
chrome.tabs.onRemoved.addListener((tabId) => void relay.removed(tabId));

/** Is the sender one of this extension's own pages (its window)? A content script's sender carries the page's URL. */
function fromOwnPage(sender: chrome.runtime.MessageSender): boolean {
  return sender.id === chrome.runtime.id && typeof sender.url === 'string' && sender.url.startsWith(chrome.runtime.getURL(''));
}

async function answer(m: PopupRequest): Promise<StateAnswer | SettingsAnswer | ActionAnswer> {
  switch (m.op) {
    case 'state':
      return { state: await relay.state(m.tabId), hub: (await settings()).hub };
    case 'adopt':
      return relay.adopt(m.tabId);
    case 'release':
      await relay.release(m.tabId);
      return { ok: true };
    case 'settings': {
      const s = await settings();
      return { hub: s.hub, hasKey: s.key !== undefined };
    }
    case 'save': {
      let hub: string;
      try {
        hub = loopbackHub(m.hub.trim() === '' ? DEFAULT_HUB : m.hub.trim());
      } catch (e) {
        return { ok: false, why: (e as Error).message };
      }
      const key = typeof m.key === 'string' ? m.key.trim() : '';
      if (key !== '' && key.length < 32) return { ok: false, why: 'a surface key has at least 32 characters: paste the content of the key file' };
      await chrome.storage.local.set({ hub });
      if (key !== '') await chrome.storage.local.set({ key });
      else if (m.forget === true) await chrome.storage.local.remove('key');
      return { ok: true };
    }
  }
}

chrome.runtime.onMessage.addListener((m: PopupRequest, sender, sendResponse) => {
  if (!fromOwnPage(sender) || typeof m !== 'object' || m === null) return false;
  if ((m.op === 'state' || m.op === 'adopt' || m.op === 'release') && !(typeof m.tabId === 'number' && Number.isInteger(m.tabId))) return false;
  answer(m).then(sendResponse, () => sendResponse({ ok: false, why: 'the extension could not do that' }));
  return true;
});
