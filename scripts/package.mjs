// Assembles the root dist/ that the @offensiveadhd/reins package ships.
//
//   dist/{core,hub,driver,agent,mcp,kit,electron}/  the .js and .d.ts tsc emitted, workspace imports made relative
//   dist/bundle/                           self-contained browser bundles, with source maps
//   dist/hermes-desktop/reins/plugin.js    the Hermes Desktop plugin, ready to copy into Hermes
//   dist/extension/                        the browser extension, ready to load unpacked
//
// Run after `tsc -b` and scripts/bundle.mjs. Fails if any `@reins/` specifier survives.
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { transform } from 'esbuild';
import { buildExtension, bundle, bundleHermesPlugin, bundlePreload, bundleTabMin, root } from './browser-build.mjs';

const PUBLIC = '@offensiveadhd/reins';
const PACKAGES = ['core', 'hub', 'driver', 'agent', 'mcp', 'kit', 'electron', 'tab'];
/** Workspace specifier -> file (inside dist/) that it resolves to. */
const TARGETS = {
  '@reins/core': 'core/index.js',
  '@reins/hub': 'hub/index.js',
  '@reins/hub/broker': 'hub/broker.js',
  '@reins/driver': 'driver/index.js',
  '@reins/agent': 'agent/index.js',
  '@reins/mcp': 'mcp/index.js',
  '@reins/kit': 'kit/index.js',
  '@reins/electron': 'electron/index.js',
  '@reins/electron/renderer': 'electron/renderer.js',
  '@reins/electron/bridge': 'electron/bridge.js',
  '@reins/electron/adopt': 'electron/adopt.js',
  '@reins/electron/page': 'electron/page.js',
  '@reins/tab': 'tab/index.js',
};
/** Public subpath that names each workspace package, for prose and messages that mention one. */
const PUBLIC_SUBPATH = {
  '@reins/hub/broker': 'broker',
  '@reins/core': 'core',
  '@reins/hub': 'hub',
  '@reins/driver': 'driver',
  '@reins/agent': 'agent',
  '@reins/mcp': 'mcp',
  '@reins/kit': '',
  '@reins/electron': 'electron',
  '@reins/electron/renderer': 'electron/renderer',
  '@reins/electron/bridge': 'electron/bridge',
  '@reins/electron/adopt': 'electron/adopt',
  '@reins/electron/page': 'electron/page',
  '@reins/tab': 'tab',
};

const dist = path.join(root, 'dist');
const posix = (p) => p.split(path.sep).join('/');
const WS_PATTERN = '@reins/(?:hub/broker|electron/renderer|electron/bridge|electron/adopt|electron/page|core|hub|driver|agent|mcp|kit|electron|tab)(?![\\w/-])';

/** A quoted `@reins/...` specifier (import, export ... from, import type, import()) becomes a relative path. */
function relink(text, fileRel) {
  const re = new RegExp(`(['"])(${WS_PATTERN})\\1`, 'g');
  return text.replace(re, (_m, q, spec) => {
    const target = TARGETS[spec];
    let rel = path.posix.relative(path.posix.dirname(fileRel), target);
    if (!rel.startsWith('.')) rel = `./${rel}`;
    return `${q}${rel}${q}`;
  });
}

/** Any other mention (comments, messages) names the public subpath instead of the workspace package. */
function rename(text) {
  return text.replace(new RegExp(WS_PATTERN, 'g'), (spec) => {
    const sub = PUBLIC_SUBPATH[spec];
    return sub ? `${PUBLIC}/${sub}` : PUBLIC;
  });
}

const stripMapComment = (text) => text.replace(/^\/\/# sourceMappingURL=.*(?:\r?\n|$)/gm, '');

async function* walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else yield full;
  }
}

async function copyPackage(name) {
  const from = path.join(root, 'packages', name, 'dist');
  let count = 0;
  for await (const file of walk(from)) {
    const rel = posix(path.relative(from, file));
    if (!/\.(?:js|d\.ts)$/.test(rel)) continue; // no maps, no .tsbuildinfo
    if (/(^|\/)reins-[^/]*\.js$/.test(rel)) continue; // single-file bundles belong to dist/bundle
    if (name === 'tab' && rel.startsWith('extension/')) continue; // the built extension belongs to dist/extension
    const out = `${name}/${rel}`;
    let text = await readFile(file, 'utf8');
    text = rename(relink(stripMapComment(text), out));
    const dest = path.join(dist, out);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, text);
    count += 1;
  }
  if (count === 0) throw new Error(`packages/${name}/dist is empty: run tsc -b first`);
}

/** Source maps carry the original sources: keep them, with the same renaming applied to their text. */
async function renameMap(file) {
  const map = JSON.parse(await readFile(file, 'utf8'));
  if (Array.isArray(map.sourcesContent)) map.sourcesContent = map.sourcesContent.map((s) => (typeof s === 'string' ? rename(s) : s));
  await writeFile(file, JSON.stringify(map));
}

const HERMES_PLUGIN = path.join(dist, 'hermes-desktop', 'reins', 'plugin.js');
const EXTENSION = path.join(dist, 'extension');

async function buildBundles() {
  const out = (n) => path.join(dist, 'bundle', n);
  await Promise.all([
    bundle('kit', out('reins.js')),
    bundle('driver', out('reins-driver.js')),
    bundle('driver', out('reins-driver.iife.js'), 'iife', 'Reins'),
    bundle('webmcp', out('reins-webmcp.js')),
    bundle('agent', out('reins-agent.js')),
    bundle('broker', out('reins-broker.js')),
    bundle('electronRenderer', out('reins-electron.js')),
    bundle('electronPage', out('reins-adopt.iife.js'), 'iife', 'ReinsAdopt'),
    bundle('tabPage', out('reins-tab.iife.js'), 'iife', 'ReinsTab'),
    bundleTabMin(out('reins-tab.min.js')),
    buildExtension(EXTENSION),
    bundlePreload(path.join(dist, 'electron', 'preload.cjs')),
    bundleHermesPlugin(HERMES_PLUGIN),
  ]);
  // The folder is named after the plugin's id, as Hermes wants it: copy `reins` as it is.
  await writeFile(HERMES_PLUGIN, rename(await readFile(HERMES_PLUGIN, 'utf8')));
  // The preload script is a bundle as well, kept next to the code that names its path.
  const preload = path.join(dist, 'electron', 'preload.cjs');
  await writeFile(preload, rename(await readFile(preload, 'utf8')));
  for await (const file of walk(path.join(dist, 'bundle'))) {
    if (file.endsWith('.js')) await writeFile(file, rename(await readFile(file, 'utf8')));
    else if (file.endsWith('.map')) await renameMap(file);
  }
  // The extension's scripts are bundles too.
  for await (const file of walk(EXTENSION)) {
    if (file.endsWith('.js')) await writeFile(file, rename(await readFile(file, 'utf8')));
  }
}

/**
 * The code of every script a browser loads is plain ASCII. A browser reads a script in the
 * encoding of the page that names it unless the server says otherwise, and pasted code
 * passes a clipboard: a character outside ASCII can arrive as another one. In a string that
 * shows as a wrong letter; in a regular expression it changes what the code matches, and
 * nothing fails. esbuild escapes such characters in strings and identifiers but leaves a
 * regular expression as written, so the sources write those as escapes. Comments are not
 * code: each file is minified in memory first, and what is left is looked at.
 */
async function asciiCode() {
  const bad = [];
  for (const dir of [path.join(dist, 'bundle'), EXTENSION, path.dirname(HERMES_PLUGIN)]) {
    for await (const file of walk(dir)) {
      if (!file.endsWith('.js')) continue;
      const { code } = await transform(await readFile(file, 'utf8'), { minify: true, legalComments: 'none', loader: 'js' });
      const m = /[^\x00-\x7f]/.exec(code);
      if (m) bad.push(`${posix(path.relative(dist, file))}: U+${m[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')} near ${JSON.stringify(code.slice(Math.max(0, m.index - 40), m.index).replace(/[^\x20-\x7e]/g, '?'))}`);
    }
  }
  if (bad.length > 0) throw new Error(`a character outside ASCII in the code of a browser script (write it as a \\u escape in the source):\n  ${bad.join('\n  ')}`);
}

/** Nothing under dist/ may still name a workspace package. */
async function verify() {
  const bad = [];
  let files = 0;
  for await (const file of walk(dist)) {
    files += 1;
    if ((await readFile(file, 'utf8')).includes('@reins/')) bad.push(posix(path.relative(dist, file)));
  }
  if (bad.length > 0) throw new Error(`@reins/ is still mentioned in: ${bad.join(', ')}`);
  return files;
}

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
for (const name of PACKAGES) await copyPackage(name);
await buildBundles();
await asciiCode();
const files = await verify();
for (const name of ['reins.js', 'reins-driver.js', 'reins-driver.iife.js', 'reins-webmcp.js', 'reins-agent.js', 'reins-broker.js', 'reins-electron.js', 'reins-adopt.iife.js', 'reins-tab.iife.js', 'reins-tab.min.js']) {
  await stat(path.join(dist, 'bundle', name));
}
for (const name of ['manifest.json', 'background.js', 'content.js', 'popup.js', 'popup.html', 'popup.css', 'icons/128.png']) {
  await stat(path.join(EXTENSION, name));
}
await stat(path.join(dist, 'electron', 'preload.cjs'));
await stat(HERMES_PLUGIN);
console.log(`package: dist/ assembled (${files} files)`);
