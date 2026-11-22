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
  // Electron: the page's half of a window's link, and the driver for an adopted app's pages.
  electronRenderer: src('electron', 'renderer.ts'),
  electronPage: src('electron', 'page.ts'),
};

/**
 * The Electron preload script: one CommonJS file that requires nothing but `electron`,
 * which is all a preload may load under `sandbox: true`.
 */
export function bundlePreload(outfile) {
  return build({
    ...common,
    stdin: { contents: `import { exposeReins } from './bridge.ts';
exposeReins(require('electron'));
`, resolveDir: `${root}packages/electron/src`, sourcefile: 'preload.ts', loader: 'ts' },
    format: 'cjs',
    external: ['electron'],
    sourcemap: false,
    outfile: slashes(outfile),
  });
}

/** What the Hermes Desktop plugin loader lets a plugin import. Everything else has to be inside the file. */
const HERMES_IMPORTS = ['@hermes/plugin-sdk', 'react', 'react/jsx-runtime'];

/**
 * The Hermes Desktop plugin (integrations/hermes-desktop): its source with the driver
 * bundled in, as one ES module. Throws when the result imports anything Hermes refuses.
 * Returns the specifiers it does import.
 */
export async function bundleHermesPlugin(outfile) {
  const out = slashes(outfile);
  await build({
    ...common,
    entryPoints: [`${root}integrations/hermes-desktop/src/plugin.js`],
    format: 'esm',
    external: HERMES_IMPORTS,
    sourcemap: false,
    outfile: out,
  });
  // Every import record of the built file, static or dynamic.
  const scan = await build({ entryPoints: [out], bundle: false, write: false, metafile: true, format: 'esm', logLevel: 'silent' });
  const imports = Object.values(scan.metafile.outputs).flatMap((o) => o.imports.map((i) => i.path));
  const stray = imports.filter((i) => !HERMES_IMPORTS.includes(i));
  if (stray.length > 0 || !imports.includes('@hermes/plugin-sdk')) {
    throw new Error(`the Hermes Desktop plugin imports ${JSON.stringify(imports)}; Hermes takes only ${HERMES_IMPORTS.join(', ')}`);
  }
  return imports;
}

/** Bundle one entry into a single file (with a source map next to it). */
export function bundle(entry, outfile, format = 'esm', globalName = undefined) {
  return build({ ...common, entryPoints: [entries[entry]], format, globalName, outfile: slashes(outfile) });
}
