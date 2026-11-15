// Bundles the browser-facing packages into single files a page can load directly.
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url)).replace(/\\/g, '/');
const src = (pkg, file = 'index.ts') => `${root}packages/${pkg}/src/${file}`;

const common = {
  bundle: true,
  platform: 'browser',
  target: 'es2022',
  sourcemap: true,
  logLevel: 'info',
  // Node-only code paths (token file lookup) are behind runtime checks and never run in a page.
  external: ['node:*'],
  alias: {
    '@reins/hub/broker': src('hub', 'broker.ts'),
    '@reins/core': src('core'),
    '@reins/agent': src('agent'),
  },
};

await Promise.all([
  build({ ...common, entryPoints: [src('driver')], format: 'esm', outfile: `${root}packages/driver/dist/reins-driver.js` }),
  build({ ...common, entryPoints: [src('driver')], format: 'iife', globalName: 'Reins', outfile: `${root}packages/driver/dist/reins-driver.iife.js` }),
  build({ ...common, entryPoints: [src('agent')], format: 'esm', outfile: `${root}packages/agent/dist/reins-agent.browser.js` }),
  build({ ...common, entryPoints: [src('hub', 'broker.ts')], format: 'esm', outfile: `${root}packages/hub/dist/reins-broker.browser.js` }),
]);
