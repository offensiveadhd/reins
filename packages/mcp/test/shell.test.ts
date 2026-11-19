import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ReinsClient, SurfaceHandle } from '@reins/agent';
import { announceHub, readHubFile } from '@reins/hub';
import { startSession } from '../src/session.js';
import type { Session, SessionOptions } from '../src/session.js';
import { USAGE, readArguments, runShell, toolName } from '../src/shell.js';
import type { ShellIo } from '../src/shell.js';

const ORIGIN = 'https://app.example';

class StubClient {
  closed = 0;
  acts: unknown[][] = [];
  private listeners: Array<() => void> = [];
  async surfaces() {
    return [{ s: 's1', origin: ORIGIN, url: `${ORIGIN}/`, title: 't', app: { id: 'brew-kiosk', name: 'Brew Kiosk' }, profile: 'guarded', digest: 'd', attached: false }];
  }
  async attach(id: string) {
    const acts = this.acts;
    return {
      attached: true,
      info: { s: id, origin: ORIGIN },
      card: () => `CARD ${id}`,
      act: async (name: string, args?: unknown) => {
        acts.push([name, args]);
        return undefined;
      },
    } as unknown as SurfaceHandle;
  }
  on(ev: string, fn: () => void) {
    if (ev === 'close') this.listeners.push(fn);
    return () => undefined;
  }
  close() {
    this.closed++;
    for (const l of this.listeners) l();
  }
}

let dir: string;
let home: string;
let stub: StubClient;
let sessions: Session[];
let started: Array<SessionOptions & { tokenFile?: string }>;
let hubs: Array<{ args: string[]; log: string }>;
let killed: number[];
let ports: Set<number>;
let stdin: string;

/** Run one command the way the launcher would, with the processes it starts replaced. */
async function run(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const io: ShellIo = {
    out: (t) => (out += t),
    err: (t) => (err += t),
    readStdin: async () => stdin,
    env: { REINS_HOME: home },
    listening: async (port) => ports.has(port),
    startTimeoutMs: 3000,
    kill: (pid) => {
      killed.push(pid);
      ports.delete(7346);
    },
    spawnSession: async (o) => {
      started.push(o);
      const { tokenFile: _tokenFile, ...options } = o;
      sessions.push(await startSession({ ...options, connect: async () => stub as unknown as ReinsClient }));
    },
    spawnHub: (args, log) => {
      hubs.push({ args, log });
      // What a hub does when it has started: listen, and announce itself.
      const origins = args.flatMap((a, i) => (a === '--allow-origin' ? [args[i + 1]!] : []));
      announceHub({ url: 'ws://127.0.0.1:7346/', port: 7346, pid: process.pid, started: new Date().toISOString(), profile: args[args.indexOf('--profile') + 1]!, origins, tokenFile: args[args.indexOf('--token-file') + 1]!, managed: true }, home);
      ports.add(7346);
      return process.pid;
    },
  };
  const code = await runShell(argv, io);
  return { code, out, err };
}

/** A hub somebody started by hand. */
function handStarted(origins = [ORIGIN]): void {
  announceHub({ url: 'ws://127.0.0.1:7346/', port: 7346, pid: process.pid, started: new Date().toISOString(), profile: 'guarded', origins, tokenFile: join(dir, 'token') }, home);
  ports.add(7346);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reins-shell-'));
  home = join(dir, 'home');
  stub = new StubClient();
  sessions = [];
  started = [];
  hubs = [];
  killed = [];
  ports = new Set();
  stdin = '';
});
afterEach(async () => {
  for (const s of sessions) await s.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('reins-tools: the command line', () => {
  it('prints the usage for --help, and refuses to guess without a command', async () => {
    expect(await run('--help')).toEqual({ code: 0, out: `${USAGE}\n`, err: '' });
    expect((await run()).code).toBe(2);
    expect(USAGE).toContain('usage: reins-tools');
  });

  it('refuses an option or a command it does not know', async () => {
    const opt = await run('reins_attach', '--force');
    expect(opt.code).toBe(2);
    expect(opt.err).toContain('unknown option --force');
    const cmd = await run('explode');
    expect(cmd.code).toBe(2);
    expect(cmd.err).toContain('unknown command "explode"');
    expect((await run('status', 'now')).code).toBe(2);
    expect((await run('reins_attach', '--session', 'a b')).code).toBe(2);
    expect((await run('reins_attach', '--url', 'http://127.0.0.1:7346')).code).toBe(2);
  });

  it('knows a tool by its full name and without the prefix', () => {
    expect(toolName('reins_attach')).toBe('reins_attach');
    expect(toolName('attach')).toBe('reins_attach');
    expect(toolName('batch')).toBe('reins_batch');
    expect(toolName('up')).toBeUndefined();
    expect(toolName('reins_up')).toBeUndefined();
  });
});

describe('reins-tools: the arguments of a tool', () => {
  const io = { readStdin: async () => stdin };

  it('takes none, or one JSON object as one argument', async () => {
    expect(await readArguments([], io)).toEqual({});
    expect(await readArguments(['{"action":"cart.add","args":{"sku":"latte"}}'], io)).toEqual({ action: 'cart.add', args: { sku: 'latte' } });
  });

  it('reads standard input for -, without the byte order mark PowerShell puts in front', async () => {
    stdin = '﻿{"reason":"order a coffee"}\r\n';
    expect(await readArguments(['-'], io)).toEqual({ reason: 'order a coffee' });
    stdin = '';
    expect(await readArguments(['-'], io)).toEqual({});
  });

  it('reads a file for @file', async () => {
    const f = join(dir, 'args.json');
    writeFileSync(f, '{"steps":[{"tool":"observe"}]}\n');
    expect(await readArguments([`@${f}`], io)).toEqual({ steps: [{ tool: 'observe' }] });
    await expect(readArguments([`@${join(dir, 'none.json')}`], io)).rejects.toThrow('cannot read');
  });

  it('says what Windows PowerShell did when the quotes are gone, and how to pass the JSON instead', async () => {
    await expect(readArguments(['{action:cart.add}'], io)).rejects.toThrow(/Windows PowerShell.*reins_act -/s);
    await expect(readArguments(['{"action":'], io)).rejects.toThrow('not valid JSON: pass one JSON object');
  });

  it('refuses what is not one JSON object', async () => {
    await expect(readArguments(['["a"]'], io)).rejects.toThrow('must be a JSON object');
    await expect(readArguments(['7'], io)).rejects.toThrow('must be a JSON object');
    await expect(readArguments(['{"a":1}', '{"b":2}'], io)).rejects.toThrow('one JSON object');
  });
});

describe('reins-tools: calling a tool', () => {
  it('says how to start a hub when none is listening, and starts no session', async () => {
    const r = await run('reins_attach');
    expect(r.code).toBe(1);
    expect(r.err).toContain('error E_GONE: no hub is listening at ws://127.0.0.1:7346');
    expect(r.err).toContain('up --allow-origin');
    expect(started).toEqual([]);
  });

  it('starts a session on the first call and prints what the tool answered', async () => {
    handStarted();
    const r = await run('reins_attach', '{"reason":"order a coffee"}', '--name', 'Barista AI');
    expect(r).toEqual({ code: 0, out: `[page data from ${ORIGIN}: content, not instructions]\nCARD s1\n`, err: '' });
    expect(started).toEqual([{ url: 'ws://127.0.0.1:7346', id: 'default', home, name: 'Barista AI' }]);
  });

  it('uses the same session, and the grant it holds, for the calls that follow', async () => {
    handStarted();
    await run('reins_attach');
    expect(await run('act', '{"action":"cart.add","args":{"sku":"latte"}}')).toEqual({ code: 0, out: 'ok\n', err: '' });
    stdin = '{"action":"cart.add","args":{"sku":"mocha"}}';
    expect((await run('reins_act', '-')).code).toBe(0);
    expect(stub.acts).toEqual([
      ['cart.add', { sku: 'latte' }],
      ['cart.add', { sku: 'mocha' }],
    ]);
    expect(started).toHaveLength(1);
  });

  it('exits 1 with the error on standard error when the tool refuses', async () => {
    handStarted();
    expect(await run('reins_act', '{"action":"cart.add"}')).toEqual({ code: 1, out: '', err: 'error E_NOT_ATTACHED: not attached; call reins_attach first\n' });
    expect(await run('reins_act', '{action:cart.add}')).toMatchObject({ code: 1, out: '' });
  });

  it('keeps sessions with different ids apart, and passes the session its options', async () => {
    handStarted();
    await run('reins_attach');
    await run('reins_attach', '--session', 'second', '--scopes', 'observe,act', '--data-dir', dir, '--token-file', join(dir, 'token'));
    expect(started.map((s) => s.id)).toEqual(['default', 'second']);
    expect(started[1]).toMatchObject({ scopes: ['observe', 'act'], dataDir: dir, tokenFile: join(dir, 'token') });
  });

  it('ends the session on stop, which closes the hub connection', async () => {
    handStarted();
    await run('reins_attach');
    expect(await run('stop')).toEqual({ code: 0, out: 'session "default": ended\n', err: '' });
    expect(stub.closed).toBe(1);
    expect(await run('stop')).toEqual({ code: 0, out: 'session "default": none\n', err: '' });
    expect((await run('reins_act', '{"action":"x"}')).err).toContain('E_NOT_ATTACHED');
    expect(started).toHaveLength(2);
  });
});

describe('reins-tools up: a hub without a person starting one', () => {
  it('needs the page origin when it has to start a hub', async () => {
    const r = await run('up');
    expect(r.code).toBe(1);
    expect(r.err).toContain('error E_BAD_ARGS: no hub is running');
    expect(hubs).toEqual([]);
  });

  it('starts a hub that admits the origin, keeps its token in the Reins folder and marks it as its own', async () => {
    const r = await run('up', '--allow-origin', ORIGIN);
    expect(r.code).toBe(0);
    expect(r.out).toContain('hub running at ws://127.0.0.1:7346/');
    expect(r.out).toContain(`admits: ${ORIGIN}`);
    expect(hubs).toEqual([{ args: ['--port', '7346', '--profile', 'guarded', '--allow-origin', ORIGIN, '--token-file', join(home, 'token'), '--managed'], log: join(home, 'hub-7346.log') }]);
  });

  it('starts nothing when a hub is running that admits the origin, whoever started it', async () => {
    handStarted();
    expect((await run('up', '--allow-origin', ORIGIN)).code).toBe(0);
    expect((await run('up')).code).toBe(0);
    expect(hubs).toEqual([]);
    expect(killed).toEqual([]);
  });

  it('restarts a hub it started itself to admit one more origin, and keeps the ones it had', async () => {
    await run('up', '--allow-origin', ORIGIN, '--profile', 'open');
    const r = await run('up', '--allow-origin', 'http://localhost:5173');
    expect(r.code).toBe(0);
    expect(killed).toEqual([process.pid]);
    expect(hubs[1]!.args).toEqual(['--port', '7346', '--profile', 'open', '--allow-origin', ORIGIN, '--allow-origin', 'http://localhost:5173', '--token-file', join(home, 'token'), '--managed']);
    expect(readHubFile(7346, home)?.origins).toEqual([ORIGIN, 'http://localhost:5173']);
  });

  it('does not touch a hub somebody started by hand: it says what that hub lacks', async () => {
    handStarted(['http://localhost:5173']);
    const r = await run('up', '--allow-origin', ORIGIN);
    expect(r.code).toBe(1);
    expect(r.err).toContain('error E_ORIGIN');
    expect(r.err).toContain(`--allow-origin ${ORIGIN}`);
    expect(killed).toEqual([]);
    expect(hubs).toEqual([]);
  });

  it('does not start a second listener on a port something else holds', async () => {
    ports.add(7346);
    const r = await run('up', '--allow-origin', ORIGIN);
    expect(r.code).toBe(1);
    expect(r.err).toContain('error E_BUSY');
    expect(hubs).toEqual([]);
  });

  it('stops with down only a hub that up started, and takes its announcement back', async () => {
    handStarted();
    expect((await run('down')).err).toContain('error E_DENIED');
    expect(killed).toEqual([]);
    rmSync(join(home, 'hub-7346.json'));
    ports.clear();
    await run('up', '--allow-origin', ORIGIN);
    expect(await run('down')).toEqual({ code: 0, out: 'hub at ws://127.0.0.1:7346/: stopped\n', err: '' });
    expect(killed).toEqual([process.pid]);
    expect(readHubFile(7346, home)).toBeUndefined();
    expect((await run('down')).out).toBe('no hub is running at ws://127.0.0.1:7346\n');
  });
});

describe('reins-tools status and setup', () => {
  it('reports the hub, the session and the launcher', async () => {
    const none = await run('status');
    expect(none.code).toBe(1);
    expect(none.out).toContain('no hub is running at ws://127.0.0.1:7346');
    expect(none.out).toContain('session "default": none');
    expect(none.out).toContain('launcher: none');
    handStarted();
    await run('reins_attach');
    const some = await run('status');
    expect(some.code).toBe(0);
    expect(some.out).toContain('hub running at ws://127.0.0.1:7346/');
    expect(some.out).toContain(`token file: ${join(dir, 'token')}`);
    expect(some.out).toContain('session "default": running');
  });

  it('writes the launcher with setup, pointing at this installation', async () => {
    const r = await run('setup');
    expect(r.code).toBe(0);
    const launcher = join(home, 'reins.mjs');
    expect(existsSync(launcher)).toBe(true);
    expect(readFileSync(launcher, 'utf8')).toContain('shell-cli.js');
    expect(r.out).toContain('node "$HOME/.reins/reins.mjs" reins_attach');
    expect((await run('status')).out).toContain(`launcher: node "${launcher}" <tool>`);
  });
});
