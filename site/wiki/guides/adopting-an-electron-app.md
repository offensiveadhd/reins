---
title: Adopt an Electron app
nav: Adopt an Electron app
description: reins-electron loads the driver into an Electron app you did not build, through its debugging connection. What an attached agent can then do, how to narrow it, and what a debugging connection means.
order: 72
---

## What adopting is

`reins-electron` loads the driver into an Electron app from the outside, through the app's debugging connection. Nothing in the app is changed on disk.

<!-- @code file="docs/ELECTRON.md" under="3. Adopt an app you did not build" n="1" has="reins-electron --" -->

From then on the app is a surface like any other. In another terminal, or from an agent:

<!-- @code file="docs/ELECTRON.md" under="3. Adopt an app you did not build" n="3" has="reins_attach" -->

## Read this first

> [!WARNING]
> **What an attached agent can do in an adopted app is everything a person can do with the mouse and the keyboard in that window.** The app declared no actions, so the agent works through the UI tree: it sees every control the page exposes and can press, fill and scroll any of them. One Allow at attach covers all of it. There is no second question for "Send", "Delete" or "Approve", because to Reins those are buttons like any other. If the app is itself an agent that asks its user before it runs a tool, the attached agent can press that approval too.

Adopt an app for an agent only when that is what you mean, and narrow it when it is not: `--scopes observe,chat` adopts an app to look at and talk about, not to operate.

> [!WARNING]
> **A debugging connection is total control.** The driver's guardrails stand between the agent and the app. They do not stand between the app and the program that loaded the driver, which can do everything a person at the keyboard can: press Allow, open the panel, raise a level, switch a scope on, type in the chat as the person. Adopt only apps you would let `reins-electron` control, and use the pipe: a debugging port extends that control to every program on the machine.

## What the command does

This is the output of a run against the example app started as a foreign app, with no Reins in it. Run (`adopt-pipe`):

<!-- @code file="docs/ELECTRON.md" under="3. Adopt an app you did not build" n="2" has="debugging pipe" -->

1. It starts the app with `--remote-debugging-pipe`. The DevTools protocol then runs over two inherited pipes. No port is opened, and no other program can connect.
2. It hosts a hub (`--port`, default 7346) whose socket takes agents only, creates the agent token, announces the hub in `~/.reins` and leaves the launcher there, exactly as `reins-hub` does.
3. For every page of the app, now and later, it runs the driver in each new document, in a JavaScript world of its own. A reload, a navigation and a new window are picked up as they happen. Run (`adopt-pipe`).
4. It carries the driver's frames between the page and the hosted hub over the debugging connection. The page opens no socket, so its Content Security Policy does not matter. Run (`adopt-pipe`) with `connect-src 'none'`.

The command prints the origin of each page it adopts or declines, never a URL: paths and queries are where tokens travel.

## What an agent has there

<!-- @table file="docs/ELECTRON.md" under="3. Adopt an app you did not build" n="1" has="reins_observe" -->

The person is asked in the app's own window before an agent attaches, sees the indicator while it is attached, and can pause or stop it, open the panel, switch single scopes off and talk to the agent.

With the hub that `reins-electron` hosts, the app's own scripts cannot reach the driver or stand in for it: the driver runs in an isolated world with built-ins of its own, and the page's script shares the document with it (elements, styles, timers) and none of its code or objects. Run (`adopt-pipe`). This does not hold when the pages join a hub elsewhere without a surface key: see below.

That isolated world is the one place where Reins has a boundary against script in the page itself. In a page that embeds the driver, such script can defeat the overlay ([What script in the page can do](../concepts/human-control.md#what-script-in-the-page-can-do)). In an adopted app it cannot answer a prompt or raise a level. What it can still do: style, cover, move or remove the overlay's host element, clear timers (no wait of the driver relies on one firing), and keep the person's clicks and keys from reaching the overlay at all, which takes Pause, Stop and Deny away for as long as the script does it.

## Verified, or not

A surface is listed as `verified` when the hub knows what is at the other end of its link, and a page shows no "Unverified hub" mark when it knows its hub. For an adopted page both depend on one thing: who else can use the debugging connection.

<!-- @table file="docs/ELECTRON.md" under="3. Adopt an app you did not build" n="2" has="The app is reached through" -->

A pipe belongs to the command alone. Through a port, every program on the machine can type and press in the app and speak on the page's link, so the command vouches for nothing. `reins_surfaces` shows the difference, a consent prompt names it, and `chat-serve` refuses a page that is not verified unless it is started with `--allow-unverified`. Run (`adopt-pipe`: verified; `adopt-port`: not verified, and the prompt and the indicator say so). `--surface-key-file` is refused together with a debugging port: the key could be read out of the page through it.

## Options

<!-- @table file="docs/ELECTRON.md" under="3. Adopt an app you did not build" n="3" has="--allow-origin" -->

**Which origin, when you name none.** Without `--allow-origin` the command takes the origin from the app's own pages, and only when there is no doubt. From the first page on it listens for a second; if every page that asked in that time has the same origin, that is the one. If they have more than one, it stops, lists what it saw, and asks for `--allow-origin`. Two origins are never taken from a page and always have to be named: `null`, and that of a web site that is not on this machine. This rule is covered by unit tests and was not seen in a real Electron.

**`--match` is an origin or a URL, not a piece of text.** `--match http://127.0.0.1:9120` adopts the documents of that origin, and `--match file:///C:/app/` that folder and what lies under it. Pattern and document are both read as URLs and compared by origin and path; query and fragment take no part, so a document elsewhere does not match because its address repeats the text. A pattern that is neither an origin nor a URL is refused at start.

<!-- @cli name="reins-electron" -->

**A request that waits in an adopted app** (0.2). The waiting list is on, as under every guarded policy: a card nobody answers within a minute, the one that asks whether an agent may connect included, waits in the app's panel for ten minutes, and the agent is told that it waits. For drawing your eye there, `reins-electron` does what it can without touching the app: when a card comes up or a request starts waiting while the app's window does not have the focus, it prints one line in its own terminal, with the terminal's bell, once for each such stretch:

```text
reins-electron: a request is waiting for your answer in the app's window (a page of origin app://notes). Nothing has run. It waits there; open the window to answer
```

It does not flash the app's taskbar button, which a debugging connection has no way to do, and it does not raise the app's window or post a notification in the app's name. The line carries the page's origin and nothing an agent wrote.

## The panel in an adopted app

The adopted page has the same indicator and the same panel. **By default the panel of an adopted app offers Strict and Ask, and neither Auto nor Bypass.**

A level decides one thing: whether an action the app declared asks the person first. An adopted app declares no actions, so Auto or Bypass would let an agent do nothing it cannot do at Ask, and a red "Bypass" in the indicator would tell the person that something was unlocked when nothing was. The person who starts `reins-electron` decides: `--levels` lists what the panel offers beyond those two. Run (`adopt-levels`).

What the panel is for in an adopted app is the rest of it:

- **Scope switches.** Switch `ui` off and the agent can look, read and talk, and can no longer click or type. Run (`adopt-pipe`): with `ui` off, `reins_ui` answers `E_SCOPE`; switched back on, it works.
- **Disconnect** ends one agent's grant and leaves the others.
- **Activity** shows what each agent did, without arguments or page text.
- **Chat.** In an adopted app, chat is how the person steers: the app has no actions to name, so "add a note about milk" in the chat, carried out with `reins_observe`, `reins_ui` and `reins_read`, is the whole interface.

Both flags only ever narrow or label: the guarded profile, the consent prompt at attach, and Pause and Stop are not negotiable from the command line. See [Permission levels](../concepts/permission-levels.md).

## The app ends with the command, and the driver lives no longer than it

- **With the pipe**, an app that `reins-electron` started ends when the command ends, however it ends: Chromium exits when its debugging pipe closes. Run (`lifetime`).
- **With `--debug-port`** there is no such tie, and the process the command started need not be the app: it may be a starter that exits, and an app may start itself again. So the command goes by the port. When it ends, it closes the browser that answers there over the port, asks the port again, and says so in capitals and ends with 1 if something still answers. For a command that is killed, a small watcher process does the same. Neither ends a process by its id. Before it starts the app, the command checks that nothing answers on that port yet. Run (`lifetime`). Not covered: the watcher itself being killed in the seconds it needs, and an app that is asked to close and stays (the command then tells you). With the pipe neither can happen.
- **An app it attached to** (`--attach`) is left running, and the driver is taken out of it. On Ctrl+C the command tells every document to disconnect for good, whatever carries its frames. Run (`adopt-stop`): the surface is gone at once and does not come back.
- **A command that is killed** cannot say goodbye. Every document therefore holds a lease: the command renews it every 2 s, and a document that has not heard it for 10 s hands its driver no frame and sends none for it, asks the command once, and stops the driver for good when 5 s more pass without an answer. That is decided by the clock at the moment a frame arrives or is to leave, so it holds whether or not any timer fires: a script of the page can clear every timer of its document, the driver's world included. Run (`adopt-stop`): after a kill the page leaves the hub within the lease, also after a script in the page's own world cleared every timer id. What is not promised is the 15 s when a page keeps its own thread busy without pause.

## A debugging port

<!-- @code file="docs/ELECTRON.md" under="A debugging port" n="1" has="--attach 9222" -->

Run (`adopt-port`). Use this when you cannot start the app yourself. Know what it is: for as long as the app runs, any program on the machine that can open `127.0.0.1:9222` controls the app completely. It can read every page, run any script, press the Allow button of a Reins prompt, raise a permission level in the panel and type in the chat as you, because input sent through that port is real input to the page. `reins-electron` refuses a debugging port that is not on a loopback address, but it cannot make a loopback port private. Prefer the pipe.

That is why a page adopted through a port, with `--attach` or with `--debug-port`, is never called verified: its prompts and its indicator say "Unverified hub", the hub lists it as unverified, and `chat-serve` will not serve its chat unless you pass `--allow-unverified` and so accept that "the person" there may be any local program.

## Joining a hub that is already running

<!-- @code file="docs/ELECTRON.md" under="Joining a hub that is already running" n="1" has="--hub ws://127.0.0.1:7346" -->

The pages then connect to that hub as ordinary surfaces, next to your browser tabs, and it has to admit their origin. The hub has to be on a loopback address; any other is refused before anything is dialled. The key goes with the pipe only: with `--attach` or `--debug-port` the command refuses `--surface-key-file`, and the pages stay unverified. Where the page's Content Security Policy forbids the connection, `reins-electron` opens the socket instead, states the page's origin itself, and carries the frames over the debugging connection. Run (`adopt-hub`, `adopt-hub-open`) both ways, without a surface key.

**Join a hub with a surface key, as above.** Without one, two things are true, and the command warns at start (run, `adopt-hub`):

- The page cannot tell that hub from another program on its port, so the prompt and the indicator say "Unverified hub".
- The hub admits by origin alone, and the app's own scripts have the same origin as the page. A script of the app, or anything injected into it, can open a socket to that hub and register as the same app, next to the real driver or in place of it.

Joining with a key was not run.

## Apps that refuse, and other trouble

An app that is already running usually keeps a single instance: quit it first, the tray icon included. Some installers leave a small starter that is not the app: with the pipe, name the real executable, because a starter does not pass the pipe on; with `--debug-port` a starter that passes its arguments on works, at the price of a port. No Electron fuse turns the debugging switches off, but an app can refuse in its own code. [Section 3 of the guide](/docs/ELECTRON.md#apps-that-refuse) lists each case, and its [troubleshooting table](/docs/ELECTRON.md#9-troubleshooting) says what each message of the command means.

Not tested: store builds that run in an OS sandbox, macOS, Linux.

## Further reading

- [The Electron guide, section 3](/docs/ELECTRON.md#3-adopt-an-app-you-did-not-build) and its [security notes](/docs/ELECTRON.md#8-security-notes).
- [Claude and Hermes](claude-and-hermes.md): adopting an app that is itself an agent, and the plugin that avoids it.
- [What Reins does not protect against](/docs/SECURITY.md#what-reins-does-not-protect-against): "Whoever holds an app's debugging connection" and "An agent with `ui` in an adopted app".
- [Threats and what stops them](/docs/SECURITY.md#threats-and-what-stops-them): T60 to T65, and T75 for the timers of an adopted page.
