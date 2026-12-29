#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { SCOPES } from '@reins/core';
import type { Scope } from '@reins/core';
import type { ReinsClient } from '@reins/agent';
import { connect } from '@reins/agent';
import { TOOLS, createReinsMcpServer, parseTools } from './index.js';
import type { ReinsMcpOptions } from './index.js';

const USAGE = `usage: reins-mcp [options]

options:
  --url <ws url>        hub URL (default ws://127.0.0.1:7346)
  --token-file <path>   file holding the key (default: the one the running hub
                        announced); give the full path, because a harness starts
                        this command in the folder its session is in
  --name <agent name>   name shown to the user (default mcp-agent)
  --kid <id>            the credential to authenticate as (default "default"); its key
                        is the one in --token-file
  --scopes <a,b,c>      scopes to request (${SCOPES.join(', ')})
  --tools <list>        tools to offer: all (default), core (surfaces, attach, observe,
                        read, act, ui, batch), or names separated by commas
                        (${TOOLS.join(', ')});
                        surfaces and attach are always on
  --no-changes          do not add what changed on the page to the reply of
                        reins_act, reins_ui and reins_batch
  --data-dir <dir>      directory reins_show may read JSON files from`;

function die(msg: string): never {
  process.stderr.write(`reins-mcp: ${msg}\n${USAGE}\n`);
  process.exit(2);
}

function parse(argv: string[]): ReinsMcpOptions {
  const o: ReinsMcpOptions = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    if (flag === '--help' || flag === '-h') {
      process.stderr.write(USAGE + '\n');
      process.exit(0);
    }
    const value = (): string => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) die(`${flag} needs a value`);
      return v;
    };
    switch (flag) {
      case '--url':
        o.url = value();
        break;
      case '--token-file':
        process.env.REINS_TOKEN_FILE = value();
        break;
      case '--name':
        o.name = value();
        break;
      case '--kid':
        o.kid = value();
        if (!/^[A-Za-z0-9._-]{1,64}$/.test(o.kid)) die('--kid is 1 to 64 letters, digits, ".", "_" or "-"');
        break;
      case '--data-dir':
        o.dataDir = value();
        break;
      case '--no-changes':
        o.changes = false;
        break;
      case '--tools': {
        const list = value();
        try {
          o.tools = parseTools(list);
        } catch (e) {
          die(`--tools: ${(e as Error).message}`);
        }
        break;
      }
      case '--scopes': {
        const list = value()
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const bad = list.find((s) => !(SCOPES as readonly string[]).includes(s));
        if (bad !== undefined) die(`unknown scope ${JSON.stringify(bad)}`);
        if (list.length === 0) die('--scopes is empty');
        o.scopes = list as Scope[];
        break;
      }
      default:
        die(`unknown option ${flag}`);
    }
  }
  return o;
}

const options = parse(process.argv.slice(2));

// Track the hub connection so shutdown can close it.
let current: ReinsClient | undefined;
options.connect = async (co) => {
  const c = await connect(co);
  current = c;
  return c;
};

const server = createReinsMcpServer(options);

let stopping = false;
function shutdown(code: number): void {
  if (stopping) return;
  stopping = true;
  try {
    current?.close();
  } catch {
    /* already closed */
  }
  void server.close().catch(() => undefined);
  setTimeout(() => process.exit(code), 50).unref();
  process.exitCode = code;
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
process.stdin.on('end', () => shutdown(0));
process.stdin.on('close', () => shutdown(0));

const transport = new StdioServerTransport();
transport.onclose = () => shutdown(0);
await server.connect(transport);
