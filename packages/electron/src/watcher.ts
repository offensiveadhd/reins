/**
 * The watcher of `reins-electron --debug-port` (Node only): a process of its own that
 * outlives the command by a few seconds and makes sure the app the command started is not
 * left running with its debugging port open, however the command ended.
 *
 * A debugging pipe needs none of this: Chromium exits when its pipe closes. A port stays
 * open, and an app left behind with an open debugging port is anybody's.
 *
 * It knows the command by the pipe on its standard input, which ends when the command is
 * gone, killed or not: no process id is watched, and none is ever ended. It knows the app
 * by its debugging port, and by what the command told it about the browser behind it
 * (`browser <json>` on standard input): that browser's id, product and user agent. The
 * process the command started may be only a starter that is long gone, and the app may
 * have started itself again as another process: the port is the same.
 *
 * A command that ends in order closes the app itself and says `done` first. The watcher
 * then lets go of the terminal it inherited, so that whoever reads the command's output
 * is not kept waiting, and looks at the port all the same, for an instance of the app
 * that comes up late.
 */
import type { Readable } from 'node:stream';
import { closePortBrowser, debugEndpoint, portBrowser, sameBrowser } from './cdp.js';
import type { PortBrowser } from './cdp.js';

/** How long the watcher goes on looking at the port after the command is gone: an app that starts itself again takes a moment to come back. */
export const LINGER_MS = 10_000;

export interface WatcherIo {
  /** Ends when the command is gone. Before that it may carry `browser <json>` lines. */
  input: Readable;
  err(text: string): void;
  lingerMs?: number;
  /** Called when the command said it ended in order: nothing more will be written to `err`. */
  release?(): void;
  /** Told what was done about each browser found. For tests. */
  seen?(what: 'closed' | 'other' | 'still', b: PortBrowser | undefined): void;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Run the watcher for the debugging port `argv[0]`. Resolves with its exit code once the port is quiet. */
export async function runWatcher(argv: string[], io: WatcherIo): Promise<number> {
  let end;
  try {
    end = debugEndpoint(argv[0] ?? '');
  } catch {
    return 2;
  }
  let known: Pick<PortBrowser, 'id' | 'product' | 'userAgent'> | undefined;
  /** The command ended in order and has said what there was to say. */
  let quiet = false;
  let rest = '';
  io.input.setEncoding('utf8');
  io.input.on('data', (chunk: string) => {
    rest += chunk;
    for (let nl = rest.indexOf('\n'); nl !== -1; nl = rest.indexOf('\n')) {
      const line = rest.slice(0, nl);
      rest = rest.slice(nl + 1);
      if (line === 'done') {
        quiet = true;
        io.release?.();
        continue;
      }
      if (!line.startsWith('browser ')) continue;
      try {
        const b = JSON.parse(line.slice(8)) as Record<string, unknown>;
        known = { id: String(b['id'] ?? ''), product: String(b['product'] ?? ''), userAgent: String(b['userAgent'] ?? '') };
      } catch {
        // not a line of the command's
      }
    }
    if (rest.length > 65_536) rest = '';
  });
  // The command is gone when its end of the pipe is: closed in order, or with the process.
  await new Promise<void>((done) => {
    io.input.once('end', done);
    io.input.once('close', done);
    io.input.once('error', () => done());
  });

  const same = (b: PortBrowser): boolean => sameBrowser(known, b);
  let still: PortBrowser | undefined;
  for (const until = Date.now() + (io.lingerMs ?? LINGER_MS); ; ) {
    const result = await closePortBrowser(end, same, 3000);
    if (result === 'still') {
      still = await portBrowser(end);
      io.seen?.('still', still);
    } else {
      still = undefined;
      if (result !== 'none') io.seen?.(result, undefined);
    }
    if (Date.now() >= until) break;
    await sleep(500);
  }
  if (still !== undefined && same(still)) {
    if (!quiet) io.err(
      `reins-electron: WARNING: the app is still running and its debugging port ${end.port} is still open, and the command that started it is gone. ` +
        'Any program on this machine can control the app through that port. End the app yourself.\n',
    );
    return 1;
  }
  return 0;
}
