#!/usr/bin/env node
/**
 * reins-tab extension [--copy-to <folder>]
 * reins-tab paste [--hub <ws url>] [--full]
 * reins-tab loader [--src <url>] [--hub <ws url>] [--tag | --bookmarklet] [--no-integrity]
 * reins-tab serve [--port 7347] [--hub <ws url>]
 */
import { runTab } from './run.js';

runTab(process.argv.slice(2), {
  out: (text) => void process.stdout.write(text),
  err: (text) => void process.stderr.write(text),
}).then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    process.stderr.write(`reins-tab: ${e instanceof Error ? e.message : 'failed'}\n`);
    process.exitCode = 1;
  },
);
