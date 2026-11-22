import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { announceHub, launcherText, pidAlive, readHubFile, reinsHome, shellEntry, withdrawHub, writeLauncher } from '../src/home.js';

let dir: string;
let home: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reins-home-'));
  home = join(dir, 'reins');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const hub = (extra: object = {}) => ({ url: 'ws://127.0.0.1:7346/', port: 7346, pid: process.pid, started: new Date().toISOString(), profile: 'guarded', origins: ['https://app.example'], ...extra });

describe('originWarnings', () => {
  it('warns about null and file:// on a socket that takes surfaces without a key, and about nothing else', async () => {
    const { originWarnings } = await import('../src/home.js');
    expect(originWarnings(['http://localhost:5173', 'app://notes', '*'])).toEqual([]);
    const both = originWarnings(['app://notes', 'null', 'file://']);
    expect(both).toHaveLength(2);
    expect(both[0]).toMatch(/"null": every sandboxed frame on every website/);
    expect(both[1]).toMatch(/"file:\/\/": every local HTML file/);
    expect(originWarnings(['file:///'])).toHaveLength(1);
    // Nothing to warn about when every surface proves a key, or none comes over the socket.
    expect(originWarnings(['null', 'file://'], { requireKey: true })).toEqual([]);
    expect(originWarnings(['null', 'file://'], { surfaceSockets: false })).toEqual([]);
  });
});

describe('reinsHome', () => {
  it('is REINS_HOME when set, else .reins in the home folder', () => {
    expect(reinsHome({ REINS_HOME: home })).toBe(home);
    expect(reinsHome({})).toMatch(/[\\/]\.reins$/);
    expect(reinsHome({ REINS_HOME: '' })).toMatch(/[\\/]\.reins$/);
  });
});

describe('announcing a hub', () => {
  it('creates the folder and writes where the hub is, never a secret', () => {
    const file = announceHub(hub({ tokenFile: join(dir, 'token') }), home);
    expect(file).toBe(join(home, 'hub-7346.json'));
    const record = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(record).toMatchObject({ v: 1, port: 7346, pid: process.pid, tokenFile: join(dir, 'token') });
    expect(Object.keys(record).sort()).toEqual(['origins', 'pid', 'port', 'profile', 'started', 'tokenFile', 'url', 'v']);
    expect(readHubFile(7346, home)).toMatchObject({ port: 7346, origins: ['https://app.example'] });
  });

  it('replaces an older announcement and leaves no temporary file', () => {
    announceHub(hub({ pid: 1 }), home);
    announceHub(hub({ managed: true }), home);
    expect(readHubFile(7346, home)).toMatchObject({ pid: process.pid, managed: true });
    expect(readdirSync(home)).toEqual(['hub-7346.json']);
  });

  it('keeps hubs on different ports apart', () => {
    announceHub(hub(), home);
    announceHub(hub({ port: 9000, url: 'ws://127.0.0.1:9000/' }), home);
    expect(readHubFile(7346, home)?.port).toBe(7346);
    expect(readHubFile(9000, home)?.port).toBe(9000);
    expect(readHubFile(9001, home)).toBeUndefined();
  });

  it('is withdrawn by the hub that made it, and by no other', () => {
    announceHub(hub(), home);
    withdrawHub(7346, process.pid + 1, home);
    expect(readHubFile(7346, home)).toBeDefined();
    withdrawHub(7346, process.pid, home);
    expect(readHubFile(7346, home)).toBeUndefined();
    withdrawHub(7346, process.pid, home); // twice is fine
  });

  it('reads nothing from a file that is not an announcement', () => {
    announceHub(hub(), home);
    writeFileSync(join(home, 'hub-7346.json'), '{"v":1,"port":"x"}');
    expect(readHubFile(7346, home)).toBeUndefined();
  });
});

describe('pidAlive', () => {
  it('knows this process and not one that cannot exist', () => {
    expect(pidAlive(process.pid)).toBe(true);
    expect(pidAlive(2 ** 30)).toBe(false);
  });
});

describe('the launcher', () => {
  it('imports the shell tools of the installation it was written for, by file URL', () => {
    const target = join(dir, 'inst', 'dist', 'mcp', 'shell-cli.js');
    const file = writeLauncher(target, home);
    expect(file).toBe(join(home, 'reins.mjs'));
    const text = readFileSync(file, 'utf8');
    expect(text).toBe(launcherText(target));
    expect(text.startsWith('#!/usr/bin/env node\n')).toBe(true);
    expect(text).toContain(`const target = ${JSON.stringify(pathToFileURL(target).href)};`);
    expect(text).toContain('await import(target)');
    expect(existsSync(file)).toBe(true);
  });

  it('finds the shell tools next to the hub: in a package and in a checkout', () => {
    const pkg = join(dir, 'pkg', 'dist');
    const repo = join(dir, 'repo', 'packages');
    for (const f of [join(pkg, 'mcp', 'shell-cli.js'), join(repo, 'mcp', 'dist', 'shell-cli.js')]) {
      mkdirSync(dirname(f), { recursive: true });
      writeFileSync(f, '');
    }
    expect(shellEntry(join(pkg, 'hub'))).toBe(join(pkg, 'mcp', 'shell-cli.js'));
    expect(shellEntry(join(repo, 'hub', 'dist'))).toBe(join(repo, 'mcp', 'dist', 'shell-cli.js'));
    expect(shellEntry(join(dir, 'elsewhere', 'hub'))).toBeUndefined();
  });
});
