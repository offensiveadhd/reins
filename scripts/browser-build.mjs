// Shared esbuild settings for the single-file browser bundles (used by bundle.mjs and package.mjs).
import { build } from 'esbuild';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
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
    '@reins/electron/page': src('electron', 'page.ts'),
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
  // Any tab: the driver for a page that was not built for Reins, started from the page's own script.
  tabPage: src('tab', 'inpage.ts'),
  // WebMCP: a page's document.modelContext tools as actions, and the context for a browser without one.
  webmcp: src('driver', 'webmcp.ts'),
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

/** Bundle one entry into a single file (with a source map next to it). `extra` overrides the shared settings. */
export function bundle(entry, outfile, format = 'esm', globalName = undefined, extra = {}) {
  return build({ ...common, entryPoints: [entries[entry]], format, globalName, outfile: slashes(outfile), ...extra });
}

/** The page code for any tab, minified and without a map: the file to paste, or to serve to a loader. */
export function bundleTabMin(outfile) {
  return bundle('tabPage', outfile, 'iife', 'ReinsTab', { minify: true, sourcemap: false, legalComments: 'none' });
}

/**
 * The browser extension, as a folder a Chromium browser loads unpacked: the static files of
 * packages/tab/extension, and its three scripts bundled. `manifest` may change the manifest
 * before it is written, which the browser check uses to let a test extension into its page.
 */
export async function buildExtension(outdir, { manifest = (m) => m } = {}) {
  const out = slashes(outdir).replace(/\/$/, '');
  const from = `${root}packages/tab/extension`;
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  await cp(from, out, { recursive: true });
  const pkg = JSON.parse(await readFile(`${root}package.json`, 'utf8'));
  const m = JSON.parse(await readFile(`${from}/manifest.json`, 'utf8'));
  // One version for the package and the extension it ships.
  m.version = pkg.version;
  await writeFile(`${out}/manifest.json`, `${JSON.stringify(manifest(m), null, 2)}\n`);
  const one = (file, format) =>
    build({ ...common, entryPoints: [src('tab', `ext/${file}.ts`)], format, sourcemap: false, logLevel: 'warning', outfile: `${out}/${file}.js` });
  // The worker and the window's script are modules; a content script is a classic script.
  await Promise.all([one('background', 'esm'), one('popup', 'esm'), one('content', 'iife')]);
  return out;
}
