/** Append-only JSON-lines audit sink (Node only). */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { appendFileSync, chmodSync, closeSync, existsSync, openSync, readSync, statSync, truncateSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { canonicalJson } from '@reins/core';
import type { AuditHead, AuditRecord, AuditSink } from './audit.js';
import { ensureOwnerDir } from './secret-file.js';
import { requireOwnerOnly } from './owner-only.js';

export interface FileAuditOptions {
  /** The broker's `auditKey`: the existing log must verify as a keyed chain. */
  key?: string;
  /** Where the log ended last time (the `.head` file): the log must still reach it. */
  head?: AuditHead;
}

/** Synchronous twin of `auditHash` (same text, same base64url output). */
function hashSync(prev: string, record: Record<string, unknown>, key: string | undefined): string {
  const { hash: _ignored, ...rest } = record;
  const text = `${prev}\n${canonicalJson(rest)}`;
  return (key !== undefined ? createHmac('sha256', Buffer.from(key, 'utf8')) : createHash('sha256')).update(text, 'utf8').digest('base64url');
}

function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Bytes read at a time while verifying an existing log. */
const VERIFY_CHUNK_BYTES = 1024 * 1024;
/** A line longer than this is not a record the hub wrote. */
const MAX_LINE_CHARS = 1024 * 1024;

/**
 * The lines of `file`, read in chunks (never the whole file in one string). Throws through
 * `refuse` on an over-long line or a last line without its newline.
 */
function* fileLines(file: string, refuse: (why: string) => never): Generator<string> {
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(VERIFY_CHUNK_BYTES);
    const decoder = new StringDecoder('utf8');
    let rest = '';
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      rest += decoder.write(buf.subarray(0, n));
      let at = rest.indexOf('\n');
      while (at >= 0) {
        if (at > MAX_LINE_CHARS) refuse('has an over-long line');
        yield rest.slice(0, at);
        rest = rest.slice(at + 1);
        at = rest.indexOf('\n');
      }
      if (rest.length > MAX_LINE_CHARS) refuse('has an over-long line');
    }
    rest += decoder.end();
    if (rest.length > 0) refuse('ends with an incomplete record');
  } finally {
    closeSync(fd);
  }
}

/**
 * Verify an existing log in full, reading it in chunks. Returns where it ends, or throws
 * with a message that says why the hub will not continue it.
 */
function verifyExisting(file: string, opts: FileAuditOptions): AuditHead | undefined {
  const refuse = (why: string): never => {
    throw new Error(`audit log ${file} ${why}; refusing to extend it. Keep it as evidence and start a new log under another path.`);
  };
  let prev = '';
  let seq = 0;
  let n = 0;
  const hashes = new Map<number, string>();
  for (const line of fileLines(file, refuse)) {
    n++;
    if (line === '') continue;
    let r: Record<string, unknown>;
    try {
      r = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return refuse(`has an unreadable line (${n})`);
    }
    if (r === null || typeof r !== 'object' || Array.isArray(r)) return refuse(`has an unreadable line (${n})`);
    if (r.seq !== seq + 1 || r.prev !== prev || typeof r.hash !== 'string') return refuse(`breaks its chain at record ${seq + 1}`);
    let h: string;
    try {
      h = hashSync(prev, r, opts.key);
    } catch {
      return refuse(`breaks its chain at record ${seq + 1}`);
    }
    if (!sameText(h, r.hash)) {
      return refuse(`fails verification at record ${seq + 1}${opts.key !== undefined ? ' with the audit key' : ' (if it was written with an audit key, configure that key)'}`);
    }
    prev = r.hash;
    seq = r.seq as number;
    if (opts.head !== undefined && seq === opts.head.seq) hashes.set(seq, r.hash);
  }
  const head = opts.head;
  if (head !== undefined && head.seq > 0) {
    const h = hashes.get(head.seq);
    if (h === undefined) refuse(`ends at record ${seq}, before its recorded head (record ${head.seq}): it was cut short`);
    if (!sameText(h!, head.hash)) refuse(`does not contain its recorded head (record ${head.seq}): it was rewritten`);
  }
  return seq > 0 ? { seq, hash: prev } : undefined;
}

/**
 * One JSON record per line, appended synchronously. A new log is created owner-only
 * (mode 0600; on Windows its ACL is reduced to the current user, and a failure to do so
 * throws). A directory it creates is made owner-only the same way. An existing log is
 * restricted to its owner again (Windows) or refused when group or others can use it
 * (elsewhere), then verified in full, in chunks (as a keyed chain with `opts.key`, and against
 * `opts.head`), and continued only if it verifies: the broker picks up its last `seq`
 * and `hash`. Throws when it does not.
 */
export function fileAudit(path: string, opts: FileAuditOptions = {}): AuditSink {
  const file = resolve(path);
  ensureOwnerDir(dirname(file));
  const existed = existsSync(file);
  if (existed) {
    // A log from an earlier run, or one put there by someone else: only its owner may use it.
    if (process.platform === 'win32') requireOwnerOnly(file);
    else if ((statSync(file).mode & 0o077) !== 0) {
      throw new Error(`audit log ${file} is accessible to other users (mode ${(statSync(file).mode & 0o777).toString(8)}); run chmod 600 on it`);
    }
  }
  const last = existed ? verifyExisting(file, opts) : undefined;
  if (!existed) {
    if (opts.head !== undefined && opts.head.seq > 0) {
      throw new Error(`audit log ${file} is missing but its head file says it held ${opts.head.seq} records; refusing to start a new log in its place`);
    }
    appendFileSync(file, '', { mode: 0o600, flag: 'a' });
    try {
      chmodSync(file, 0o600);
    } catch {
      // not supported on this platform
    }
    requireOwnerOnly(file);
  }
  let size = statSync(file).size;
  const sink: AuditSink = {
    write(record: AuditRecord): void {
      const line = `${JSON.stringify(record)}\n`;
      try {
        appendFileSync(file, line, { mode: 0o600 });
      } catch (e) {
        // Do not leave half a line behind: the broker will write this record again.
        try {
          truncateSync(file, size);
        } catch {
          // nothing more to do; the next start will refuse the log
        }
        throw e;
      }
      size += Buffer.byteLength(line, 'utf8');
    },
  };
  return last ? { ...sink, last } : sink;
}
