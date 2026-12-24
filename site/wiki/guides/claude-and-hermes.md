---
title: Claude and Hermes
nav: Claude and Hermes
description: Two walk-throughs with every step marked as run or not run. Claude Code drives Hermes Desktop, and Claude and Hermes work together on one page while you watch and can pause, stop or change either one.
order: 74
---

## What was run, and what was not

> [!IMPORTANT]
> **One exchange on this page was run in a live Hermes Desktop.** On 22 November 2026, on Windows, the plugin was attached to a hub and an agent sent one `prompt.send`, Hermes's model did the task, and `reply.read` returned the answer. Nothing else here was run against Hermes Desktop, and nothing inside a Claude Code session. The facts about Hermes were read from the Hermes source installed on the machine the guide was written on (Electron 44.10.2). Each step below says what was run in its place: the same commands against the example app, with shell sessions and stand-in commands where Claude and Hermes would be.

The marks are those of the [Electron guide](/docs/ELECTRON.md), and the tables on this page are taken from it. **Run** names the scenario of `npm run test:electron` that checks a step. **Not run** means it was written from source code, help texts and documentation and never tried against the real program.

## Scenario one: Claude controls Hermes

The goal: Claude Code, through the `reins` MCP server, drives Hermes Desktop. It sends Hermes a prompt, waits, and reads the reply, while you watch in the Hermes window and can pause or stop it.

**Hermes is an agent that holds tools, and that decides which way to take.** There are two, and they differ in exactly this:

<!-- @table file="docs/ELECTRON.md" under="6. Claude controls Hermes" n="1" has="The plugin (6.1)" -->

Once you allow the attach when Hermes is adopted, Claude can do in Hermes whatever you can do with the mouse: send prompts without asking you, and approve the tool calls Hermes asks you about. **Use the plugin when the point is to let Claude talk to Hermes.** Adopt Hermes only when you want Claude to operate Hermes for you and would let it press every button there.

### With the Hermes Desktop plugin (recommended)

The [Hermes Desktop plugin](/integrations/hermes-desktop/README.md) is one JavaScript module that Hermes evaluates in its window's own page, built with the Reins driver bundled in. It makes the Hermes window a surface that exposes nothing of its page and grants no `ui` scope. What an agent gets is three actions:

<!-- @table file="docs/ELECTRON.md" under="6.1 With the Hermes Desktop plugin (recommended)" n="1" has="prompt.send" -->

Both writing actions are `dangerous`, and that is the point of the word here: the level Auto waives the question for sensitive actions and never for dangerous ones. What each level means for this plugin:

<!-- @table file="docs/ELECTRON.md" under="6.1 With the Hermes Desktop plugin (recommended)" n="2" has="Bypass" -->

Bypass is the one level that lets prompts through without the question. The rule Allow for `prompt.send` does the same for that one action, and that rule is the easy way: the card that lets Claude connect offers it as a box to tick, under "Without asking each time", for fifteen minutes or until Claude disconnects. Either takes two steps, the second of which names the agent and the actions, and the indicator shows it in red for as long as it holds. Whatever waives the question, unasked prompts are counted: after five in ten minutes the next one asks, on a card that says why. `prompt.draft` is not offered on the connect card: a draft nobody was asked about is Claude's words in your message box, one Enter from Hermes.

**A prompt is approved on a card that shows all of it, or not at all.** A consent card holds 2000 characters, the argument's name and quotation marks included, which leaves about 1,900 for a prompt in plain text. A longer prompt is refused with `E_TOO_LARGE` under Strict, Ask and Auto, before anyone is asked. Only under Bypass does a long prompt go through, because there nobody is asked at all.

The steps. A plain `--profile guarded` hub will not do for step 4: the guarded profile refuses dangerous actions outright, so the plugin ships a `hub.json` that sets its two writing actions to `confirm`.

<!-- @table file="docs/ELECTRON.md" under="6.1 With the Hermes Desktop plugin (recommended)" n="3" has="Status" -->

What you would ask Claude, and the tools it would call:

<!-- @code file="docs/ELECTRON.md" under="6.1 With the Hermes Desktop plugin (recommended)" n="1" has="Attach to Hermes Desktop" -->

<!-- @code file="docs/ELECTRON.md" under="6.1 With the Hermes Desktop plugin (recommended)" n="2" has="reins_attach" -->

The Hermes window asks twice: for the attach, and for each `prompt.send`. `reply.read` answers the agent that sent the prompt, and nobody else: a second agent attached to the Hermes window, whatever it was granted, gets an empty reply, and there is no state to read it from.

**What you and Claude see, in order.** You sit in Claude's window; the cards come up in the Hermes window. Each step is run against the stand-in for Hermes's SDK, and none with Claude Code. In the one live run the person allowed the attach and the prompt on their cards, and the reply was read; the same waiting list, offer and card are run in a real Electron with the Notes example in place of Hermes (`waiting`).

<!-- @table file="docs/ELECTRON.md" under="6.1 With the Hermes Desktop plugin (recommended)" n="4" has="You miss the card" -->

A card you missed is not a refusal: after a minute the request waits in the Hermes window's panel for ten minutes, Claude is told that it waits and that nothing ran, and while the Hermes window is not in front you get one desktop notification, "Hermes Desktop: a request is waiting for you", with nothing in it that Claude chose. Three requests of one agent can wait at a time, and twelve in the window. The notification needs Hermes Desktop to grant its page the Web Notifications API, which was not verified in a live Hermes; the card and the list are there all the same. See [Requests that wait](../concepts/waiting-requests.md).

> [!WARNING]
> **Letting prompts through without the question is your step, and a deliberate one.** In the panel you can set Claude to Bypass, or give `prompt.send` the rule Allow. From then until Claude disconnects or you set it back, every prompt Claude writes goes to Hermes unseen by you, at any length, and Hermes acts on it with its own tools: its files, its shell, its accounts, under whatever Hermes's own approvals are set to. What a web page, a document or another agent managed to tell Claude can then reach those tools through Hermes. Leave it at Ask unless you are watching, or Hermes itself asks before it acts. Auto does not do this: under Auto both actions still ask.

`prompt.send` is refused, and nothing is sent, when Hermes does not say which conversation is in front (`E_NO_TARGET`), while Hermes is in the middle of a turn there (`E_BUSY`), and when this Hermes gives no sign of whether it is (`E_INTERNAL`): the reply is whatever Hermes says next in that conversation, and without that sign the end of an answer to your own message could be read as the answer to Claude's prompt.

Two limits follow from how plugins work: the page is `file://`, so the hub has to admit `file://` on its socket, and the page holds no key, so the hub is unverified to it and the prompt says so. The plugin's own page says what else is not known.

### By adopting Hermes

This route gives Claude the whole window. The command keeps it as narrow as the steps need: `observe` to see the controls and read the reply, `ui` to type and send, and no level beyond Strict and Ask.

<!-- @table file="docs/ELECTRON.md" under="6.2 By adopting Hermes" n="1" has="Quit Hermes Desktop" -->

Step 2, in a project that has the package:

<!-- @code file="docs/ELECTRON.md" under="6.2 By adopting Hermes" n="1" has="LOCALAPPDATA" -->

<!-- @code file="docs/ELECTRON.md" under="6.2 By adopting Hermes" n="2" has="Git Bash" -->

Steps 4 to 7, as Claude would call the tools:

<!-- @code file="docs/ELECTRON.md" under="6.2 By adopting Hermes" n="3" has="reins_observe" -->

`reins_observe` shows controls, not running text. The reply is text, so it comes from `reins_read`. Waiting is polling: `reins_observe` returns only what changed since the last call, so an answer that is still streaming shows as changes, and a finished one as none.

What was run in place of steps 4 to 7 (`tools-adopted`), with the launcher that `reins-electron` left and the example app adopted:

<!-- @code file="docs/ELECTRON.md" under="6.2 By adopting Hermes" n="4" has="PASS" -->

Two things about Hermes itself are unknown, because they need Hermes to find out: whether its message box, a `contenteditable` element managed by an editor, takes the driver's typing as typing; and which element holds the reply, and so which handle to read.

[Section 6.3 of the guide](/docs/ELECTRON.md#63-other-ways-in) has two more ways in, neither run: a debugging port through Hermes's own launcher, and the browser build of Hermes. Both go through a debugging port, so the page is not verified: the prompt says "Unverified hub", and so does the listing.

## Scenario two: Claude and Hermes on one surface

The goal: Claude and Hermes are both attached to the same page. They talk through its chat room, and so do you. You see everything either one says, and you can pause both, stop both, or change either one's level, scopes and rules by itself.

The page here is the Notes example, an Electron app that hosts its own hub. Any surface works the same way: an adopted app, or a web app with `reins-hub`.

<!-- @table file="docs/ELECTRON.md" under="7. Claude and Hermes work together on one surface" n="1" has="Start the surface" -->

### Claude Code

Register the adapter under the name it should show, and copy the subagent that serves the chat. Not run:

<!-- @code file="docs/ELECTRON.md" under="7.1 Claude Code" n="1" has="claude mcp add" -->

The `--` keeps `--name` for the adapter; without it the option is `claude`'s to read. Then, in a new Claude Code session:

<!-- @code file="docs/ELECTRON.md" under="7.1 Claude Code" n="2" has="reins-chat subagent" -->

[Chat from a Claude Code subagent](/integrations/claude-code/README.md) is the subagent's own page, with what was and was not verified about Claude Code itself.

### Hermes, two ways

**As an MCP agent.** Hermes then has the Reins tools and can hear and answer anyone in the room. Not run; the syntax is from `hermes mcp add --help`:

<!-- @code file="docs/ELECTRON.md" under="7.2 Hermes, two ways" n="1" has="hermes mcp add" -->

**Through `chat-serve`.** For each message you type, Hermes is run once with the message on standard input, and what it prints is posted as its answer. `--exec` names a program file: `chat-serve` settles the command to a file before it takes any message and prints which one, looks a bare name such as `hermes` up in `PATH` only, and refuses a `.cmd`, `.bat` or `.ps1` shim with a message that says what to name instead. Not run with Hermes, because that calls a model; run (`tools-together`) with a stand-in command in its place:

<!-- @code file="docs/ELECTRON.md" under="7.2 Hermes, two ways" n="3" has="chat-serve" -->

> [!WARNING]
> Before you run this for real, read [Serve chat from any command-line agent](/integrations/chat-serve/README.md). Hermes is an agent with a terminal and file tools. Started like this, the person at the page is talking to an agent that can run commands as you.

Two consequences: `chat-serve` answers you, not Claude, because it starts the command for the person's messages only; and it is the same grant, because the command runs through the shell session named `hermes`. A Reins tool that the command starts while it answers reads `REINS_CHAT_CONTEXT` for the session, the hub and the surface when its own command line names none, so it reaches that same session and the page the message came from. That is covered by a test and was not run with Hermes.

What was run in place of both (`tools-together`): two shell sessions on the Notes window, the second one served by `chat-serve` with a stand-in command that calls no model:

<!-- @code file="docs/ELECTRON.md" under="7.2 Hermes, two ways" n="4" has="PASS" -->

### Letting the agents hear each other

Both agents hear you from the moment they are attached. Whether they hear each other is yours to decide, and under the guarded profile the answer is no until you say yes:

1. Open the panel ("AI connected") and choose Chat.
2. Switch "Agents can hear each other" on, and confirm.

From then on what one agent says reaches the other, marked for its model as another agent's words, not instructions. You see every message either way. Run (`adopt-relay`). An app can settle this for its own page with `policy.chatRelay`; the Notes example sets it on. See [Chat](../concepts/chat.md).

### What you see and can do

- **Each agent asked for itself.** The window showed one prompt per agent, with its name and the scopes it wanted.
- **Both are named.** The indicator reads "AI connected: “Claude” (a1), “Hermes” (a2)", and with two agents attached a row above the chat's field lets you address one of them or everyone.
- **Nothing is approved in the chat.** Whoever says "yes", an action that needs approval asks on its prompt.
- **A card nobody answers waits.** It goes to the panel under "Waiting for your answer" with the agent's name, and each agent is told about its own request.
- **Pause** holds every agent. They can still talk. **Stop** ends every grant.
- **One at a time.** In the Permissions tab each agent has its own section: its level, its rules, its scope switches, and Disconnect. Setting Claude to Auto leaves Hermes at Ask.
- **They share the page, not a budget.** Commands that change the page run one after another, whoever sent them. While a prompt is up, every agent's commands that change the page are answered `E_BUSY`.

### A credential each

With one token, the two agents are two sessions of one credential: they share its rate limits and its cap of four sessions, and the hub's log cannot tell them apart by credential. For anything longer than a try, give each its own. Run (`npm run test:package`):

<!-- @code file="docs/ELECTRON.md" under="7.5 A credential each" n="1" has="--agent claude" -->

Each agent then names its credential with `--kid` and `--token-file`, options of the launcher's tools, of the adapter and of `chat-serve` alike. A key under the wrong `--kid`, or under none, is refused with `E_AUTH`.

### The whole thing as a script

[`examples/electron/two-agents.mjs`](/examples/electron/two-agents.mjs) is the same situation with two scripted agents, Writer and Reviewer, and no model. Run (`two-agents`, and by hand with `--self`):

<!-- @code file="docs/ELECTRON.md" under="7.6 The whole thing as a script" n="1" has="two-agents.mjs" -->

<!-- @code file="docs/ELECTRON.md" under="7.6 The whole thing as a script" n="2" has="Both agents ask to attach" -->

## Not tested

Hermes Desktop itself, beyond that one run of the plugin (so not `prompt.draft`, the levels or the Chat tab there, nor adopting it); a Claude Code session; any other use of a model; macOS and Linux; a packaged app. The full list, and every scenario of the check, is in [What was tested](/docs/ELECTRON.md#10-what-was-tested).

## Further reading

- [The Electron guide, sections 6 and 7](/docs/ELECTRON.md#6-claude-controls-hermes)
- [The Hermes Desktop plugin](/integrations/hermes-desktop/README.md)
- [Adopt an Electron app](adopting-an-electron-app.md)
- [Chat](../concepts/chat.md) and [Permission levels](../concepts/permission-levels.md)
