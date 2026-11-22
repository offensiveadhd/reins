#!/usr/bin/env node
import { printable } from './printable.js';
import { ReinsError, WaitingError, waitWords } from '@reins/core';
import type { Scope } from '@reins/core';
import { connect } from './client.js';
import type { ReinsClient, SurfaceHandle } from './client.js';
import { readTokenFile } from './keys.js';

const USAGE = `usage: reins <command> [options]

commands:
  surfaces                    list connected surfaces (JSON)
  card                        print the prompt card
  observe                     print the UI tree
  act <name> [json-args]      call an app action
  click <target>              click an element
  type <target> <text>        type into an element
  move <target>               move the cursor to an element (or x,y)
  toast <text>                show a toast

options:
  --url <ws url>        hub URL (default ws://127.0.0.1:7346)
  --surface <id>        surface id (default: the only surface)
  --token-file <path>   file holding the key (default: the one the running hub announced)
  --name <agent name>   name shown to the user
  --kid <id>            the credential to authenticate as (default "default"); its key
                        is the one in --token-file
  --wait <ms>           when the person puts the request off and it waits in their window,
                        wait at most this long for their answer (default: 10 minutes, or as
                        long as it waits if that is shorter)
  --no-wait             report a waiting request at once instead`;

interface Parsed {
  cmd: string | undefined;
  args: string[];
  url?: string;
  surface?: string;
  tokenFile?: string;
  name?: string;
  kid?: string;
  /** How long to wait for the person's answer to a request that waits; false: not at all. */
  wait?: number | false;
  help: boolean;
}

function bad(msg: string): never {
  throw new ReinsError('E_BAD_ARGS', msg);
}

function parse(argv: string[]): Parsed {
  const out: Parsed = { cmd: undefined, args: [], help: false };
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const opt = (name: string): string => {
      const v = argv[++i];
      if (v === undefined) bad(`${name} needs a value`);
      return v;
    };
    if (a === '--url') out.url = opt(a);
    else if (a === '--surface') out.surface = opt(a);
    else if (a === '--token-file') out.tokenFile = opt(a);
    else if (a === '--name') out.name = opt(a);
    else if (a === '--wait') {
      const ms = Number(opt(a));
      if (!Number.isInteger(ms) || ms < 0) bad('--wait takes a number of milliseconds');
      out.wait = ms;
    } else if (a === '--no-wait') out.wait = false;
    else if (a === '--kid') {
      out.kid = opt(a);
      if (!/^[A-Za-z0-9._-]{1,64}$/.test(out.kid)) bad('--kid is 1 to 64 letters, digits, ".", "_" or "-"');
    }
    else if (a === '--help' || a === '-h') out.help = true;
    else rest.push(a);
  }
  out.cmd = rest[0];
  out.args = rest.slice(1);
  return out;
}

const SCOPES_FOR: Record<string, Scope[]> = {
  card: ['observe'],
  observe: ['observe'],
  act: ['act'],
  click: ['ui'],
  type: ['ui'],
  move: ['cursor'],
  toast: ['show'],
};

function need(args: string[], n: number, usage: string): void {
  if (args.length < n) bad(`usage: reins ${usage}`);
}

async function pickSurface(client: ReinsClient, wanted: string | undefined): Promise<string> {
  const list = await client.surfaces();
  if (wanted !== undefined) {
    if (!list.some((s) => s.s === wanted)) throw new ReinsError('E_NO_SURFACE', `no surface ${wanted}`);
    return wanted;
  }
  if (list.length === 1) return list[0]!.s;
  if (list.length === 0) throw new ReinsError('E_NO_SURFACE', 'no surfaces connected');
  // What the hub knows first; the name the page chose last, and quoted, so that it cannot pass for the hub's words.
  const names = list.map((s) => `${s.s} ${s.verified === true ? 'verified' : 'unverified'} ${String(s.origin).replace(/\s+/g, '%20')} app=${json(String(s.app?.name ?? ''))}`).join('; ');
  throw new ReinsError('E_BAD_ARGS', `several surfaces, pick one with --surface: ${names}`);
}

/**
 * JSON whose lines only this program ends: the characters JSON leaves as they are although
 * a reader may take them for a line break or a terminal for a control (U+007F to U+009F,
 * U+2028, U+2029) are written as `\uXXXX` too. It parses to the same value.
 */
function json(v: unknown, indent?: number): string {
  // eslint-disable-next-line no-control-regex
  return (JSON.stringify(v, null, indent) ?? 'null').replace(/[\u007f-\u009f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function parseTarget(t: string): string | { x: number; y: number } {
  const m = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(t);
  return m ? { x: Number(m[1]), y: Number(m[2]) } : t;
}

async function run(p: Parsed, client: ReinsClient): Promise<string | undefined> {
  const cmd = p.cmd!;
  if (cmd === 'surfaces') return json(await client.surfaces(), 2);
  const s = await pickSurface(client, p.surface);
  const wait = p.wait === undefined ? {} : { wait: p.wait };
  const h: SurfaceHandle = await client.attach(s, { scopes: SCOPES_FOR[cmd]!, reason: `reins ${cmd}`, ...wait });
  try {
    switch (cmd) {
      case 'card':
        return h.card();
      case 'observe':
        return await h.observeText({ full: true });
      case 'act': {
        let args: object | undefined;
        if (p.args[1] !== undefined) {
          try {
            args = JSON.parse(p.args[1]) as object;
          } catch {
            bad('args are not valid JSON');
          }
          if (args === null || typeof args !== 'object' || Array.isArray(args)) bad('args must be a JSON object');
        }
        return json((await h.act(p.args[0]!, args, wait)) ?? null);
      }
      case 'click':
        await h.click(p.args[0]!);
        return JSON.stringify({ ok: true });
      case 'type':
        await h.type(p.args[0]!, p.args.slice(1).join(' '));
        return JSON.stringify({ ok: true });
      case 'move':
        return json(await h.cursor.move(parseTarget(p.args[0]!)));
      case 'toast':
        await h.show.toast(p.args.join(' '));
        return JSON.stringify({ ok: true });
    }
    return undefined;
  } finally {
    await h.detach().catch(() => undefined);
  }
}

async function main(): Promise<number> {
  let client: ReinsClient | undefined;
  try {
    const p = parse(process.argv.slice(2));
    if (p.help || p.cmd === undefined) {
      process.stdout.write(USAGE + '\n');
      return p.help ? 0 : 1;
    }
    switch (p.cmd) {
      case 'surfaces':
      case 'card':
      case 'observe':
        break;
      case 'act':
        need(p.args, 1, 'act <name> [json-args]');
        break;
      case 'click':
        need(p.args, 1, 'click <target>');
        break;
      case 'type':
        need(p.args, 2, 'type <target> <text>');
        break;
      case 'move':
        need(p.args, 1, 'move <target>');
        break;
      case 'toast':
        need(p.args, 1, 'toast <text>');
        break;
      default:
        bad(`unknown command ${JSON.stringify(p.cmd.slice(0, 40))}; run reins --help`);
    }
    const key = p.tokenFile !== undefined ? await readTokenFile(p.tokenFile) : undefined;
    client = await connect({ ...(p.url !== undefined && { url: p.url }), ...(key !== undefined && { key }), ...(p.name !== undefined && { name: p.name }), ...(p.kid !== undefined && { kid: p.kid }) });
    const out = await run(p, client);
    if (out !== undefined) process.stdout.write(printable(out) + '\n');
    return 0;
  } catch (e) {
    if (e instanceof WaitingError) {
      // The ticket belongs to this connection, which ends with the command: a later run asks anew.
      process.stderr.write(`error E_WAITING: the request ${e.action === undefined ? 'to connect' : `to run ${printable(e.action)}`} waits in the person's window for their answer; nothing ran. It stays there about ${waitWords(e.ms)}. This command's connection ends now, and the waiting request with it: run the command again, and let it wait for the answer (--wait <ms>, or no --no-wait).\n`);
      return 1;
    }
    const err = e instanceof ReinsError ? e : new ReinsError('E_INTERNAL', 'internal error');
    process.stderr.write(`error ${err.code}: ${printable(err.message).replace(/\n/g, ' ')}\n`);
    return 1;
  } finally {
    client?.close();
  }
}

process.exitCode = await main();
