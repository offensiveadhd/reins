#!/usr/bin/env node
/** All of standard input as text. */
async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(typeof c === 'string' ? Buffer.from(c) : (c as Buffer));
  return Buffer.concat(chunks).toString('utf8');
}

if (process.argv[2] === 'mcp') {
  // `reins-tools mcp [options]` is the stdio adapter of this installation. It lets a harness
  // registration name the launcher alone: no npx, no project folder, no token file.
  process.argv.splice(2, 1);
  await import('./cli.js');
} else {
  const { runShell } = await import('./shell.js');
  // A reader that stops early (`| head`) closes the pipe; that is not an error worth a stack trace.
  process.stdout.on('error', () => undefined);
  process.stderr.on('error', () => undefined);
  process.exitCode = await runShell(process.argv.slice(2), {
    out: (t) => void process.stdout.write(t),
    err: (t) => void process.stderr.write(t),
    readStdin,
  });
}
