// Node-only key lookup. Loaded with a dynamic import() behind a runtime check, so a
// browser bundle never executes it. The secret is never logged and never put in an error.
import { ReinsError } from '@reins/core';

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

/** REINS_TOKEN, then the file named by REINS_TOKEN_FILE, then `.reins/token` in the working directory. */
export async function findNodeKey(): Promise<string | undefined> {
  const env = process.env;
  const direct = env['REINS_TOKEN']?.trim();
  if (direct) return direct;
  const named = env['REINS_TOKEN_FILE'];
  if (named) return readTokenFile(named);
  const { readFile } = await import('node:fs/promises');
  const { resolve } = await import('node:path');
  try {
    const key = (await readFile(resolve(process.cwd(), '.reins', 'token'), 'utf8')).trim();
    return key || undefined;
  } catch {
    return undefined;
  }
}
