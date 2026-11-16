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

/**
 * The access entries icacls lists for `path`, each as `principal:(rights)`, in order.
 * icacls prints the path, then one entry per line, then a blank line and a summary.
 */
export function windowsAces(path: string): string[] {
  const out = execFileSync(icaclsPath(), [path], { encoding: 'utf8', windowsHide: true, timeout: 15_000, shell: false });
  const aces: string[] = [];
  for (const [i, raw] of out.split(/\r?\n/).entries()) {
    if (i > 0 && raw.trim() === '') break;
    const line = (i === 0 ? raw.slice(path.length) : raw).trim();
    if (line !== '') aces.push(line);
  }
  return aces;
}

/** The principals with an entry on `path` other than the current user, each once. */
function otherPrincipals(path: string): string[] {
  const me = windowsUser().toLowerCase();
  const others = new Set<string>();
  for (const ace of windowsAces(path)) {
    const cut = ace.indexOf(':(');
    const who = cut > 0 ? ace.slice(0, cut) : ace;
    if (who.toLowerCase() !== me) others.add(who);
  }
  return [...others];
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
    // `/inheritance:r` drops what the directory handed down, not entries set on the file
    // itself: one left by whoever created it, or the ones Windows adds for SYSTEM and
    // Administrators when the directory hands nothing down. Remove every entry that is
    // not the current user's, then look again.
    for (const who of otherPrincipals(path)) {
      execFileSync(icaclsPath(), [path, '/remove', who], { stdio: 'ignore', windowsHide: true, timeout: 15_000, shell: false });
    }
    if (otherPrincipals(path).length > 0 || windowsAces(path).length === 0) throw new Error('other entries remain');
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
