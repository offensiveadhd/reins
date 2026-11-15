/** Append-only JSON-lines audit sink (Node only). */
import { appendFileSync, chmodSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { AuditRecord, AuditSink } from './audit.js';

const TAIL_BYTES = 65_536;

/** The `seq` and `hash` of the last complete record in an existing log, if any. */
function readLast(path: string): { seq: number; hash: string } | undefined {
  if (!existsSync(path)) return undefined;
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    if (size === 0) return undefined;
    const len = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n').filter((l) => l.trim() !== '');
    const tail = lines[lines.length - 1];
    if (tail === undefined) return undefined;
    const r = JSON.parse(tail) as Partial<AuditRecord>;
    if (typeof r.seq === 'number' && Number.isSafeInteger(r.seq) && typeof r.hash === 'string') return { seq: r.seq, hash: r.hash };
  } catch {
    // An unreadable tail starts a fresh chain; verification of the whole file will show the break.
  } finally {
    closeSync(fd);
  }
  return undefined;
}

/**
 * One JSON record per line, appended synchronously, file mode 0600. An existing log is
 * continued: the broker picks up its last `seq` and `hash`.
 */
export function fileAudit(path: string): AuditSink {
  const file = resolve(path);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const last = readLast(file);
  appendFileSync(file, '', { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    // not supported on this platform
  }
  const sink: AuditSink = {
    write(record: AuditRecord): void {
      appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    },
  };
  return last ? { ...sink, last } : sink;
}
