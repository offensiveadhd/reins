#!/usr/bin/env node
/**
 * reins-hub [--port 7346] [--profile open|guarded|kiosk] [--allow-origin <origin>]...
 *           [--config hub.json] [--token-file <path>] [--audit <path>]
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomToken } from '@reins/core';
import type { PolicyProfile } from '@reins/core';
import { startHub } from './server.js';
import type { HubOptions } from './server.js';

const USAGE = `usage: reins-hub [--port 7346] [--profile open|guarded|kiosk] [--allow-origin <origin>]...
                 [--config hub.json] [--token-file <path>] [--audit <path>]`;
const PROFILES: readonly PolicyProfile[] = ['open', 'guarded', 'kiosk'];
const OPEN_DEFAULT_ORIGINS = ['http://localhost:*', 'http://127.0.0.1:*'];

function die(msg: string): never {
  process.stderr.write(`reins-hub: ${msg}\n`);
  process.exit(2);
}

interface Args {
  port?: number;
  profile?: PolicyProfile;
  origins: string[];
  config?: string;
  tokenFile?: string;
  audit?: string;
}

function parseArgs(argv: string[]): Args {
  const out: Args = { origins: [] };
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
      case '--config':
        out.config = value();
        break;
      case '--token-file':
        out.tokenFile = value();
        break;
      case '--audit':
        out.audit = value();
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

function loadConfig(path: string): Partial<HubOptions> {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    die(`cannot read config file ${resolve(path)}`);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) die('config file must hold a JSON object');
  return raw as Partial<HubOptions>;
}

/** Reuse the secret in `file`, or create one there readable by the owner only. Never prints it. */
function loadOrCreateToken(file: string): { key: string; created: boolean } {
  if (existsSync(file)) {
    const key = readFileSync(file, 'utf8').trim();
    if (key.length === 0) die(`token file ${file} is empty`);
    if (process.platform !== 'win32' && (statSync(file).mode & 0o077) !== 0) {
      process.stderr.write(`reins-hub: warning: ${file} is readable by other users; chmod 600 it\n`);
    }
    return { key, created: false };
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const key = randomToken(32);
  writeFileSync(file, `${key}\n`, { mode: 0o600, flag: 'wx' });
  return { key, created: true };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const config = args.config !== undefined ? loadConfig(args.config) : {};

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
  if (opts.surfaces.origins.length === 0) {
    if (profile === 'open') opts.surfaces.origins = [...OPEN_DEFAULT_ORIGINS];
    else die(`profile ${profile} needs at least one --allow-origin <origin> (or surfaces.origins in --config)`);
  }
  if (args.audit !== undefined) opts.auditFile = args.audit;

  let tokenLine: string;
  if (opts.agents.length === 0) {
    const file = resolve(args.tokenFile ?? '.reins/token');
    const { key, created } = loadOrCreateToken(file);
    opts.agents = [{ kid: 'default', key, name: 'default' }];
    tokenLine = `token file: ${file} (agent kid "default", ${created ? 'created' : 'reused'})`;
  } else {
    tokenLine = `agents: ${opts.agents.length} configured in ${resolve(args.config ?? '')}`;
  }

  let hub;
  try {
    hub = await startHub(opts);
  } catch (e) {
    die(e instanceof Error ? e.message : 'failed to start');
  }

  const out = process.stdout;
  out.write(`reins-hub listening on ${hub.url}\n`);
  out.write(`profile: ${profile}\n`);
  out.write(`allowed surface origins: ${opts.surfaces.origins.join(', ')}\n`);
  out.write(`${tokenLine}\n`);
  if (opts.auditFile !== undefined) out.write(`audit log: ${resolve(opts.auditFile)}\n`);

  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    out.write('reins-hub: shutting down\n');
    hub.close().then(
      () => {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
        process.exitCode = 0;
      },
      () => process.exit(1),
    );
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch(() => die('failed to start'));
