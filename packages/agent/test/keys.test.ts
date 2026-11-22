import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { announcedHub, findNodeKey } from '../src/keys.js';

const ENV = ['REINS_TOKEN', 'REINS_TOKEN_FILE', 'REINS_HOME'] as const;
let saved: Record<string, string | undefined>;
let dir: string;
let home: string;
let cwd: string;

/** Announce a hub on `port` whose token file holds `key`. */
function announce(port: number, key: string, pid = process.pid): string {
  mkdirSync(home, { recursive: true });
  const tokenFile = join(dir, `token-${port}`);
  writeFileSync(tokenFile, `${key}\n`);
  writeFileSync(join(home, `hub-${port}.json`), JSON.stringify({ v: 1, url: `ws://127.0.0.1:${port}/`, port, pid, started: new Date().toISOString(), profile: 'guarded', origins: ['https://app.example'], tokenFile }));
  return tokenFile;
}

beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ENV) delete process.env[k];
  dir = mkdtempSync(join(tmpdir(), 'reins-keys-'));
  home = join(dir, 'home');
  process.env['REINS_HOME'] = home;
  cwd = process.cwd();
  process.chdir(dir);
});
afterEach(() => {
  process.chdir(cwd);
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(dir, { recursive: true, force: true });
});

describe('findNodeKey: where an agent on this machine finds the key', () => {
  it('finds nothing in an empty folder with no hub announced', async () => {
    expect(await findNodeKey()).toBeUndefined();
    expect(await findNodeKey('ws://127.0.0.1:7346')).toBeUndefined();
  });

  it('takes the token file the running hub announced, from any working directory', async () => {
    announce(7346, 'announced-key');
    expect(await findNodeKey()).toBe('announced-key');
    expect(await findNodeKey('ws://127.0.0.1:7346/')).toBe('announced-key');
  });

  it('takes the announcement of the hub the URL names, not another port', async () => {
    announce(7346, 'key-a');
    announce(9000, 'key-b');
    expect(await findNodeKey('ws://127.0.0.1:9000')).toBe('key-b');
    expect(await findNodeKey('ws://localhost:7346')).toBe('key-a');
    expect(await findNodeKey('ws://127.0.0.1:9001')).toBeUndefined();
  });

  it('prefers the running hub over a .reins/token that happens to be in the working directory', async () => {
    mkdirSync(join(dir, '.reins'));
    writeFileSync(join(dir, '.reins', 'token'), 'stale-key\n');
    expect(await findNodeKey()).toBe('stale-key');
    announce(7346, 'live-key');
    expect(await findNodeKey()).toBe('live-key');
  });

  it('ignores the announcement of a hub that is no longer running', async () => {
    announce(7346, 'dead-key', 2 ** 30);
    expect(await announcedHub()).toBeUndefined();
    expect(await findNodeKey()).toBeUndefined();
  });

  it('lets REINS_TOKEN and REINS_TOKEN_FILE win over the announcement', async () => {
    announce(7346, 'announced-key');
    const named = join(dir, 'named');
    writeFileSync(named, 'named-key\n');
    process.env['REINS_TOKEN_FILE'] = named;
    expect(await findNodeKey()).toBe('named-key');
    process.env['REINS_TOKEN'] = 'direct-key';
    expect(await findNodeKey()).toBe('direct-key');
  });

  it('falls back to the working directory when the announced token file cannot be read', async () => {
    const tokenFile = announce(7346, 'gone');
    rmSync(tokenFile);
    mkdirSync(join(dir, '.reins'));
    writeFileSync(join(dir, '.reins', 'token'), 'cwd-key\n');
    expect(await findNodeKey()).toBe('cwd-key');
  });

  it('reads nothing from an announcement that is malformed', async () => {
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'hub-7346.json'), '{"v":1,"tokenFile":"/etc/passwd"}');
    expect(await announcedHub()).toBeUndefined();
  });
});
