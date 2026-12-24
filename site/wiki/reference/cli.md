---
title: "CLI: reins-hub, reins, reins-mcp, reins-tools, reins-electron, reins-tab"
nav: CLI
description: The commands the package installs, with the help text each prints. The hub, the agent command, the MCP adapter, the shell tools, the command that adopts an Electron app and the one for any browser tab.
order: 60
---

## Running them

The package installs {{fact name="commands"}} commands. Run them as `npx --no -- <command>` in the project that installed the package:

```bash
npx --no -- reins-hub --profile guarded --allow-origin http://localhost:5173
```

The package is not on the npm registry, and `reins-mcp` there is the name of an unrelated package: in a folder that does not have this one, a plain `npx reins-mcp` offers to install that package instead, and installs it without asking when there is no terminal. With `--no`, npx runs what is installed or stops. The `--` has to follow it: without it npx keeps the options written after the command name for itself.

The help texts below are printed by the commands themselves when this site is built.

## reins-hub

The loopback WebSocket hub.

<!-- @cli name="reins-hub" -->

- **Profiles and origins.** `guarded` and `kiosk` need at least one `--allow-origin`, `--allow-extension` or `--allow-paste`. `open` admits `http://localhost:*` and `http://127.0.0.1:*` when none is given. An origin entry is an exact origin, `scheme://host:*` for any port, or `*`.
- **Tabs that were not built for Reins.** `--allow-extension <id>` takes the tabs that browser extension hands over, and `--allow-paste` takes pages that carry a pass from `reins-tab`. See [Any tab](../guides/any-tab.md).
- **The token.** With no agent configured the hub creates one credential (`kid` `default`) and writes the secret to the token file, by default `.reins/token`. The hub prints file paths, never secrets.
- **Secret files.** A secret file that does not exist is created with a random key. An existing one is refused on POSIX if group or others have any permission on it, and restricted again at start on Windows. A failure to restrict stops the hub.
- **Surface keys.** `--surface-key <appId>=<path>` once per app; `--require-key` refuses every surface without one. See [Surface keys](../guides/surface-keys.md).
- **The audit log.** `--audit <path>` writes one JSON record per line and keeps the chain's head in `<path>.head`. `--audit-key-file` keys the chain. See [The audit log](../concepts/audit-log.md).
- **A credential each.** `--agent <kid>=<path>` adds a credential with that `kid` whose key is in that file, created like any secret file when it is missing. With it and without `--token-file` there is no credential `default`: an agent names its own with `--kid`.
- **`--no-surface-sockets`** makes the socket take agents only, for a hub whose pages are all linked in-process, as in an Electron app's main process.
- **Origins that many pages share.** The hub warns at start when its socket admits `file://` or `null` without requiring a surface key.
- **`--config hub.json`** holds what flags cannot say: agent credentials with caps, a whole policy object, limits and capacities. A malformed configuration stops the hub with "invalid configuration ...".
- **The Reins folder.** Once it listens, the hub announces itself in `~/.reins` and writes the launcher there. `--no-announce` writes neither.

It exits with code 2 on a bad command line or a configuration it refuses.

## reins

The agent command: one request per run.

<!-- @cli name="reins" -->

Each run connects, attaches with the one scope the command needs, does its work and detaches. `surfaces` does not attach. `--kid` names the credential to authenticate as. The command prints text from a page or the hub with every control character other than tab and line feed escaped as `\xNN`, so page content cannot drive your terminal.

A target is a handle, a semantic id such as `#menu.latte`, or for `move` a point written `x,y`.

## reins-mcp

The stdio MCP adapter.

<!-- @cli name="reins-mcp" -->

It is started by an agent harness, not by hand. See [Use it from Claude Code and other MCP harnesses](../start/mcp.md).

## reins-tools

The same {{fact name="mcpTools"}} tools as commands, for an agent that has a shell and no MCP registration, and the commands that make a machine ready.

<!-- @cli name="reins-tools" -->

The launcher in the Reins folder runs this command: `node "$HOME/.reins/reins.mjs" <tool>` is `reins-tools <tool>` of the installation that wrote the launcher. Exit code 0 with the tool's text on standard output; 1 with the error text on standard error; 2 for a command line that is not understood. See [Shell tools with nothing registered](../start/shell-tools.md).

`chat-serve` answers the person's chat messages with a program: one run of the command for each message, the message on standard input, no shell. Whoever types in the page's Chat tab decides what the command is given, and the command runs as you: read [Serve chat from any command-line agent](/integrations/chat-serve/README.md) first.

## reins-electron

Loads the driver into the pages of an Electron app that was not built for Reins, through the app's debugging connection.

<!-- @cli name="reins-electron" -->

Whoever holds a debugging connection controls the app completely, and an agent that is allowed to attach to an adopted app can press anything in its window. See [Adopt an Electron app](../guides/adopting-an-electron-app.md).

## reins-tab

Prints what puts the driver into a browser tab that was not built for Reins: where the browser extension is, the code to paste into a tab's console, and a short loader that fetches that code from a URL.

<!-- @cli name="reins-tab" -->

What the command prints for a pipe (the code, the loader, a folder) goes to standard output alone; everything it says about it goes to standard error. An agent that is allowed to attach to such a tab can press anything in it. See [Any tab](../guides/any-tab.md).

## Environment

| Variable | Used by | Meaning |
|---|---|---|
| `REINS_TOKEN` | the agent SDK and everything built on it | The agent's key itself. |
| `REINS_TOKEN_FILE` | the same | A file that holds the key. |
| `REINS_HOME` | the hub, the SDK, the shell tools | The Reins folder, in place of `.reins` in the home folder. |

## In a checkout of the repository

The repository's `package.json` has scripts for the demo: `npm run demo:hub` (a hub with the open profile, a surface key for the demo app and a keyed audit log under `.reins/`), `npm run demo` (the demo page) and `npm run demo:agent` (the scripted agent). See the [Quickstart](../start/quickstart.md). Two examples run in one tab without a hub: `npm run demo:webmcp` ([WebMCP tools](../guides/webmcp.md#try-it)) and `npm run demo:safeguards` ([Safeguards](../guides/safeguards.md#try-it)).
