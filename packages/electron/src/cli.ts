#!/usr/bin/env node
/**
 * reins-electron [options] -- <electron app executable> [its arguments...]
 * reins-electron [options] --attach <port | host:port | ws url>
 */
import { runElectron } from './run.js';

runElectron(process.argv.slice(2), {
  out: (text) => void process.stdout.write(text),
  err: (text) => void process.stderr.write(text),
  // Only a terminal has a bell: nothing is written into a pipe or a file.
  bell: () => {
    if (process.stderr.isTTY) process.stderr.write('\u0007');
  },
}).then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    process.stderr.write(`reins-electron: ${e instanceof Error ? e.message : 'failed'}\n`);
    process.exitCode = 1;
  },
);
