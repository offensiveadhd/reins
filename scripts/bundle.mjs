// Bundles the browser-facing packages into single files a page can load directly.
// These land in packages/*/dist (the demo server serves them). scripts/package.mjs builds the
// distributable set into the root dist/bundle.
import { buildExtension, bundle, bundlePreload, bundleTabMin, root } from './browser-build.mjs';

await Promise.all([
  bundle('driver', `${root}packages/driver/dist/reins-driver.js`),
  bundle('driver', `${root}packages/driver/dist/reins-driver.iife.js`, 'iife', 'Reins'),
  bundle('webmcp', `${root}packages/driver/dist/reins-webmcp.js`),
  bundle('agent', `${root}packages/agent/dist/reins-agent.browser.js`),
  bundle('broker', `${root}packages/hub/dist/reins-broker.browser.js`),
  bundle('electronRenderer', `${root}packages/electron/dist/reins-electron.js`),
  bundle('electronPage', `${root}packages/electron/dist/reins-adopt.iife.js`, 'iife', 'ReinsAdopt'),
  bundlePreload(`${root}packages/electron/dist/preload.cjs`),
  bundle('tabPage', `${root}packages/tab/dist/reins-tab.iife.js`, 'iife', 'ReinsTab'),
  bundleTabMin(`${root}packages/tab/dist/reins-tab.min.js`),
  buildExtension(`${root}packages/tab/dist/extension`),
]);
