#!/usr/bin/env node
/**
 * reins-hub [--port 7346] [--profile open|guarded|kiosk] [--allow-origin <origin>]...
 *           [--config hub.json] [--token-file <path>] [--audit <path>] [--audit-key-file <path>]
 *           [--surface-key <appId>=<path>]... [--require-key] [--no-announce]
 *           [--agent <kid>=<path>]... [--no-surface-sockets] [--allow-extension <id>]...
 *           [--allow-paste] [--paste-key-file <path>]
 */
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { carrierOrigin } from '@reins/core';
import type { PolicyProfile } from '@reins/core';
import { MIN_KEY_CHARS } from './broker.js';
import { headedFileAudit, loadConfig } from './cli-support.js';
import { announceHub, originWarnings, shellEntry, withdrawHub, writeLauncher } from './home.js';
import { loadOrCreateSecret as loadSecret } from './secret-file.js';
import { startHub } from './server.js';
import type { HubOptions } from './server.js';

const USAGE = `usage: reins-hub [--port 7346] [--profile open|guarded|kiosk] [--allow-origin <origin>]...
                 [--config hub.json] [--token-file <path>] [--audit <path>] [--audit-key-file <path>]
                 [--surface-key <appId>=<path>]... [--require-key] [--no-announce]
                 [--agent <kid>=<path>]... [--no-surface-sockets] [--allow-extension <id>]...
                 [--allow-paste] [--paste-key-file <path>]

--allow-paste lets a page in that carries a pass: the code that "reins-tab paste" prints
for a tab's console holds one, made on this machine and good for ten minutes and one
site. Such a page is admitted when it is a page of the web, also one that no
--allow-origin names. The key that signs passes is kept in a file next to the token
file, or in the one --paste-key-file names.
--allow-extension lets the Reins browser extension with that id bring in tabs: the
person hands a tab over in the browser, and the extension carries it to this hub. Such
a tab is admitted when it shows a page of the web, also one that no --allow-origin
names. The extension's window shows its id.
--agent adds a credential of its own for one agent, with its key in that file (created
when missing): the agent then starts with --kid <kid> --token-file <path>. The first
--agent replaces the default token file; --token-file, when given too, stays the
credential "default".
--no-surface-sockets makes the socket take agents only, for a hub whose pages are all
linked in-process (an Electron app's main process).

A running hub announces itself in the user's Reins folder (~/.reins, or REINS_HOME) and
leaves a launcher there, so an agent on this machine can reach it from a shell:
  node "$HOME/.reins/reins.mjs" reins_attach
--no-announce writes neither.`;
const PROFILES: readonly PolicyProfile[] = ['open', 'guarded', 'kiosk'];
const OPEN_DEFAULT_ORIGINS = ['http://localhost:*', 'http://127.0.0.1:*'];

function die(msg: string): never {
  process.stderr.write(`reins-hub: ${msg}\n`);
  process.exit(2);
}

/** Run `fn`; on an Error, print its message and exit 2. */
function orDie<T>(fn: () => T, prefix = ''): T {
  try {
    return fn();
  } catch (e) {
    die(`${prefix}${e instanceof Error ? e.message : 'failed'}`);
  }
}

/** Reuse or create a secret file (secret-file.ts); any problem with it stops the hub. */
function loadOrCreateSecret(file: string, what: string): { key: string; created: boolean } {
  return orDie(() => loadSecret(file, what, MIN_KEY_CHARS));
}

interface Args {
  port?: number;
  profile?: PolicyProfile;
  origins: string[];
  /** `--allow-extension`: the origins of the browser extensions that may carry tabs here. */
  carriers: string[];
  /** `--allow-paste`: take pages that present a pass. */
  paste: boolean;
  /** `--paste-key-file`: where the key that signs passes is kept; names it, and switches `paste` on. */
  pasteKeyFile?: string;
  config?: string;
  tokenFile?: string;
  audit?: string;
  auditKeyFile?: string;
  surfaceKeys: { app: string; file: string }[];
  agents: { kid: string; file: string }[];
  surfaceSockets: boolean;
  requireKey: boolean;
  announce: boolean;
  /** Started by `reins-tools up`, which may restart this hub to admit another origin. */
  managed: boolean;
}

function parseArgs(argv: string[]): Args {
  const out: Args = { origins: [], carriers: [], paste: false, surfaceKeys: [], agents: [], surfaceSockets: true, requireKey: false, announce: true, managed: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const eq = arg.indexOf('=');
    const flag = arg.startsWith('--') && eq > 0 ? arg.slice(0, eq) : arg;
    const value = (): string => {
      if (arg.startsWith('--') && eq > 0) return arg.slice(eq + 1);
      const v = argv[++i];
      if (v === undefined) die(`${flag} needs a value\n${USAGE}`);
      return v;
    };
    switch (flag) {
      case '--port': {
        const v = value();
        const n = Number(v);
        if (!/^\d+$/.test(v) || n > 65_535) die(`invalid port ${v}`);
        out.port = n;
        break;
      }
      case '--profile': {
        const v = value();
        if (!PROFILES.includes(v as PolicyProfile)) die(`unknown profile ${v} (open, guarded or kiosk)`);
        out.profile = v as PolicyProfile;
        break;
      }
      case '--allow-origin':
        out.origins.push(value());
        break;
      case '--allow-extension': {
        const v = value();
        const origin = carrierOrigin(v);
        if (origin === null) die(`--allow-extension takes the id of a browser extension (32 letters, shown in the extension's window) or its origin, as in chrome-extension://<id>; got ${JSON.stringify(v.slice(0, 80))}`);
        if (!out.carriers.includes(origin)) out.carriers.push(origin);
        break;
      }
      case '--allow-paste':
        if (eq > 0) die(`--allow-paste takes no value; name the key file with --paste-key-file\n${USAGE}`);
        out.paste = true;
        break;
      case '--paste-key-file':
        out.pasteKeyFile = value();
        out.paste = true;
        break;
      case '--config':
        out.config = value();
        break;
      case '--token-file':
        out.tokenFile = value();
        break;
      case '--audit':
        out.audit = value();
        break;
      case '--audit-key-file':
        out.auditKeyFile = value();
        break;
      case '--surface-key': {
        const v = value();
        const at = v.indexOf('=');
        const app = at > 0 ? v.slice(0, at) : '';
        const file = at > 0 ? v.slice(at + 1) : '';
        if (app === '' || file === '') die(`--surface-key needs <appId>=<path>, got ${JSON.stringify(v)}`);
        if (out.surfaceKeys.some((k) => k.app === app)) die(`--surface-key given twice for ${app}`);
        out.surfaceKeys.push({ app, file });
        break;
      }
      case '--agent': {
        // The file may itself contain "=": split at the first one after the flag's own.
        const v = value();
        const at = v.indexOf('=');
        const kid = at > 0 ? v.slice(0, at) : '';
        const file = at > 0 ? v.slice(at + 1) : '';
        if (!/^[A-Za-z0-9._-]{1,64}$/.test(kid) || file === '') die(`--agent takes <kid>=<path>, the kid being 1 to 64 letters, digits, ".", "_" or "-"\n${USAGE}`);
        if (out.agents.some((a) => a.kid === kid)) die(`--agent ${kid} is given twice`);
        out.agents.push({ kid, file });
        break;
      }
      case '--no-surface-sockets':
        if (eq > 0) die(`--no-surface-sockets takes no value\n${USAGE}`);
        out.surfaceSockets = false;
        break;
      case '--require-key':
        if (eq > 0) die(`--require-key takes no value\n${USAGE}`);
        out.requireKey = true;
        break;
      case '--no-announce':
        if (eq > 0) die(`--no-announce takes no value\n${USAGE}`);
        out.announce = false;
        break;
      case '--managed':
        if (eq > 0) die(`--managed takes no value\n${USAGE}`);
        out.managed = true;
        break;
      case '-h':
      case '--help':
        process.stdout.write(`${USAGE}\n`);
        process.exit(0);
      // eslint-disable-next-line no-fallthrough
      default:
        die(`unknown argument ${arg}\n${USAGE}`);
    }
  }
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const configPath = args.config;
  const config = configPath !== undefined ? orDie(() => loadConfig(configPath)) : {};

  const opts: HubOptions = {
    ...config,
    agents: Array.isArray(config.agents) ? config.agents : [],
    surfaces: { ...(config.surfaces ?? {}), origins: Array.isArray(config.surfaces?.origins) ? [...config.surfaces.origins] : [] },
  };
  if (args.port !== undefined) opts.port = args.port;
  if (args.profile !== undefined) {
    opts.policy = typeof opts.policy === 'object' && opts.policy !== null ? { ...opts.policy, profile: args.profile } : args.profile;
  }
  const profile: PolicyProfile = typeof opts.policy === 'string' ? opts.policy : (opts.policy?.profile ?? 'guarded');
  if (args.origins.length > 0) opts.surfaces.origins = args.origins;
  if (args.carriers.length > 0) opts.surfaces.carriers = [...new Set([...(Array.isArray(opts.surfaces.carriers) ? opts.surfaces.carriers : []), ...args.carriers])];
  const carriers = Array.isArray(opts.surfaces.carriers) ? opts.surfaces.carriers : [];
  if (opts.surfaces.origins.length === 0) {
    if (profile === 'open') opts.surfaces.origins = [...OPEN_DEFAULT_ORIGINS];
    // A hub that takes tabs from an extension, or pages with a pass, and nothing else needs no origin named.
    else if (carriers.length === 0 && !args.paste) die(`profile ${profile} needs at least one --allow-origin <origin>, --allow-extension <id> or --allow-paste (or surfaces.origins in --config)`);
  }

  const lines: string[] = [];

  // Credentials of their own, one key file each, next to whatever the config file lists.
  for (const { kid, file } of args.agents) {
    if (opts.agents.some((a) => a.kid === kid)) die(`--agent ${kid}: the config file already has a credential with that kid`);
    const path = resolve(file);
    const { key, created } = loadOrCreateSecret(path, `agent key (${kid})`);
    opts.agents.push({ kid, key });
    lines.push(`agent "${kid}": key file ${path} (${created ? 'created' : 'reused'}); start it with --kid ${kid} --token-file <that file>`);
  }
  if (!args.surfaceSockets) {
    opts.surfaceSockets = false;
    lines.push('surfaces: none on the socket (--no-surface-sockets); pages are linked in-process');
  }

  let tokenLine: string;
  let tokenFile: string | undefined;
  if (opts.agents.length === 0 || (args.tokenFile !== undefined && !opts.agents.some((a) => a.kid === 'default'))) {
    const file = resolve(args.tokenFile ?? '.reins/token');
    tokenFile = file;
    const { key, created } = loadOrCreateSecret(file, 'token');
    opts.agents = [...opts.agents, { kid: 'default', key }];
    tokenLine = `token file: ${file} (agent kid "default", ${created ? 'created' : 'reused'})`;
  } else {
    const fromConfig = opts.agents.length - args.agents.length;
    tokenLine = fromConfig > 0 ? `agents: ${fromConfig} configured in ${resolve(args.config ?? '')}` : `agents: ${opts.agents.map((a) => a.kid).join(', ')} (no credential "default": an agent names its own with --kid)`;
  }

  // The key that signs passes: next to the token file, where the person's own tools find the hub's other secret.
  let pasteKeyFile: string | undefined;
  if (args.paste) {
    pasteKeyFile = resolve(args.pasteKeyFile ?? join(dirname(tokenFile ?? resolve('.reins/token')), 'paste-key'));
    const { key, created } = loadOrCreateSecret(pasteKeyFile, 'paste key');
    opts.pasteKey = key;
    if (!args.surfaceSockets) process.stderr.write('reins-hub: warning: --no-surface-sockets closes the socket to surfaces, pages with a pass included: --allow-paste has no effect\n');
    else lines.push(`pages with a pass: admitted when they are pages of the web, whatever their origin (reins-tab paste makes a pass)`, `paste key file: ${pasteKeyFile} (${created ? 'created' : 'reused'})`);
  }

  // Surface keys: one file per app id, holding the key.
  if (args.surfaceKeys.length > 0) {
    const keys: Record<string, string> = { ...(opts.surfaces.keys ?? {}) };
    for (const { app, file } of args.surfaceKeys) {
      const path = resolve(file);
      const { key, created } = loadOrCreateSecret(path, `surface key (${app})`);
      keys[app] = key;
      lines.push(`surface key for ${app}: ${path} (${created ? 'created' : 'reused'})`);
    }
    opts.surfaces.keys = keys;
  }
  if (args.requireKey) opts.surfaces.requireKey = true;
  const keyedApps = Object.keys(opts.surfaces.keys ?? {});
  if (opts.surfaces.requireKey === true) {
    lines.push(`surface keys required (requireKey); apps with a key: ${keyedApps.length > 0 ? keyedApps.join(', ') : 'none, so every surface will be refused'}`);
  } else if (keyedApps.length > 0) {
    lines.push(`apps with a surface key: ${keyedApps.join(', ')}`);
  }

  if (args.auditKeyFile !== undefined) {
    const path = resolve(args.auditKeyFile);
    const { key, created } = loadOrCreateSecret(path, 'audit key');
    opts.auditKey = key;
    lines.push(`audit key file: ${path} (${created ? 'created' : 'reused'}; the audit chain is keyed)`);
  }

  let writeHead: (() => void) | undefined;
  const auditPath = args.audit ?? opts.auditFile;
  if (auditPath !== undefined && opts.audit === undefined) {
    const file = resolve(auditPath);
    const headFile = `${file}.head`;
    try {
      const h = headedFileAudit(file, headFile, opts.auditKey);
      opts.audit = h.sink;
      writeHead = h.writeHead;
    } catch (e) {
      die(e instanceof Error ? e.message : 'cannot open the audit log');
    }
    delete opts.auditFile;
    lines.push(`audit log: ${file}`, `audit head file: ${headFile}`);
  }

  let hub;
  try {
    hub = await startHub(opts);
  } catch (e) {
    // The Broker throws a TypeError for a malformed configuration.
    if (e instanceof TypeError) die(`invalid configuration${configPath !== undefined ? ` in ${resolve(configPath)}` : ''}: ${e.message}`);
    die(e instanceof Error ? e.message : 'failed to start');
  }

  const out = process.stdout;
  out.write(`reins-hub listening on ${hub.url}\n`);
  out.write(`profile: ${profile}\n`);
  // The versions offered to every peer, newest first. Which one a connection speaks is in its `connect` record of the audit log (`v`).
  out.write(`protocol: ${hub.broker.info().v.join(', ')}\n`);
  out.write(`allowed surface origins: ${opts.surfaces.origins.length > 0 ? opts.surfaces.origins.join(', ') : 'none'}\n`);
  if (carriers.length > 0) {
    out.write(`tabs carried by: ${carriers.join(', ')}\n`);
    if (opts.surfaceSockets === false) process.stderr.write('reins-hub: warning: --no-surface-sockets closes the socket to surfaces, carried tabs included: --allow-extension has no effect\n');
    else {
      out.write(
        `a tab the person hands over with that extension is admitted when it shows a page of the web, whatever its origin; it is listed as ${opts.surfaces.requireKey === true ? 'verified, since surface keys are required' : 'unverified unless the extension holds a surface key'}\n`,
      );
    }
  }
  for (const w of originWarnings(opts.surfaces.origins, { requireKey: opts.surfaces.requireKey === true, surfaceSockets: opts.surfaceSockets !== false })) {
    process.stderr.write(`reins-hub: warning: ${w}\n`);
  }
  out.write(`${tokenLine}\n`);
  for (const l of lines) out.write(`${l}\n`);

  // Announce the hub and leave the launcher. A hub that cannot do either still serves
  // every agent that was told where it is, so a failure here is a warning.
  if (args.announce) {
    try {
      const file = announceHub({
        url: hub.url,
        port: hub.port,
        pid: process.pid,
        started: new Date().toISOString(),
        profile,
        origins: [...opts.surfaces.origins],
        ...(carriers.length > 0 && { carriers: [...carriers] }),
        ...(pasteKeyFile !== undefined && args.surfaceSockets && { pasteKeyFile }),
        ...(tokenFile !== undefined && { tokenFile }),
        ...(args.managed && { managed: true }),
      });
      out.write(`announced in: ${file}\n`);
      const entry = shellEntry(dirname(fileURLToPath(import.meta.url)));
      if (entry !== undefined) out.write(`agent launcher: node "${writeLauncher(entry)}" <tool>\n`);
    } catch (e) {
      process.stderr.write(`reins-hub: warning: could not announce the hub in the user's Reins folder: ${e instanceof Error ? e.message : 'failed'}\n`);
    }
  }
  const withdraw = (): void => {
    if (args.announce) withdrawHub(hub.port, process.pid);
  };

  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    out.write('reins-hub: shutting down\n');
    withdraw();
    hub.close().then(
      () => {
        writeHead?.();
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
        process.exitCode = 0;
      },
      () => {
        writeHead?.();
        process.exit(1);
      },
    );
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch(() => die('failed to start'));
