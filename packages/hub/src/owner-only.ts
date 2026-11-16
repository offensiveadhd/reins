/**
 * Owner-only files on Windows (Node only). `mode: 0o600` does nothing there: a new file
 * takes the ACL its directory hands down. This replaces that ACL with one entry, the
 * current user with full control.
 */
import { execFileSync } from 'node:child_process';
import { userInfo } from 'node:os';
import { win32 } from 'node:path';

/** The current user as icacls expects it: `DOMAIN\name`, or `name` without a domain. */
export function windowsUser(): string {
  const name = userInfo().username;
  const domain = process.env.USERDOMAIN;
  return domain ? `${domain}\\${name}` : name;
}

/**
 * The absolute path of the system icacls: `%SystemRoot%\System32\icacls.exe`, or under
 * `C:\Windows` only when SystemRoot is not set. Never a bare name, which Windows would
 * look up in the working directory first.
 */
export function icaclsPath(env: NodeJS.ProcessEnv = process.env): string {
  const root = typeof env.SystemRoot === 'string' && env.SystemRoot !== '' ? env.SystemRoot : typeof env.SYSTEMROOT === 'string' && env.SYSTEMROOT !== '' ? env.SYSTEMROOT : 'C:\\Windows';
  return win32.join(root, 'System32', 'icacls.exe');
}

/** The icacls arguments that restrict `path` to the current user. */
export function ownerOnlyArgs(path: string, dir = false): string[] {
  // On a directory, (OI)(CI) makes files and folders created inside inherit the entry.
  return [path, '/inheritance:r', '/grant:r', `${windowsUser()}:${dir ? '(OI)(CI)F' : 'F'}`];
}

/** The command line a person can paste to do the same by hand. */
export function ownerOnlyCommand(path: string, dir = false): string {
  return [icaclsPath(), ...ownerOnlyArgs(path, dir)].map((a) => (/[\s"()]/.test(a) ? `"${a}"` : a)).join(' ');
}

/**
 * On win32, restrict `path` to the current user with the system icacls, run by absolute
 * path with execFile (never through a shell). When that fails, prints a warning naming
 * the file and the command to run by hand, and returns false. Elsewhere it does nothing
 * and returns true: callers create files with mode 0600 and directories with 0700.
 */
export function restrictToOwner(path: string, opts: { dir?: boolean; warn?: (msg: string) => void } = {}): boolean {
  if (process.platform !== 'win32') return true;
  const dir = opts.dir === true;
  try {
    execFileSync(icaclsPath(), ownerOnlyArgs(path, dir), { stdio: 'ignore', windowsHide: true, timeout: 15_000, shell: false });
    return true;
  } catch {
    const warn = opts.warn ?? ((m: string) => void process.stderr.write(m));
    warn(`reins-hub: warning: could not restrict ${path} to the current user; run by hand: ${ownerOnlyCommand(path, dir)}\n`);
    return false;
  }
}

/**
 * `restrictToOwner`, fatal: throws when the restriction fails. For secret files and the
 * audit log, which must never be left with an inherited ACL.
 */
export function requireOwnerOnly(path: string, opts: { dir?: boolean } = {}): void {
  const dir = opts.dir === true;
  if (!restrictToOwner(path, { dir, warn: () => {} })) {
    throw new Error(`could not restrict ${path} to the current user; refusing to continue. To do it by hand: ${ownerOnlyCommand(path, dir)}`);
  }
}
