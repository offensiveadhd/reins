// Consumer test: pack the root package, install the tarball into an empty project and use it
// the way another project would. Run after `npm run build`. Works on Linux and Windows.
import { spawn, spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PKG = '@offensiveadhd/reins';
const isWin = process.platform === 'win32';
const require = createRequire(import.meta.url);

let failures = 0;
const pass = (name, detail = '') => console.log(`PASS  ${name}${detail ? `  (${detail})` : ''}`);
const fail = (name, detail = '') => {
  failures += 1;
  console.log(`FAIL  ${name}${detail ? `\n      ${String(detail).replace(/\n/g, '\n      ')}` : ''}`);
};
async function check(name, fn) {
  try {
    const detail = await fn();
    pass(name, detail ?? '');
  } catch (err) {
    fail(name, err?.message ?? err);
  }
}

const quote = (a) => (/[\s"&|<>^()%!]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);

/** Run a command without shell trouble. `npm` goes through npm-cli.js when known, else through a shell on Windows. */
function run(command, args, options = {}) {
  const base = { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true, ...options };
  if (command === 'npm') {
    const cli = process.env.npm_execpath;
    if (cli && /\.c?js$/.test(cli)) return spawnSync(process.execPath, [cli, ...args], base);
    return isWin ? spawnSync(`npm.cmd ${args.map(quote).join(' ')}`, { ...base, shell: true }) : spawnSync('npm', args, base);
  }
  return spawnSync(command, args, base);
}
const out = (r) => `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();

/** Run npx through its own wrapper, npx-cli.js: that wrapper decides where npx's options end and the command's begin. */
function npx(args, options = {}) {
  const base = { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true, timeout: 60_000, ...options };
  const cli = process.env.npm_execpath;
  const wrapper = cli && /npm-cli\.c?js$/.test(cli) ? path.join(path.dirname(cli), 'npx-cli.js') : undefined;
  if (wrapper && existsSync(wrapper)) return spawnSync(process.execPath, [wrapper, ...args], base);
  return isWin ? spawnSync(`npx.cmd ${args.map(quote).join(' ')}`, { ...base, shell: true }) : spawnSync('npx', args, base);
}

/** A loopback port nothing listens on right now. */
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function removeDir(dir) {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
}

const tmp = await mkdtemp(path.join(os.tmpdir(), 'reins-smoke-'));
try {
  // ---- pack and install ----
  let tarball;
  const packDir = path.join(tmp, 'pack');
  await mkdir(packDir);
  await check('npm pack', async () => {
    const r = run('npm', ['pack', '--pack-destination', packDir, '--ignore-scripts', '--json', '--silent'], { cwd: root });
    if (r.status !== 0) throw new Error(out(r));
    const info = JSON.parse(r.stdout.slice(r.stdout.indexOf('[')))[0];
    tarball = path.join(packDir, path.basename(info.filename));
    const files = info.files.map((f) => f.path);
    const need = ['package.json', 'LICENSE', 'NOTICE', 'README.md', 'docs/SPEC.md', 'docs/SECURITY.md', 'docs/ELECTRON.md', 'docs/TAB.md', 'docs/CHAT.md', 'integrations/claude-code/agents/reins-chat.md', 'integrations/chat-serve/preface.md', 'integrations/hermes-desktop/README.md', 'integrations/hermes-desktop/hub.json', 'dist/hermes-desktop/reins/plugin.js', 'dist/electron/watcher-cli.js', 'dist/kit/index.js', 'dist/kit/index.d.ts', 'dist/agent/keys.browser.js', 'dist/bundle/reins.js', 'dist/electron/index.js', 'dist/electron/preload.cjs', 'dist/electron/cli.js', 'dist/bundle/reins-adopt.iife.js', 'dist/tab/cli.js', 'dist/tab/index.d.ts', 'dist/bundle/reins-tab.min.js', 'dist/extension/manifest.json', 'dist/extension/background.js', 'dist/extension/content.js', 'dist/extension/popup.html', 'dist/extension/icons/128.png'];
    const missing = need.filter((f) => !files.includes(f));
    if (missing.length) throw new Error(`tarball lacks ${missing.join(', ')}`);
    const stray = files.filter((f) => /(^|\/)(src|test)\/|\.tsbuildinfo$|^packages\//.test(f));
    if (stray.length) throw new Error(`tarball has stray files: ${stray.slice(0, 5).join(', ')}`);
    return `${files.length} files, ${(info.size / 1024).toFixed(0)} kB`;
  });
  if (!tarball) throw new Error('no tarball: cannot go on');

  const app = path.join(tmp, 'consumer');
  await mkdir(app);
  await writeFile(path.join(app, 'package.json'), JSON.stringify({ name: 'reins-consumer', private: true, type: 'module' }, null, 2) + '\n');
  await check('npm install <tarball> into an empty project', async () => {
    const r = run('npm', ['install', tarball, '--no-audit', '--no-fund', '--loglevel=error'], { cwd: app });
    if (r.status !== 0) throw new Error(out(r));
  });
  const installed = path.join(app, 'node_modules', ...PKG.split('/'));
  if (!existsSync(installed)) throw new Error('the package did not install');
  const pkgJson = JSON.parse(await readFile(path.join(installed, 'package.json'), 'utf8'));

  // ---- Node: imports, in-memory end to end, real hub ----
  await copyFile(path.join(root, 'scripts', 'smoke', 'consumer.mjs'), path.join(app, 'consumer.mjs'));
  const node = run(process.execPath, ['consumer.mjs'], { cwd: app, timeout: 90_000 });
  const line = (node.stdout ?? '').split('\n').find((l) => l.startsWith('RESULTS '));
  if (!line) fail('node consumer script', out(node));
  else for (const r of JSON.parse(line.slice('RESULTS '.length))) (r.ok ? pass(r.name, r.detail) : fail(r.name, r.detail));

  // ---- bins ----
  for (const [name, rel] of Object.entries(pkgJson.bin)) {
    await check(`bin ${name} --help exits 0`, async () => {
      const shim = path.join(app, 'node_modules', '.bin', isWin ? `${name}.cmd` : name);
      if (!existsSync(shim)) throw new Error(`no shim at ${shim}`);
      const r = isWin ? spawnSync(`${quote(shim)} --help`, { encoding: 'utf8', shell: true, cwd: app, timeout: 30_000 }) : spawnSync(shim, ['--help'], { encoding: 'utf8', cwd: app, timeout: 30_000 });
      if (r.status !== 0) throw new Error(`exit ${r.status}: ${out(r).slice(0, 300)}`);
      if (!/usage/i.test(out(r))) throw new Error(`no usage text: ${out(r).slice(0, 200)}`);
      // and the file the shim points at is the one the package declares
      if (!existsSync(path.join(installed, rel))) throw new Error(`bin target ${rel} is missing`);
    });
  }

  // ---- the commands the README hands out ----
  // `--no`: npx runs the installed package or nothing, never one of the same name from the registry.
  await check('npx --no -- reins-hub --help, in the project', async () => {
    const r = npx(['--no', '--', 'reins-hub', '--help'], { cwd: app });
    if (r.status !== 0) throw new Error(`exit ${r.status}: ${out(r).slice(0, 300)}`);
    if (!out(r).includes('usage: reins-hub')) throw new Error(`not the hub's usage text: ${out(r).slice(0, 200)}`);
  });
  await check('npx --no -- reins --help, in the project', async () => {
    const r = npx(['--no', '--', 'reins', '--help'], { cwd: app });
    if (r.status !== 0) throw new Error(`exit ${r.status}: ${out(r).slice(0, 300)}`);
    if (!out(r).includes('usage: reins <command>')) throw new Error(`not the CLI's usage text: ${out(r).slice(0, 200)}`);
  });
  // The MCP registration: a harness starts the adapter in some other folder, so the project is named with --prefix.
  await check('npx --no --prefix <project> reins-mcp --help, from another folder', async () => {
    const elsewhere = path.join(tmp, 'elsewhere');
    await mkdir(elsewhere);
    const r = npx(['--no', '--prefix', app, 'reins-mcp', '--help'], { cwd: elsewhere });
    if (r.status !== 0) throw new Error(`exit ${r.status}: ${out(r).slice(0, 300)}`);
    if (!out(r).includes('usage: reins-mcp')) throw new Error(`not the adapter's usage text: ${out(r).slice(0, 200)}`);
  });

  // Any tab: what the README hands out for a page that was not built for Reins. The Reins
  // folder is an empty one here: a hub that happens to run on this machine and takes passes
  // would otherwise put a pass into what `paste` prints.
  const noHub = { ...process.env, REINS_HOME: path.join(tmp, 'reins-home-none') };
  await check('npx --no -- reins-tab extension prints the folder of the installed extension, and nothing else on standard output', async () => {
    const r = npx(['--no', '--', 'reins-tab', 'extension'], { cwd: app, env: noHub });
    if (r.status !== 0) throw new Error(`exit ${r.status}: ${out(r).slice(0, 300)}`);
    const dir = String(r.stdout).trim();
    if (!existsSync(path.join(dir, 'manifest.json')) || !existsSync(path.join(dir, 'background.js'))) throw new Error(`not an extension folder: ${dir.slice(0, 200)}`);
    if (path.resolve(dir) !== path.resolve(installed, 'dist', 'extension')) throw new Error(`not the installed one: ${dir.slice(0, 200)}`);
    if (!String(r.stderr).includes('Load unpacked')) throw new Error('standard error does not say how to load it');
  });
  await check('npx --no -- reins-tab paste prints the installed page code and the call that starts it', async () => {
    const r = npx(['--no', '--', 'reins-tab', 'paste'], { cwd: app, env: noHub });
    if (r.status !== 0) throw new Error(`exit ${r.status}: ${String(r.stderr).slice(0, 300)}`);
    const min = await readFile(path.join(installed, 'dist', 'bundle', 'reins-tab.min.js'), 'utf8');
    if (String(r.stdout) !== `${min.replace(/\s+$/, '')}\n;ReinsTab.start();\n`) throw new Error('standard output is not the bundle and the call');
    if (!String(r.stderr).includes('--allow-origin')) throw new Error('standard error does not name --allow-origin');
    if (!String(r.stderr).includes('It carries no pass: no hub has announced itself')) throw new Error('standard error does not say why the code carries no pass');
  });
  await check('npx --no -- reins-tab loader pins the loader to the installed build', async () => {
    const r = npx(['--no', '--', 'reins-tab', 'loader', '--src', 'https://cdn.example/reins-tab.js'], { cwd: app, env: noHub });
    if (r.status !== 0) throw new Error(`exit ${r.status}: ${String(r.stderr).slice(0, 300)}`);
    const { createHash } = await import('node:crypto');
    const sri = `sha384-${createHash('sha384').update(await readFile(path.join(installed, 'dist', 'bundle', 'reins-tab.min.js'))).digest('base64')}`;
    if (!String(r.stdout).includes(`s.integrity=${JSON.stringify(sri)}`)) throw new Error(`the loader does not carry ${sri}`);
    if (!String(r.stdout).includes('s.src="https://cdn.example/reins-tab.js"')) throw new Error('the loader does not name the address');
  });

  // ---- an agent with a shell and nothing registered ----
  // The installed package starts a hub in the background, the hub leaves the launcher in the
  // Reins folder, and the launcher runs a tool from a folder that knows nothing about Reins.
  const reinsHome = path.join(tmp, 'reins-home');
  const agentDir = path.join(tmp, 'agent-session');
  await mkdir(agentDir);
  const toolsEnv = { ...process.env, REINS_HOME: reinsHome };
  for (const k of ['REINS_TOKEN', 'REINS_TOKEN_FILE']) delete toolsEnv[k];
  const hubPort = String(await freePort());
  const tools = (file, args) => run(process.execPath, [file, '--port', hubPort, ...args], { cwd: agentDir, env: toolsEnv, timeout: 60_000 });
  const toolsCli = path.join(installed, 'dist', 'mcp', 'shell-cli.js');
  const launcher = path.join(reinsHome, 'reins.mjs');
  try {
    await check('reins-tools up starts a hub in the background and the hub leaves the launcher', async () => {
      const r = tools(toolsCli, ['up', '--allow-origin', 'http://localhost:5173']);
      if (r.status !== 0) throw new Error(`exit ${r.status}: ${out(r).slice(0, 400)}`);
      if (!out(r).includes(`hub running at ws://127.0.0.1:${hubPort}/`)) throw new Error(out(r).slice(0, 300));
      if (!existsSync(launcher)) throw new Error('no launcher in the Reins folder');
      if (!existsSync(path.join(reinsHome, `hub-${hubPort}.json`))) throw new Error('the hub did not announce itself');
    });
    await check('the launcher runs a tool from another folder: no path, no token file, no registration', async () => {
      const r = tools(launcher, ['reins_surfaces']);
      if (r.status !== 0) throw new Error(`exit ${r.status}: ${out(r).slice(0, 400)}`);
      if (out(r) !== 'no surfaces') throw new Error(`expected "no surfaces", got: ${out(r).slice(0, 200)}`);
    });
    await check('the next call reuses the session the first one started', async () => {
      const r = tools(launcher, ['reins_attach', '{"reason":"smoke"}']);
      if (r.status !== 1 || !out(r).includes('error E_NO_SURFACE')) throw new Error(`exit ${r.status}: ${out(r).slice(0, 300)}`);
      const s = tools(launcher, ['status']);
      if (!out(s).includes('session "default": running')) throw new Error(out(s).slice(0, 300));
    });
    await check('up again restarts its own hub to admit one more origin', async () => {
      const r = tools(launcher, ['up', '--allow-origin', 'https://app.example']);
      if (r.status !== 0) throw new Error(`exit ${r.status}: ${out(r).slice(0, 400)}`);
      if (!out(r).includes('admits: http://localhost:5173, https://app.example')) throw new Error(out(r).slice(0, 300));
    });
    await check('up --allow-extension restarts it to take tabs from the browser extension, and keeps the origins', async () => {
      const id = 'abcdefghijklmnopabcdefghijklmnop';
      const r = tools(launcher, ['up', '--allow-extension', id]);
      if (r.status !== 0) throw new Error(`exit ${r.status}: ${out(r).slice(0, 400)}`);
      if (!out(r).includes(`takes tabs from: chrome-extension://${id}`) || !out(r).includes('admits: http://localhost:5173, https://app.example')) throw new Error(out(r).slice(0, 300));
    });
    await check('up --allow-paste makes the hub take passes, reins-tab paste then puts one into the code, and that hub lets a page of another site in on it', async () => {
      const u = tools(launcher, ['up', '--allow-paste']);
      if (u.status !== 0 || !out(u).includes('takes pages with a pass')) throw new Error(`exit ${u.status}: ${out(u).slice(0, 300)}`);
      const hubUrl = `ws://127.0.0.1:${hubPort}/`;
      const r = run(process.execPath, [path.join(installed, 'dist', 'tab', 'cli.js'), 'paste', '--hub', hubUrl], { cwd: agentDir, env: toolsEnv, timeout: 60_000 });
      if (r.status !== 0) throw new Error(`exit ${r.status}: ${String(r.stderr).slice(0, 300)}`);
      const m = /;ReinsTab\.start\(\{"hub":"ws:\/\/127\.0\.0\.1:\d+\/","pass":"(p1\.[0-9a-z]+\.[\w-]{22}\.[\w-]{43})"\}\);\n$/.exec(String(r.stdout));
      if (!m) throw new Error(`the printed code does not end with a call that carries a pass: ...${String(r.stdout).slice(-160)}`);
      if (!String(r.stderr).includes('It carries a pass for the hub at')) throw new Error('standard error does not say that the code carries a pass');
      if (String(r.stderr).includes(m[1])) throw new Error('the pass is on standard error');
      // What a page does with it: a socket from a site the hub was never told of, offering the pass.
      const { WebSocket } = await import(pathToUrl(path.join(app, 'node_modules', 'ws', 'wrapper.mjs')));
      const dial = (protocols) =>
        new Promise((resolve) => {
          const ws = new WebSocket(hubUrl, protocols, { origin: 'https://pasted.example', handshakeTimeout: 5000 });
          ws.once('open', () => {
            ws.terminate();
            resolve('open');
          });
          ws.once('unexpected-response', (_q, res) => {
            res.resume();
            ws.terminate();
            resolve(`http ${res.statusCode}`);
          });
          ws.once('error', () => resolve('error'));
        });
      const without = await dial(['reins.v1']);
      const withPass = await dial(['reins.v1', `reins.pass.${m[1]}`]);
      if (without !== 'http 403' || withPass !== 'open') throw new Error(`without a pass: ${without}; with it: ${withPass}`);
    });
  } finally {
    // Nothing may be left running, or holding a file under the temporary folder.
    await check('stop ends the session and down ends the hub', async () => {
      const s = tools(toolsCli, ['stop']);
      const d = tools(toolsCli, ['down']);
      if (s.status !== 0 || d.status !== 0) throw new Error(`stop ${s.status}, down ${d.status}: ${out(s)} ${out(d)}`.slice(0, 400));
      const after = tools(toolsCli, ['status']);
      if (!out(after).includes('no hub is running') || !out(after).includes('session "default": none')) throw new Error(out(after).slice(0, 300));
    });
  }

  // ---- two agents, a credential each ----
  // `reins-hub --agent <kid>=<file>` gives each agent a key of its own, `--kid` picks it, and
  // `--no-surface-sockets` closes the socket to pages. All from the installed package.
  {
    const home2 = path.join(tmp, 'reins-home-two');
    const env2 = { ...process.env, REINS_HOME: home2 };
    for (const k of ['REINS_TOKEN', 'REINS_TOKEN_FILE']) delete env2[k];
    const port2 = String(await freePort());
    const keyFile = (kid) => path.join(tmp, `${kid}.token`);
    const hubArgs = [path.join(installed, 'dist', 'hub', 'cli.js'), '--port', port2, '--profile', 'guarded', '--allow-origin', 'app://notes', '--agent', `claude=${keyFile('claude')}`, '--agent', `hermes=${keyFile('hermes')}`, '--no-surface-sockets'];
    const hub = spawn(process.execPath, hubArgs, { cwd: agentDir, env: env2, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let hubOut = '';
    hub.stdout.setEncoding('utf8').on('data', (d) => (hubOut += d));
    hub.stderr.setEncoding('utf8').on('data', (d) => (hubOut += d));
    const tool = (args) => run(process.execPath, [toolsCli, '--port', port2, ...args], { cwd: agentDir, env: env2, timeout: 60_000 });
    try {
      await check('reins-hub --agent <kid>=<file> makes a key file for each agent, and --no-surface-sockets says so', async () => {
        for (const until = Date.now() + 20_000; Date.now() < until && !hubOut.includes('announced in:') && hub.exitCode === null; ) await new Promise((r) => setTimeout(r, 100));
        for (const want of ['reins-hub listening on', 'agent "claude": key file', 'agent "hermes": key file', 'surfaces: none on the socket', 'no credential "default"']) {
          if (!hubOut.includes(want)) throw new Error(`the hub did not print ${JSON.stringify(want)}: ${hubOut.slice(0, 600)}`);
        }
        if (!existsSync(keyFile('claude')) || !existsSync(keyFile('hermes'))) throw new Error('a key file is missing');
        if ((await readFile(keyFile('claude'), 'utf8')) === (await readFile(keyFile('hermes'), 'utf8'))) throw new Error('both agents got the same key');
      });
      await check('reins-tools --kid <kid> --token-file <file>: each agent connects as its own credential', async () => {
        for (const kid of ['claude', 'hermes']) {
          const r = tool(['reins_surfaces', '--session', kid, '--kid', kid, '--token-file', keyFile(kid), '--name', kid]);
          if (r.status !== 0 || out(r) !== 'no surfaces') throw new Error(`${kid}: exit ${r.status}: ${out(r).slice(0, 300)}`);
        }
      });
      await check('a key under the wrong kid, or under no kid, is refused', async () => {
        const crossed = tool(['reins_surfaces', '--session', 'crossed', '--kid', 'claude', '--token-file', keyFile('hermes')]);
        if (crossed.status !== 1 || !out(crossed).includes('E_AUTH')) throw new Error(`crossed: exit ${crossed.status}: ${out(crossed).slice(0, 300)}`);
        const plain = tool(['reins_surfaces', '--session', 'plain', '--token-file', keyFile('claude')]);
        if (plain.status !== 1 || !out(plain).includes('E_AUTH')) throw new Error(`no kid: exit ${plain.status}: ${out(plain).slice(0, 300)}`);
      });
      await check('with --no-surface-sockets a page that names an admitted origin is refused at the socket', async () => {
        const { WebSocket } = await import('ws');
        const got = await new Promise((resolve) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port2}`, 'reins.v1', { headers: { Origin: 'app://notes' } });
          ws.once('open', () => (ws.close(), resolve('open')));
          ws.once('unexpected-response', (_req, res) => resolve(`http ${res.statusCode}`));
          ws.once('error', (e) => resolve(`error ${e.message}`));
        });
        if (got !== 'http 403') throw new Error(got);
        return got;
      });
    } finally {
      for (const id of ['claude', 'hermes', 'crossed', 'plain']) tool(['stop', '--session', id]);
      hub.kill();
      await Promise.race([new Promise((r) => hub.once('exit', r)), new Promise((r) => setTimeout(r, 5000))]);
    }
  }

  // ---- origins that say little ----
  {
    const port3 = String(await freePort());
    const runHub = async (extra) => {
      const env3 = { ...process.env, REINS_HOME: path.join(tmp, 'reins-home-three') };
      for (const k of ['REINS_TOKEN', 'REINS_TOKEN_FILE']) delete env3[k];
      const hub = spawn(process.execPath, [path.join(installed, 'dist', 'hub', 'cli.js'), '--port', port3, '--profile', 'guarded', '--no-announce', '--token-file', path.join(tmp, 'three.token'), ...extra], { cwd: agentDir, env: env3, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let text = '';
      hub.stdout.setEncoding('utf8').on('data', (d) => (text += d));
      hub.stderr.setEncoding('utf8').on('data', (d) => (text += d));
      for (const until = Date.now() + 20_000; Date.now() < until && !text.includes('token file:') && hub.exitCode === null; ) await new Promise((r) => setTimeout(r, 100));
      await new Promise((r) => setTimeout(r, 300));
      hub.kill();
      await Promise.race([new Promise((r) => hub.once('exit', r)), new Promise((r) => setTimeout(r, 5000))]);
      return text;
    };
    await check('reins-hub warns at start when its socket admits file:// or null without requiring a key, and not otherwise', async () => {
      const open = await runHub(['--allow-origin', 'file://', '--allow-origin', 'null']);
      if (!open.includes('warning: the surface allowlist has "null"') || !open.includes('warning: the surface allowlist has "file://"')) throw new Error(open.slice(0, 600));
      const closed = await runHub(['--allow-origin', 'file://', '--allow-origin', 'null', '--no-surface-sockets']);
      const keyed = await runHub(['--allow-origin', 'file://', '--surface-key', `notes=${path.join(tmp, 'notes.key')}`, '--require-key']);
      const web = await runHub(['--allow-origin', 'http://localhost:5173']);
      for (const [name, text] of [['--no-surface-sockets', closed], ['--require-key', keyed], ['a web origin', web]]) {
        if (!text.includes('reins-hub listening on')) throw new Error(`${name}: the hub did not start: ${text.slice(0, 300)}`);
        if (text.includes('warning: the surface allowlist')) throw new Error(`${name}: warned without reason: ${text.slice(0, 400)}`);
      }
    });
    await check('reins-hub starts with the configuration that ships for the Hermes Desktop plugin, and warns about file://', async () => {
      // The file as the plugin's README names it, in the installed package.
      const text = await runHub(['--config', path.join(installed, 'integrations', 'hermes-desktop', 'hub.json')]);
      if (!text.includes('reins-hub listening on')) throw new Error(`the hub did not start: ${text.slice(0, 400)}`);
      if (!text.includes('warning: the surface allowlist has "file://"')) throw new Error(`no warning about file://: ${text.slice(0, 400)}`);
      return 'started; warned';
    });
  }

  // ---- types ----
  const tsc = require.resolve('typescript/lib/tsc.js');
  const typeRoots = path.join(root, 'node_modules', '@types');
  await copyFile(path.join(root, 'scripts', 'smoke', 'consumer-types.ts'), path.join(app, 'consumer-types.ts'));
  for (const mode of ['bundler', 'nodenext']) {
    await check(`types, moduleResolution ${mode}`, async () => {
      const config = {
        compilerOptions: {
          target: 'ES2022',
          module: mode === 'bundler' ? 'ESNext' : 'NodeNext',
          moduleResolution: mode === 'bundler' ? 'Bundler' : 'NodeNext',
          lib: ['ES2022', 'DOM', 'DOM.Iterable'],
          strict: true,
          noEmit: true,
          skipLibCheck: false,
          isolatedModules: true,
          verbatimModuleSyntax: true,
          typeRoots: [typeRoots],
          types: ['node'],
        },
        files: ['consumer-types.ts'],
      };
      await writeFile(path.join(app, `tsconfig.${mode}.json`), JSON.stringify(config, null, 2));
      const r = run(process.execPath, [tsc, '-p', `tsconfig.${mode}.json`, '--pretty', 'false'], { cwd: app, timeout: 180_000 });
      const errors = out(r).split('\n').filter((l) => /error TS\d+/.test(l));
      // skipLibCheck stays off so Reins's own declarations are checked. Errors inside other
      // packages' declarations (zod, the MCP SDK, @types/node) are not Reins's to fix: count them, do not fail on them.
      const ours = errors.filter((l) => /@offensiveadhd[\\/]reins|consumer-types\.ts/.test(l));
      const theirs = errors.length - ours.length;
      if (ours.length) throw new Error(ours.slice(0, 8).join('\n'));
      if (r.status !== 0 && errors.length === 0) throw new Error(out(r).slice(0, 500));
      return theirs ? `skipLibCheck off; ${theirs} errors in third-party declarations ignored` : 'skipLibCheck off, no errors';
    });
  }

  // ---- bundles ----
  const bundleDir = path.join(installed, 'dist', 'bundle');
  const bundles = (await readdir(bundleDir)).filter((f) => f.endsWith('.js'));
  await check('dist/bundle has the nine bundles and their maps, and the minified page code for a tab', async () => {
    const want = ['reins.js', 'reins-driver.js', 'reins-driver.iife.js', 'reins-webmcp.js', 'reins-agent.js', 'reins-broker.js', 'reins-electron.js', 'reins-adopt.iife.js', 'reins-tab.iife.js'];
    const missing = want.filter((f) => !bundles.includes(f) || !existsSync(path.join(bundleDir, `${f}.map`)));
    // The file to paste, or to serve to a loader: one file, no map next to it.
    if (!bundles.includes('reins-tab.min.js')) missing.push('reins-tab.min.js');
    if (missing.length) throw new Error(`missing ${missing.join(', ')}`);
  });
  await check('bundles are self-contained: no node: and no bare import specifier', async () => {
    for (const file of bundles) {
      const text = await readFile(path.join(bundleDir, file), 'utf8');
      // esbuild lists every import record (static, dynamic, require) of an unbundled parse.
      const result = await build({ stdin: { contents: text, sourcefile: file, loader: 'js' }, bundle: false, write: false, metafile: true, format: 'esm', logLevel: 'silent' });
      const imports = Object.values(result.metafile.outputs).flatMap((o) => o.imports.map((i) => i.path));
      if (imports.length) throw new Error(`${file} imports ${imports.slice(0, 5).join(', ')}`);
      if (/["'`]node:[a-z_/]+["'`]/.test(text)) throw new Error(`${file} mentions a node: specifier`);
      if (text.includes('@reins/')) throw new Error(`${file} still names @reins/`);
    }
    return `${bundles.length} files`;
  });
  await check('reins.js exports createDriver, connect, Broker, linkPair', async () => {
    const mod = await import(pathToUrl(path.join(bundleDir, 'reins.js')));
    for (const n of ['createDriver', 'connect', 'Broker', 'linkPair']) if (typeof mod[n] !== 'function') throw new Error(`${n} is ${typeof mod[n]}`);
  });
  await check('reins-webmcp.js exports adoptWebMcp, adoptTools, installModelContext and toSchemaLite, and is no copy of the driver', async () => {
    const file = path.join(bundleDir, 'reins-webmcp.js');
    const mod = await import(pathToUrl(file));
    for (const n of ['adoptWebMcp', 'adoptTools', 'installModelContext', 'toSchemaLite', 'actionName']) if (typeof mod[n] !== 'function') throw new Error(`${n} is ${typeof mod[n]}`);
    const t = mod.toSchemaLite({ type: 'object', properties: { city: { type: 'string', format: 'city' } }, required: ['city'] });
    if (JSON.stringify(t) !== '{"schema":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]},"notes":["$.city: format is not checked"]}') throw new Error(`toSchemaLite gave ${JSON.stringify(t)}`);
    const size = (await readFile(file)).length;
    if (size > 100 * 1024) throw new Error(`reins-webmcp.js is ${size} bytes: it should carry no driver`);
    return `${Math.round(size / 1024)} KiB`;
  });
  await check('reins-driver.iife.js defines the global Reins', async () => {
    const text = await readFile(path.join(bundleDir, 'reins-driver.iife.js'), 'utf8');
    const g = new Function(`${text}\nreturn Reins;`)();
    if (typeof g?.createDriver !== 'function') throw new Error('Reins.createDriver is missing');
  });
  await check('reins-adopt.iife.js defines the global ReinsAdopt, and reins-electron.js exports electronLink', async () => {
    const text = await readFile(path.join(bundleDir, 'reins-adopt.iife.js'), 'utf8');
    const g = new Function(`${text}\nreturn ReinsAdopt;`)();
    if (typeof g?.start !== 'function') throw new Error('ReinsAdopt.start is missing');
    const mod = await import(pathToUrl(path.join(bundleDir, 'reins-electron.js')));
    if (typeof mod.electronLink !== 'function') throw new Error('electronLink is missing');
  });
  await check('reins-tab.iife.js and reins-tab.min.js define the global ReinsTab, and the minified one is the smaller', async () => {
    const sizes = [];
    for (const file of ['reins-tab.iife.js', 'reins-tab.min.js']) {
      const text = await readFile(path.join(bundleDir, file), 'utf8');
      sizes.push(text.length);
      // No document here: the script must load without one, and start nothing by itself.
      const g = new Function(`${text}\nreturn ReinsTab;`)();
      if (typeof g?.start !== 'function' || typeof g?.stop !== 'function') throw new Error(`${file}: ReinsTab.start or ReinsTab.stop is missing`);
    }
    if (!(sizes[1] < sizes[0])) throw new Error('the minified build is not smaller');
    // The file to paste is plain ASCII: a clipboard in another code page cannot change it.
    const min = await readFile(path.join(bundleDir, 'reins-tab.min.js'), 'utf8');
    const odd = /[^\x00-\x7f]/.exec(min);
    if (odd) throw new Error(`reins-tab.min.js holds U+${odd[0].charCodeAt(0).toString(16).toUpperCase()}: pasted through another code page it would become another character`);
    return `${Math.round(sizes[0] / 1024)} and ${Math.round(sizes[1] / 1024)} KiB`;
  });
  await check('the extension is a Manifest V3 folder with the three scripts it names, none of them importing anything, and the least permissions', async () => {
    const dir = path.join(installed, 'dist', 'extension');
    const m = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8'));
    if (m.manifest_version !== 3) throw new Error('not Manifest V3');
    if (m.version !== pkgJson.version) throw new Error(`the extension is version ${m.version}, the package ${pkgJson.version}`);
    if (JSON.stringify([...m.permissions].sort()) !== JSON.stringify(['activeTab', 'scripting', 'storage'])) throw new Error(`permissions: ${m.permissions}`);
    for (const k of ['host_permissions', 'optional_host_permissions', 'content_scripts', 'externally_connectable', 'web_accessible_resources']) {
      if (k in m) throw new Error(`the manifest has ${k}`);
    }
    for (const file of [m.background.service_worker, 'content.js', 'popup.js']) {
      const text = await readFile(path.join(dir, file), 'utf8');
      const result = await build({ stdin: { contents: text, sourcefile: file, loader: 'js' }, bundle: false, write: false, metafile: true, format: 'esm', logLevel: 'silent' });
      const imports = Object.values(result.metafile.outputs).flatMap((o) => o.imports.map((i) => i.path));
      if (imports.length) throw new Error(`${file} imports ${imports.slice(0, 5).join(', ')}`);
      if (text.includes('@reins/')) throw new Error(`${file} still names @reins/`);
      if (/\beval\(|new Function\(/.test(text)) throw new Error(`${file} evaluates text`);
    }
    for (const icon of Object.values(m.icons)) if (!existsSync(path.join(dir, icon))) throw new Error(`missing ${icon}`);
    const html = await readFile(path.join(dir, 'popup.html'), 'utf8');
    if (/<script(?![^>]*\bsrc=)/.test(html) || /\son[a-z]+=/.test(html)) throw new Error('popup.html has inline script');
  });
} catch (err) {
  fail('smoke setup', err?.message ?? err);
} finally {
  await removeDir(tmp);
}

function pathToUrl(file) {
  return new URL(`file:///${file.replace(/\\/g, '/').replace(/^\//, '')}`).href;
}

console.log(failures === 0 ? '\nAll package checks passed.' : `\n${failures} package check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
