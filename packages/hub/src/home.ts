/**
 * The user's Reins folder, hub side (Node only). A running hub announces itself there and
 * leaves a launcher, so an agent on this machine can reach it from a shell with no path,
 * no registration and no restart:
 *
 *   ~/.reins/hub-7346.json   where the hub is and which file holds its token (never the token)
 *   ~/.reins/reins.mjs       `node "$HOME/.reins/reins.mjs" <tool>` runs the shell tools
 *
 * `REINS_HOME` names another folder. Every function here throws an Error with a message
 * fit for the user; the hub CLI turns a failure into a warning, because a hub that cannot
 * announce itself still works for agents that were told where it is.
 */
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { HOME_DIR, LAUNCHER_FILE, hubFileName, parseHubFile, randomToken } from '@reins/core';
import type { HubFile } from '@reins/core';
import { ensureOwnerDir } from './secret-file.js';

/**
 * What to tell whoever starts a hub whose socket admits surfaces from an origin that does
 * not say which page it is (SPEC 5, "Origins"): one line for each such entry, none when
 * every surface has to prove a key or the socket takes no surfaces at all.
 */
export function originWarnings(origins: readonly string[], o: { requireKey?: boolean; surfaceSockets?: boolean } = {}): string[] {
  if (o.surfaceSockets === false || o.requireKey === true) return [];
  const out: string[] = [];
  if (origins.includes('null')) {
    out.push(
      'the surface allowlist has "null": every sandboxed frame on every website, and every data: page, has that origin. Any of them may connect as a surface and claim to be any app at any file or app URL. Require surface keys (--require-key with --surface-key <appId>=<file>), or link the page in-process.',
    );
  }
  if (origins.some((x) => x === 'file://' || x === 'file:///')) {
    out.push(
      'the surface allowlist has "file://": every local HTML file opened in a Chromium browser has that origin and may connect as a surface. Require surface keys (--require-key with --surface-key <appId>=<file>), or link the app\'s window in-process and close the socket to surfaces (--no-surface-sockets).',
    );
  }
  return out;
}

/** The user's Reins folder: `REINS_HOME`, else `.reins` in the home folder. */
export function reinsHome(env: NodeJS.ProcessEnv = process.env): string {
  const named = env['REINS_HOME'];
  return resolve(typeof named === 'string' && named !== '' ? named : join(homedir(), HOME_DIR));
}

/** Is a process with this id running. A process of another user counts as running. */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Replace `file` in one step, so a reader sees the old content or the new, never half. */
function replaceFile(file: string, text: string): void {
  const tmp = join(dirname(file), `.${randomToken(6)}.tmp`);
  try {
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, file);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      // not created, or already moved
    }
    throw e;
  }
}

/** The announcement of the hub on `port`, or undefined when there is none or it is unreadable. */
export function readHubFile(port: number, home: string = reinsHome()): HubFile | undefined {
  try {
    return parseHubFile(readFileSync(join(home, hubFileName(port)), 'utf8'));
  } catch {
    return undefined;
  }
}

/** Announce a running hub. Creates the folder owner-only when it is missing. Returns the file. */
export function announceHub(hub: Omit<HubFile, 'v'>, home: string = reinsHome()): string {
  ensureOwnerDir(home);
  const file = join(home, hubFileName(hub.port));
  const record: HubFile = { v: 1, ...hub };
  replaceFile(file, `${JSON.stringify(record, null, 2)}\n`);
  return file;
}

/** Take the announcement back, unless another hub has announced itself on the port since. */
export function withdrawHub(port: number, pid: number, home: string = reinsHome()): void {
  const file = join(home, hubFileName(port));
  try {
    if (readHubFile(port, home)?.pid === pid) unlinkSync(file);
  } catch {
    // gone already
  }
}

/** The launcher's text: it runs the shell tools of the installation at `target`. */
export function launcherText(target: string): string {
  const url = pathToFileURL(resolve(target)).href;
  return [
    '#!/usr/bin/env node',
    '// Written by Reins: by a hub when it starts, or by `reins-tools setup`.',
    '// It runs the Reins shell tools of the installation that wrote it, so an agent on this',
    '// machine needs no path, no registration and no restart:',
    '//   node "$HOME/.reins/reins.mjs" reins_attach',
    `const target = ${JSON.stringify(url)};`,
    'try {',
    '  await import(target);',
    '} catch (e) {',
    "  if (e && (e.code === 'ERR_MODULE_NOT_FOUND' || e.code === 'ENOENT') && String(e.message).includes('shell-cli')) {",
    "    process.stderr.write('reins: the installation this launcher points at is gone (' + target + '). Start a hub from the one in use, or run its `reins-tools setup`.\\n');",
    '    process.exit(1);',
    '  }',
    '  throw e;',
    '}',
    '',
  ].join('\n');
}

/**
 * Where the shell tools' entry point is, seen from a file of this package: `dist/mcp` next
 * to `dist/hub` in the published package, `packages/mcp/dist` in a checkout. Undefined
 * when the hub is used without them.
 */
export function shellEntry(fromDir: string): string | undefined {
  for (const rel of ['../mcp/shell-cli.js', '../../mcp/dist/shell-cli.js']) {
    const p = resolve(fromDir, rel);
    if (existsSync(p)) return p;
  }
  return undefined;
}

/** Write the launcher for the shell tools at `target`. Returns the launcher's path. */
export function writeLauncher(target: string, home: string = reinsHome()): string {
  ensureOwnerDir(home);
  const file = join(home, LAUNCHER_FILE);
  replaceFile(file, launcherText(target));
  return file;
}
