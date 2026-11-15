#!/usr/bin/env node
/**
 * reins-hub [--port 7346] [--profile open|guarded|kiosk] [--allow-origin <origin>]...
 *           [--config hub.json] [--token-file <path>] [--audit <path>] [--audit-key-file <path>]
 *           [--surface-key <appId>=<path>]... [--require-key]
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomToken } from '@reins/core';
import type { PolicyProfile } from '@reins/core';
import type { AuditHead, AuditRecord, AuditSink } from './audit.js';
import { MIN_KEY_CHARS } from './broker.js';
import { fileAudit } from './file-audit.js';
import { restrictToOwner } from './owner-only.js';
import { startHub } from './server.js';
import type { HubOptions } from './server.js';

const USAGE = `usage: reins-hub [--port 7346] [--profile open|guarded|kiosk] [--allow-origin <origin>]...
                 [--config hub.json] [--token-file <path>] [--audit <path>] [--audit-key-file <path>]
                 [--surface-key <appId>=<path>]... [--require-key]`;
const PROFILES: readonly PolicyProfile[] = ['open', 'guarded', 'kiosk'];
const OPEN_DEFAULT_ORIGINS = ['http://localhost:*', 'http://127.0.0.1:*'];
/** Wait this long after a write before recording the head, so a burst costs one head write. */
const HEAD_DELAY_MS = 100;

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
  auditKeyFile?: string;
  surfaceKeys: { app: string; file: string }[];
  requireKey: boolean;
}

function parseArgs(argv: string[]): Args {
  const out: Args = { origins: [], surfaceKeys: [], requireKey: false };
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
      case '--require-key':
        if (eq > 0) die(`--require-key takes no value\n${USAGE}`);
        out.requireKey = true;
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

/** Create the parent directory of `file` owner-only, if it does not exist yet. */
function ensureDir(file: string): void {
  const dir = dirname(file);
  if (mkdirSync(dir, { recursive: true, mode: 0o700 }) !== undefined) restrictToOwner(dir, { dir: true });
}

/**
 * Reuse the secret in `file`, or create one there readable by the owner only (mode 0600,
 * and on Windows an ACL for the current user alone, set before the secret is written).
 * Never prints the secret.
 */
function loadOrCreateSecret(file: string, what: string): { key: string; created: boolean } {
  if (existsSync(file)) {
    const key = readFileSync(file, 'utf8').trim();
    if (key.length === 0) die(`${what} file ${file} is empty`);
    if (key.length < MIN_KEY_CHARS) die(`${what} file ${file} holds a key shorter than ${MIN_KEY_CHARS} characters`);
    if (process.platform !== 'win32' && (statSync(file).mode & 0o077) !== 0) {
      process.stderr.write(`reins-hub: warning: ${file} is readable by other users; chmod 600 it\n`);
    }
    return { key, created: false };
  }
  ensureDir(file);
  writeFileSync(file, '', { mode: 0o600, flag: 'wx' });
  restrictToOwner(file);
  const key = randomToken(32);
  writeFileSync(file, `${key}\n`, { mode: 0o600 });
  return { key, created: true };
}

function readHead(file: string): AuditHead | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const h = JSON.parse(readFileSync(file, 'utf8')) as Partial<AuditHead>;
    if (typeof h.seq === 'number' && Number.isSafeInteger(h.seq) && h.seq >= 0 && typeof h.hash === 'string') return { seq: h.seq, hash: h.hash };
  } catch {
    // fall through
  }
  die(`audit head file ${file} is unreadable; it records where the log ended. Restore it, or move the log and the head aside`);
}

/**
 * A file sink that also records where the chain ends in `headFile`: after each burst of
 * writes, and on demand (shutdown). Comparing the head with the log reveals a cut tail.
 */
function headedFileAudit(auditFile: string, headFile: string, key: string | undefined): { sink: AuditSink; writeHead(): void } {
  const head = readHead(headFile);
  const inner = fileAudit(auditFile, { ...(key !== undefined ? { key } : {}), ...(head !== undefined ? { head } : {}) });
  let last: AuditHead | undefined = inner.last ? { ...inner.last } : undefined;
  let written = head !== undefined && last !== undefined && head.seq === last.seq ? head.seq : -1;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let warned = false;
  const writeHead = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (last === undefined || last.seq === written) return;
    try {
      const fresh = !existsSync(headFile);
      if (fresh) {
        writeFileSync(headFile, '', { mode: 0o600, flag: 'wx' });
        restrictToOwner(headFile);
      }
      writeFileSync(headFile, `${JSON.stringify(last)}\n`, { mode: 0o600 });
      written = last.seq;
    } catch {
      if (!warned) process.stderr.write(`reins-hub: warning: cannot write the audit head file ${headFile}\n`);
      warned = true;
    }
  };
  const sink: AuditSink = {
    write(record: AuditRecord): void {
      inner.write(record);
      last = { seq: record.seq, hash: record.hash };
      timer ??= setTimeout(writeHead, HEAD_DELAY_MS);
    },
  };
  return { sink: inner.last ? { ...sink, last: inner.last } : sink, writeHead };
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

  const lines: string[] = [];

  let tokenLine: string;
  if (opts.agents.length === 0) {
    const file = resolve(args.tokenFile ?? '.reins/token');
    const { key, created } = loadOrCreateSecret(file, 'token');
    opts.agents = [{ kid: 'default', key }];
    tokenLine = `token file: ${file} (agent kid "default", ${created ? 'created' : 'reused'})`;
  } else {
    tokenLine = `agents: ${opts.agents.length} configured in ${resolve(args.config ?? '')}`;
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
    die(e instanceof Error ? e.message : 'failed to start');
  }

  const out = process.stdout;
  out.write(`reins-hub listening on ${hub.url}\n`);
  out.write(`profile: ${profile}\n`);
  out.write(`allowed surface origins: ${opts.surfaces.origins.join(', ')}\n`);
  out.write(`${tokenLine}\n`);
  for (const l of lines) out.write(`${l}\n`);

  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    out.write('reins-hub: shutting down\n');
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
