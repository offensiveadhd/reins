/**
 * The parts of the hub CLI that touch files: the config file and the audit log with its
 * head file (Node only). Kept apart from cli.ts, which starts the hub when loaded, so they
 * can be tested. Every function throws an Error with a message fit for the user.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AuditHead, AuditRecord, AuditSink } from './audit.js';
import { fileAudit } from './file-audit.js';
import { readHead, writeHead } from './secret-file.js';
import type { HubOptions } from './server.js';

/** Wait this long after a write before recording the head, so a burst costs one head write. */
export const HEAD_DELAY_MS = 100;

/**
 * Read a `--config` file: a JSON object whose `agents` (when present) is a list and whose
 * `surfaces` (when present) is an object with a list of strings as `origins`. The Broker
 * validates everything else when the hub starts.
 */
export function loadConfig(path: string): Partial<HubOptions> {
  const file = resolve(path);
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    throw new Error(`cannot read config file ${file}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`config file ${file} is not valid JSON: ${e instanceof Error ? e.message : 'parse error'}`);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error(`config file ${file} must hold a JSON object`);
  const c = raw as Record<string, unknown>;
  const bad = (why: string): never => {
    throw new Error(`invalid config file ${file}: ${why}`);
  };
  if (c.agents !== undefined && !Array.isArray(c.agents)) bad('agents must be a list');
  if (c.surfaces !== undefined) {
    const s = c.surfaces as Record<string, unknown> | null;
    if (typeof s !== 'object' || s === null || Array.isArray(s)) bad('surfaces must be an object');
    if (s!.origins !== undefined && !(Array.isArray(s!.origins) && s!.origins.every((x) => typeof x === 'string'))) bad('surfaces.origins must be a list of origin patterns');
    if (s!.carriers !== undefined && !(Array.isArray(s!.carriers) && s!.carriers.every((x) => typeof x === 'string'))) bad('surfaces.carriers must be a list of browser extension origins');
  }
  return c as Partial<HubOptions>;
}

/**
 * A file sink that also records where the chain ends in `headFile`: after each burst of
 * writes, and on demand (`writeHead`, at shutdown). Comparing the head with the log
 * reveals a cut tail. The head file is replaced atomically. Throws when the head file is
 * unreadable or the log does not verify.
 */
export function headedFileAudit(
  auditFile: string,
  headFile: string,
  key: string | undefined,
  opts: { warn?: (msg: string) => void } = {},
): { sink: AuditSink; writeHead(): void } {
  const warn = opts.warn ?? ((m: string) => void process.stderr.write(m));
  const head = readHead(headFile);
  const inner = fileAudit(auditFile, { ...(key !== undefined ? { key } : {}), ...(head !== undefined ? { head } : {}) });
  let last: AuditHead | undefined = inner.last ? { ...inner.last } : undefined;
  let written = head !== undefined && last !== undefined && head.seq === last.seq ? head.seq : -1;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let warned = false;
  const flush = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (last === undefined || last.seq === written) return;
    try {
      writeHead(headFile, last);
      written = last.seq;
    } catch {
      if (!warned) warn(`reins-hub: warning: cannot write the audit head file ${headFile}\n`);
      warned = true;
    }
  };
  const sink: AuditSink = {
    write(record: AuditRecord): void {
      inner.write(record);
      last = { seq: record.seq, hash: record.hash };
      timer ??= setTimeout(flush, HEAD_DELAY_MS);
    },
  };
  return { sink: inner.last ? { ...sink, last: inner.last } : sink, writeHead: flush };
}
