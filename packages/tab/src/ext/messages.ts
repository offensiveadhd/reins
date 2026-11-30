/** What the extension's own window asks its service worker, and what comes back. */
import type { TabState } from '../relay.js';

export type PopupRequest =
  | { op: 'state'; tabId: number }
  | { op: 'adopt'; tabId: number }
  | { op: 'release'; tabId: number }
  | { op: 'settings' }
  /** `key`: a new surface key; `forget`: drop the stored one. With neither, the stored key stays. */
  | { op: 'save'; hub: string; key?: string; forget?: boolean };

export interface StateAnswer {
  state: TabState;
  /** The hub address in force. */
  hub: string;
}

export interface SettingsAnswer {
  hub: string;
  /** Whether a surface key is stored. The key itself is never sent back to the window. */
  hasKey: boolean;
}

export type ActionAnswer = { ok: true } | { ok: false; why: string };
