#!/usr/bin/env node
import { ReinsError } from '@reins/core';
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
  --token-file <path>   file holding the key
  --name <agent name>   name shown to the user`;

interface Parsed {
  cmd: string | undefined;
  args: string[];
  url?: string;
  surface?: string;
  tokenFile?: string;
  name?: string;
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
  const names = list.map((s) => `${s.s} (${s.app.name}, ${s.origin})`).join('; ');
  throw new ReinsError('E_BAD_ARGS', `several surfaces, pick one with --surface: ${names}`);
}

function parseTarget(t: string): string | { x: number; y: number } {
  const m = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(t);
  return m ? { x: Number(m[1]), y: Number(m[2]) } : t;
}

async function run(p: Parsed, client: ReinsClient): Promise<string | undefined> {
  const cmd = p.cmd!;
  if (cmd === 'surfaces') return JSON.stringify(await client.surfaces(), null, 2);
  const s = await pickSurface(client, p.surface);
  const h: SurfaceHandle = await client.attach(s, { scopes: SCOPES_FOR[cmd]!, reason: `reins ${cmd}` });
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
        return JSON.stringify((await h.act(p.args[0]!, args)) ?? null);
      }
      case 'click':
        await h.click(p.args[0]!);
        return JSON.stringify({ ok: true });
      case 'type':
        await h.type(p.args[0]!, p.args.slice(1).join(' '));
        return JSON.stringify({ ok: true });
      case 'move':
        return JSON.stringify(await h.cursor.move(parseTarget(p.args[0]!)));
      case 'toast':
        await h.show.toast(p.args.join(' '));
        return JSON.stringify({ ok: true });
    }
    return undefined;
  } finally {
    await h.detach().catch(() => undefined);
  }
}

/**
 * Text from a page or a hub goes to a terminal here. Control characters other than newline and
 * tab are shown escaped, so it cannot carry terminal escape sequences.
 */
function printable(s: string): string {
  return s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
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
    client = await connect({ ...(p.url !== undefined && { url: p.url }), ...(key !== undefined && { key }), ...(p.name !== undefined && { name: p.name }) });
    const out = await run(p, client);
    if (out !== undefined) process.stdout.write(printable(out) + '\n');
    return 0;
  } catch (e) {
    const err = e instanceof ReinsError ? e : new ReinsError('E_INTERNAL', 'internal error');
    process.stderr.write(`error ${err.code}: ${printable(err.message).replace(/\n/g, ' ')}\n`);
    return 1;
  } finally {
    client?.close();
  }
}

process.exitCode = await main();
