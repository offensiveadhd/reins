# Notes: an Electron app as a Reins surface

A small note pad, in three files that matter:

| File | Runs in | Does |
|---|---|---|
| [`main.mjs`](main.mjs) | the main process | hosts the hub, registers the window for its page, serves the page from `app://notes` |
| the package's preload (`preloadPath`) | the window's isolated world | passes the port from the main process to the page |
| [`renderer/app.js`](renderer/app.js) | the page | the app, and `createDriver({ link: await electronLink() })` |

Two more lines in those files are for a person who is working in another window while an
agent asks for something here: `attention: { app }` in `main.mjs` and
`electronAttention(driver)` in `renderer/app.js` flash the taskbar button and count on
the app's icon while a request waits and the window is not in front, without taking the
focus. And the page's policy offers `notes.publish` on the card that lets an agent
connect (`human.offer`), as a box to tick.

The guide is [docs/ELECTRON.md](../../docs/ELECTRON.md). Inside this repository the
example imports the workspace packages by their internal names (`@reins/hub`,
`@reins/electron`); an app that installed the package writes
`@offensiveadhd/reins/hub` and `@offensiveadhd/reins/electron`.

This folder is not an npm workspace of the repository, so that installing and testing the
repository never downloads Electron. Install it here, once:

```bash
npm install            # in the repository root: builds the packages the example imports
cd examples/electron
npm install            # the Electron package
npx electron --version # the first run downloads the Electron binary, about 160 MB
```

## Run it

```bash
npx electron .                 # terminal 1: the app. It prints where its hub listens.
node agent-demo.mjs            # terminal 2: a scripted agent
```

The window asks whether "Demo agent" may control the page. Allow it and watch: the agent
reads the screen, types a note and presses Add, adds another through the app's own
`note.add` action, and asks to publish. `notes.publish` is marked sensitive, so the window
asks you again. `notes.clear` is marked dangerous, and the guarded profile refuses it
without asking.

While the agent is attached, the window shows "AI connected: Demo agent". That text is a
button: it opens the panel, where you can set how much this agent asks you, switch single
scopes off, see what it did, and talk to it in the Chat tab.

The hub announced itself in your Reins folder, so any agent with a shell reaches it too:

```bash
node "$HOME/.reins/reins.mjs" reins_attach '{"reason":"tidy my notes"}'
node "$HOME/.reins/reins.mjs" reins_act '{"action":"note.add","args":{"text":"Buy milk"}}'
node "$HOME/.reins/reins.mjs" reins_read '{"state":"notes"}'
```

Things to try:

- `npx electron . --file` loads the page from `file://` instead of `app://notes`. It works
  the same; the surface's origin is `file://`.
- Reload the window (Ctrl+R). The surface goes and a new one appears: a port ends with its
  document, and the new page asks for another. A level you had set is back at Ask.
- `npx electron . --hub-port=7400` when 7346 is taken; then `node agent-demo.mjs --url ws://127.0.0.1:7400`.

## Two things `main.mjs` decides, and why

**The window is registered for one page.** `reins.allow(win, { url: PAGE })` links the
window only while it shows that URL, and `will-navigate` keeps it from going anywhere
else. Under `--file` this matters most: every local HTML file has the origin `file://`,
so the origin cannot tell Notes from an invoice the person dragged onto the window.
Without the URL, such a file would be handed the app's link and be listed at the hub as
Notes. With it, it is refused. The origin is still all a hub's allowlist can see, which
is why this app also closes its hub's socket to surfaces (`surfaceSockets: false`).

**Agents hear each other here.** Whether the agents attached to a page hear each other
in its chat is `policy.chatRelay`. Under the guarded profile that is the person's switch
in the Chat tab, off until they turn it on. Notes sets it on for its own page, in the
hub's policy in `main.mjs` and in the driver's in `renderer/app.js`, because the
two-agent demo below is a demonstration of that very conversation. An app that does not
want agents to talk to each other leaves the profile's default.

## Two agents, one window

```bash
npx electron .                 # terminal 1
node two-agents.mjs            # terminal 2: it tells you what to press and type
node two-agents.mjs --self     # or: it starts the app and plays the person too
```

Two scripted agents, Writer and Reviewer, attach to the window. No model is called. Step
by step the script shows: your message reaching both; one agent hearing the other and
answering it alone, with you seeing all of it; "yes, publish it" in the chat approving
nothing; a paused agent that can still talk; Writer set to Auto while Reviewer stays at
Ask; Reviewer's chat switched off; Reviewer disconnected alone; and Stop. With `--self`
the person is played by `scripts/smoke/electron-person.cjs`, with real mouse and keyboard
input, so you can watch the window do it.

## The same app, adopted

`--foreign` starts the app with no Reins in it: no hub, no preload, no driver. It stands
for an app somebody else wrote. `reins-electron` adopts it from the outside:

```bash
# in the repository root
node packages/electron/dist/cli.js -- examples/electron/node_modules/electron/dist/electron.exe examples/electron --foreign
node examples/electron/agent-demo.mjs
```

(On macOS and Linux the executable is elsewhere under `node_modules/electron/dist`;
`node -p "require('electron')"` in this folder prints it.)

The page keeps its Content Security Policy, which allows no connection at all, and the
agent still attaches: the driver's frames travel over the app's debugging pipe. There are
no app actions this time, so the script uses the UI tree only. That is also what the
agent may do: everything a person can do in the window with the mouse and the keyboard.
The panel is there too; it offers Strict and Ask, since Auto would change nothing in an
app without actions.

## What origin does my page have?

```bash
npx electron probe-origins.mjs
```

loads one page from a file, from a scheme registered as standard, from a scheme that is
not, from loopback http and in a sandboxed frame, and prints what each reports as its
origin and what Chromium sends as the `Origin` header of a WebSocket.

## The whole thing as a check

```bash
# in the repository root
npm run test:electron
```

runs [`scripts/smoke-electron.mjs`](../../scripts/smoke-electron.mjs): every scenario above
and more, with a person played by `scripts/smoke/electron-person.cjs`, which finds the
consent prompt and the panel through the accessibility tree and uses real mouse and
keyboard input.
