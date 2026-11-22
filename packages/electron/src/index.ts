/**
 * @reins/electron: Reins in an Electron app. See docs/ELECTRON.md and SPEC.md section 15.
 *
 * This entry is for the app's main process: host a broker there and give each window a
 * link to it over a `MessageChannelMain`. The page's half is `@reins/electron/renderer`,
 * the preload's is `@reins/electron/bridge` (or the ready-made script at `preloadPath`),
 * and adopting an app that was not built for Reins is `@reins/electron/adopt`.
 *
 * Nothing in the package imports `electron`: the app hands over what is needed from it.
 */
import { fileURLToPath } from 'node:url';

export { mainPortLink, reinsMain } from './main.js';
export type {
  AllowOptions,
  AppLike,
  AttentionOptions,
  IpcMainEventLike,
  IpcMainLike,
  MessageChannelMainLike,
  MessagePortMainLike,
  ReinsMain,
  ReinsMainOptions,
  WebContentsLike,
  WebFrameMainLike,
  WindowLike,
} from './main.js';
export { BRIDGE_NAME, CHANNEL } from './bridge.js';

/**
 * The ready-made preload script, for `webPreferences.preload`. One CommonJS file with no
 * imports but `electron`, as a preload under `sandbox: true` has to be. An app that has a
 * preload of its own calls `exposeReins` from `@reins/electron/bridge` in it instead, or
 * adds this file with `session.registerPreloadScript`.
 */
export const preloadPath: string = fileURLToPath(new URL('./preload.cjs', import.meta.url));
