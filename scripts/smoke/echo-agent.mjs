// A stand-in for a command-line agent, for `reins-tools chat-serve --exec`: no model.
// It gets one chat message on standard input, as any such command does, and prints one
// line, which chat-serve posts as the reply. Used by scripts/smoke-electron.mjs in the
// place where the guide in docs/ELECTRON.md names `hermes chat --query-file - -Q`.
let text = '';
for await (const chunk of process.stdin) text += chunk;
let origin = 'the page';
try {
  origin = JSON.parse(process.env.REINS_CHAT_CONTEXT ?? '{}').origin ?? origin;
} catch {
  // no context: say so in the answer's own words
}
process.stdout.write(`Stand-in agent here. I read ${text.trim().length} characters from ${origin}.\n`);
