// Node-only key lookup. Loaded with a dynamic import() behind a runtime check, so a
// browser bundle never executes it. The secret is never logged and never put in an error.
import { HOME_DIR, ReinsError, hubFileName, hubPort, parseHubFile } from '@reins/core';
import type { HubFile } from '@reins/core';

/** Read a token file and trim it. Throws E_AUTH (without the content) when it cannot be read or is empty. */
export async function readTokenFile(path: string): Promise<string> {
  const { readFile } = await import('node:fs/promises');
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    throw new ReinsError('E_AUTH', 'cannot read the token file');
  }
  const key = text.trim();
  if (!key) throw new ReinsError('E_AUTH', 'the token file is empty');
  return key;
}

/** Is a process with this id running. A process of another user counts as running. */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * What the hub at `url` announced in the user's Reins folder (`REINS_HOME`, else `.reins`
 * in the home folder), when that hub is still running. Undefined otherwise.
 */
export async function announcedHub(url?: string): Promise<HubFile | undefined> {
  const port = hubPort(url);
  if (port === undefined) return undefined;
  const { readFile } = await import('node:fs/promises');
  const { homedir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const named = process.env['REINS_HOME'];
  const home = resolve(named ? named : join(homedir(), HOME_DIR));
  try {
    const hub = parseHubFile(await readFile(join(home, hubFileName(port)), 'utf8'));
    return hub !== undefined && hub.port === port && pidAlive(hub.pid) ? hub : undefined;
  } catch {
    return undefined;
  }
}

/**
 * REINS_TOKEN, then the file named by REINS_TOKEN_FILE, then the token file the running
 * hub at `url` announced, then `.reins/token` in the working directory. The announcement
 * comes before the working directory because it names the hub that is listening now; a
 * `.reins/token` found in whatever folder the agent happens to run in may be another
 * hub's, or an old one.
 */
export async function findNodeKey(url?: string): Promise<string | undefined> {
  const env = process.env;
  const direct = env['REINS_TOKEN']?.trim();
  if (direct) return direct;
  const named = env['REINS_TOKEN_FILE'];
  if (named) return readTokenFile(named);
  const { readFile } = await import('node:fs/promises');
  const { resolve } = await import('node:path');
  const read = async (file: string): Promise<string | undefined> => {
    try {
      return (await readFile(file, 'utf8')).trim() || undefined;
    } catch {
      return undefined;
    }
  };
  const announced = (await announcedHub(url))?.tokenFile;
  if (announced !== undefined) {
    const key = await read(announced);
    if (key) return key;
  }
  return read(resolve(process.cwd(), '.reins', 'token'));
}
