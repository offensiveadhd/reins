/**
 * The driver for a tab, started from the page's own JavaScript (SPEC 15, `@reins/tab`):
 * pasted into the console, run from a bookmark, or loaded from a URL by a line of script.
 * Built into one file with the global `ReinsTab` (`reins-tab.iife.js`, and
 * `reins-tab.min.js` to paste or to serve).
 *
 * It is the driver an adopted app gets: the `guarded` profile, no declared actions, the UI
 * tree, the cursor, synthetic input and the chat, behind the consent prompt. What differs
 * from the extension is where it runs and who opens the socket:
 *
 * - It runs in the page's own world. The page's scripts share every object with it and can
 *   defeat its prompt (docs/SECURITY.md, "Script in the page's own JavaScript realm"). Use
 *   it on a page whose script you trust as you trust the agent.
 * - The page opens the socket to the hub itself. The hub admits it for the pass the pasted
 *   code carries (`reins-tab paste`, a hub started with `--allow-paste`), or else for its
 *   origin (`--allow-origin`). The page's Content Security Policy has to allow the
 *   connection, and the browser may ask whether this site may reach programs on this device.
 *
 * It dials a hub on a loopback address and no other.
 */
import type { AppInfo, Level, Scope } from '@reins/core';
import { createDriver } from '@reins/driver';
import type { Driver } from '@reins/driver';
import { pagePolicy } from '@reins/electron/page';
import { DEFAULT_HUB, PAGE_HOSTS, loopbackHub } from './hub-url.js';

export interface TabOptions {
  /** The hub's ws URL, on a loopback address. Default `ws://127.0.0.1:7346/`. */
  hub?: string;
  /** The surface key, when the hub holds one for the app id. Anything in the page can read it. */
  key?: string;
  /** A pass, as `reins-tab paste` puts one into the code it prints: the hub then admits this page whatever its origin. */
  pass?: string;
  /** How the surface names itself. Default: id `browser-tab`, named after the page's host. */
  app?: Partial<AppInfo>;
  /** Permission levels the person may set beyond Strict and Ask. Default none. */
  levels?: Level[];
  /** The scopes an agent may be granted. Default: those of the guarded profile. */
  scopes?: Scope[];
  /** Write nothing to the console. */
  quiet?: boolean;
}

export interface TabHandle {
  /** The driver's status: `connecting`, `ready`, `controlled`, `paused`, `offline`. */
  readonly status: string;
  /** End it: the driver disconnects and does not connect again. */
  stop(): void;
}

/** One per document, whatever loaded it and however often. */
const SLOT = Symbol.for('reins.tab.inpage');
const APP_ID = 'browser-tab';

interface Running extends TabHandle {
  driver: Driver;
}

function slot(): Record<symbol, Running | undefined> {
  return globalThis as unknown as Record<symbol, Running | undefined>;
}

/**
 * Make this tab a surface. Returns at once; the driver connects and keeps trying. A second
 * call while one runs returns the one that runs.
 */
export function start(options: TabOptions = {}): TabHandle {
  const say = (line: string, level: 'info' | 'warn' | 'error' = 'info'): void => {
    if (options.quiet !== true) console[level](`[Reins] ${line}`);
  };
  const running = slot()[SLOT];
  if (running !== undefined) {
    say('already running in this tab. ReinsTab.stop() ends it.');
    return running;
  }
  const origin = String(location.origin);
  let hub: string;
  try {
    hub = loopbackHub(options.hub ?? DEFAULT_HUB, PAGE_HOSTS);
  } catch (e) {
    say(`not started: ${(e as Error).message}.`, 'error');
    throw e;
  }
  let host = '';
  try {
    host = location.host;
  } catch {
    // a page without one
  }
  const app: AppInfo = {
    id: APP_ID,
    name: host !== '' ? host.slice(0, 80) : 'Browser tab',
    version: '0',
    description: 'A browser tab whose person loaded the Reins driver into it. It declares no actions: use the UI tree.',
    ...options.app,
  };
  const driver = createDriver({
    app,
    hub,
    policy: pagePolicy({ ...(options.levels !== undefined && { levels: options.levels }), ...(options.scopes !== undefined && { scopes: options.scopes }) }),
    ...(typeof options.key === 'string' && options.key !== '' && { key: options.key }),
    ...(typeof options.pass === 'string' && options.pass !== '' && { pass: options.pass }),
  });
  const withPass = typeof options.pass === 'string' && options.pass !== '';

  // A connection the page's own policy forbids is said as that, not as a hub that is missing.
  let blocked = false;
  const onViolation = (e: SecurityPolicyViolationEvent): void => {
    const directive = String(e.effectiveDirective ?? e.violatedDirective ?? '');
    if (!directive.startsWith('connect-src') || !String(e.blockedURI ?? '').startsWith(hub.slice(0, -1))) return;
    if (blocked) return;
    blocked = true;
    say(`this page's Content Security Policy does not let it connect to ${hub} (connect-src). Pasted code cannot change that: hand the tab over with the Reins extension, which carries the frames itself.`, 'error');
  };
  document.addEventListener('securitypolicyviolation', onViolation);

  let toldOffline = false;
  let toldReady = false;
  const off = driver.on('status', (s: string) => {
    if (s === 'ready' && !toldReady) {
      toldReady = true;
      toldOffline = false;
      say(`this tab is now listed at the hub ${hub} as a page of ${origin}${driver.hubVerified ? '' : ' (the hub proved no key: prompts here say "Unverified hub")'}. An agent that asks to connect is put to you here first. ReinsTab.stop(), or a reload, ends it.`);
    } else if (s === 'offline' && !toldOffline && !blocked) {
      toldOffline = true;
      toldReady = false;
      say(
        withPass
          ? `no connection to the hub at ${hub}; trying again. Either no hub is running there, or it did not take the pass in this code: a pass has to be used within ten minutes of being printed and works on one site, and the hub has to be started with --allow-paste. Print the code again (reins-tab paste) and paste that. ` +
              'The browser may also be asking, in its address bar, whether this site may reach programs on this device.'
          : `no connection to the hub at ${hub}; trying again. Either no hub is running there, or it does not admit this page: start it with --allow-paste and print the code again, or with --allow-origin ${origin}. ` +
              'The browser may also be asking, in its address bar, whether this site may reach programs on this device.',
        'warn',
      );
    }
  });

  const handle: Running = {
    driver,
    get status() {
      return driver.status;
    },
    stop() {
      if (slot()[SLOT] !== handle) return;
      slot()[SLOT] = undefined;
      off();
      document.removeEventListener('securitypolicyviolation', onViolation);
      driver.disconnect();
      say('stopped. This tab is no longer a surface.');
    },
  };
  slot()[SLOT] = handle;
  driver.connect().catch((e: unknown) => {
    // Rejects only where the driver will not connect at all: inside a frame.
    const reason = e instanceof Error ? e.message : 'the driver could not start';
    say(`not started: ${reason}.`, 'error');
    if (slot()[SLOT] === handle) {
      slot()[SLOT] = undefined;
      off();
      document.removeEventListener('securitypolicyviolation', onViolation);
    }
  });
  return handle;
}

/** End the driver this file started in the document, if one runs. */
export function stop(): void {
  slot()[SLOT]?.stop();
}

// Loaded by a tag that asks for it, the script starts by itself:
//   <script src=".../reins-tab.js" data-reins></script>            (data-hub names another port)
const tag = typeof document !== 'undefined' ? document.currentScript : null;
if (tag !== null && typeof (tag as Element).hasAttribute === 'function' && tag.hasAttribute('data-reins')) {
  const hub = tag.getAttribute('data-hub');
  try {
    start(hub !== null && hub !== '' ? { hub } : {});
  } catch {
    // said on the console already
  }
}
