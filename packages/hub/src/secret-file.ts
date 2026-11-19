/**
 * Secret files and the audit head file, for the hub CLI (Node only). Every function here
 * throws an Error with a message fit for the user; the CLI prints it and exits.
 */
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { randomToken } from '@reins/core';
import type { AuditHead } from './audit.js';
import { requireOwnerOnly } from './owner-only.js';

/**
 * Create `dir` (and missing parents) if needed. Every directory this creates is made
 * owner-only (mode 0700; on Windows an ACL for the current user alone, inherited by what
 * is created inside) before anything is put in it. A failure to restrict throws.
 */
export function ensureOwnerDir(dir: string): void {
  const target = resolve(dir);
  // The directories missing now, outermost first, are the ones this creates.
  const missing: string[] = [];
  for (let p = target; !existsSync(p); p = dirname(p)) {
    missing.unshift(p);
    if (dirname(p) === p) break;
  }
  if (missing.length === 0) return;
  mkdirSync(target, { recursive: true, mode: 0o700 });
  for (const p of missing) requireOwnerOnly(p, { dir: true });
}

/**
 * Write `text` to a new file at `file` that is owner-only before its first byte is
 * written and that no other user can have opened: it is created inside a fresh temporary
 * directory (next to `file`, made owner-only first), restricted again explicitly, written,
 * flushed, then moved into place. Refuses (throws) if `file` appears meanwhile.
 */
export function writeOwnerOnlyNew(file: string, text: string): void {
  const dir = dirname(file);
  const tmpDir = mkdtempSync(join(dir, '.reins-new-'));
  try {
    requireOwnerOnly(tmpDir, { dir: true });
    const tmp = join(tmpDir, 'secret');
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      // Explicit, not inherited: it keeps this ACL once moved out of the temporary directory.
      requireOwnerOnly(tmp);
      writeSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      // A hard link fails if `file` exists by now; nothing is overwritten.
      linkSync(tmp, file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`${file} appeared while it was being created; refusing to overwrite it`);
      if (existsSync(file)) throw new Error(`${file} appeared while it was being created; refusing to overwrite it`);
      // No hard links on this volume.
      renameSync(tmp, file);
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Check an existing secret file before using it. On POSIX it must not be readable or
 * writable by group or others (refuses to start otherwise). On Windows its ACL is reset
 * to the current user alone; a failure to do so throws.
 */
export function checkSecretFile(file: string, what: string): void {
  if (process.platform === 'win32') {
    requireOwnerOnly(file);
    return;
  }
  const mode = statSync(file).mode;
  if ((mode & 0o077) !== 0) {
    throw new Error(`${what} file ${file} is accessible to other users (mode ${(mode & 0o777).toString(8)}); run chmod 600 on it, and replace the secret if others may have read it`);
  }
}

/**
 * Reuse the secret in `file`, after checking that only its owner can use it, or create
 * one there that no one else can ever have opened (see `writeOwnerOnlyNew`). Never
 * returns a key shorter than `minChars`. Never prints the secret.
 */
export function loadOrCreateSecret(path: string, what: string, minChars: number): { key: string; created: boolean } {
  const file = resolve(path);
  if (existsSync(file)) {
    checkSecretFile(file, what);
    const key = readFileSync(file, 'utf8').trim();
    if (key.length === 0) throw new Error(`${what} file ${file} is empty`);
    if (key.length < minChars) throw new Error(`${what} file ${file} holds a key shorter than ${minChars} characters`);
    return { key, created: false };
  }
  ensureOwnerDir(dirname(file));
  const key = randomToken(32);
  writeOwnerOnlyNew(file, `${key}\n`);
  return { key, created: true };
}

/** The head recorded in `file`, undefined when there is none. Throws when it is unreadable. */
export function readHead(file: string): AuditHead | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const h = JSON.parse(readFileSync(file, 'utf8')) as Partial<AuditHead>;
    if (typeof h.seq === 'number' && Number.isSafeInteger(h.seq) && h.seq >= 0 && typeof h.hash === 'string') return { seq: h.seq, hash: h.hash };
  } catch {
    // fall through
  }
  throw new Error(`audit head file ${file} is unreadable; it records where the log ended. Restore it, or move the log and the head aside`);
}

/**
 * Replace the head file atomically: write an owner-only temporary file next to it, flush
 * it, then rename it over the head. A crash leaves the old head or the new one, never a
 * truncated file.
 */
export function writeHead(file: string, head: AuditHead): void {
  const tmp = join(dirname(file), `.${basename(file)}.${randomToken(8)}.tmp`);
  try {
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      requireOwnerOnly(tmp);
      writeSync(fd, `${JSON.stringify({ seq: head.seq, hash: head.hash })}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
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
