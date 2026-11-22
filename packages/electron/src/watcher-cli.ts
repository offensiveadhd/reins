/**
 * The watcher process of `reins-electron --debug-port` (watcher.ts): started by the
 * command, detached, with a pipe on its standard input that ends when the command does.
 *
 *   node watcher-cli.js <debugging port>
 */
import { closeSync } from 'node:fs';
import { runWatcher } from './watcher.js';

runWatcher(process.argv.slice(2), {
  input: process.stdin,
  err: (text) => {
    try {
      process.stderr.write(text);
    } catch {
      // nobody is left to read it
    }
  },
  // The inherited error stream is given back, so that a reader of the command's output sees its end.
  release: () => {
    try {
      closeSync(2);
    } catch {
      // it was not open
    }
  },
}).then(
  (code) => process.exit(code),
  () => process.exit(1),
);
