// Shared esbuild settings for the single-file browser bundles (used by bundle.mjs and package.mjs).
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const slashes = (p) => p.replace(/\\/g, '/');

export const root = slashes(fileURLToPath(new URL('..', import.meta.url)));
export const src = (pkg, file = 'index.ts') => `${root}packages/${pkg}/src/${file}`;

// Node-only token-file lookup is replaced by its browser stub. There is no `external: ['node:*']`:
// a `node:` import reaching browser code must fail the build, not ship.
const stubKeys = {
  name: 'reins-browser-keys',
  setup(b) {
    b.onResolve({ filter: /(^|\/)keys\.js$/ }, (args) => {
      if (slashes(args.resolveDir).endsWith('/packages/agent/src')) return { path: src('agent', 'keys.browser.ts') };
      return undefined;
    });
  },
};

export const common = {
  bundle: true,
  platform: 'browser',
  target: 'es2022',
  sourcemap: true,
  logLevel: 'info',
  plugins: [stubKeys],
  alias: {
    '@reins/hub/broker': src('hub', 'broker.ts'),
    '@reins/core': src('core'),
    '@reins/agent': src('agent'),
    '@reins/driver': src('driver'),
  },
};

/** The entry points, by name. */
export const entries = {
  driver: src('driver'),
  agent: src('agent'),
  broker: src('hub', 'broker.ts'),
  kit: src('kit'),
};

/** Bundle one entry into a single file (with a source map next to it). */
export function bundle(entry, outfile, format = 'esm', globalName = undefined) {
  return build({ ...common, entryPoints: [entries[entry]], format, globalName, outfile: slashes(outfile) });
}
