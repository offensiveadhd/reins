---
title: "Any tab: drive a page that was not built for Reins"
nav: Any tab
description: Put the driver into a browser tab from outside, with the browser extension, a pasted line or a loader. What each of the three needs, what an agent can then do, and what holds.
order: 74
---

## A tab becomes a surface

A page that was built for Reins embeds the driver and declares its actions. Every other page can be driven too: the driver is put into the tab from outside, the tab becomes a surface at your hub, and an agent can ask to attach to it. You are asked in the page first, you see the indicator while an agent is attached, and Pause, Stop, the [panel](../concepts/permission-levels.md) and the [chat](../concepts/chat.md) are there as on any other surface.

There are three ways to do it. They differ in where the driver runs and in who opens the socket to the hub:

<!-- @table file="docs/TAB.md" under="Reins in any tab" n="1" has="The socket to the hub is opened by" -->

Use the extension unless you cannot install one.

> [!NOTE]
> The [any-tab guide](/docs/TAB.md) marks every statement about a real browser. **Run** means `npm run test:tab` checks it in a real Chromium, with a real hub and a real agent. **Stand-ins** means the conformance suite checks it with the browser played by test doubles. **Not run** means it was written from the browser's documentation and never tried. This page keeps those marks.

## Read this first

> [!WARNING]
> **What an attached agent can do in such a tab is everything you can do there with the mouse and the keyboard.** The page declared no actions, so an agent works through the UI tree: it sees every control the page exposes and can press, fill and scroll any of them. One Allow at attach covers all of it. There is no second question for "Send", "Buy" or "Delete", and no permission level changes that: a level decides declared actions, and such a page declares none.

Hand a tab over for an agent only when that is what you mean. Password, card and one-time-code fields are never read and never typed into, and the panel lets you switch single scopes off for an agent.

## The extension

The extension is part of the package, as a folder a Chromium browser loads directly. It is not in a browser's store.

<!-- @code file="docs/TAB.md" under="Install it" n="1" has="reins-tab extension" -->

In the browser, open `chrome://extensions`, switch on "Developer mode", press "Load unpacked" and choose the folder the command printed. The extension asks for three permissions:

<!-- @table file="docs/TAB.md" under="Install it" n="1" has="activeTab" -->

Its window shows its id. Start a hub that takes tabs from it:

<!-- @code file="docs/TAB.md" under="Start a hub that takes its tabs" n="1" has="--allow-extension" -->

No origin has to be named. A tab the extension brings is admitted whatever site it shows, because you chose that tab in your own browser; a web page that opens a socket to the hub itself is still held to the hub's [allowlist](../concepts/roles-and-trust.md).

Then open the extension on a tab and press "Let an agent drive this tab". The window says where the tab stands:

<!-- @table file="docs/TAB.md" under="Hand a tab over" n="1" has="This tab is yours alone" -->

What the extension does, and what was run of it:

<!-- @section file="docs/TAB.md" under="What it does" has="The driver has a world of its own" -->

### Verified, or not

<!-- @section file="docs/TAB.md" under="Verified, or not" has="browser-tab" -->

See [Surface keys](surface-keys.md) for what a key proves.

## Pasted code

<!-- @section file="docs/TAB.md" under="2. Pasted code" has="reins-tab paste" -->

## A loader

A few lines fetch the same code from a URL and start it. `reins-tab serve` puts it on a loopback port and prints the loader:

<!-- @code file="docs/TAB.md" under="3. A loader: a short payload and a URL" n="1" has="reins-tab serve" -->

This site publishes the same file, as it is in the package this site was built from. The loader for that copy, pinned to its hash:

<!-- @tabloader -->

A new version of the package is a new file at the same address, and a new hash: take the loader from this page again after an upgrade, or the browser refuses the script. The same loader as one tag for a page whose HTML you can edit:

<!-- @tabloader form="tag" -->

Everything that holds for pasted code holds for a loader, and the page has to be allowed to load the script as well: under a [strict Content Security Policy](strict-csp.md) it is not fetched. The [guide](/docs/TAB.md#3-a-loader-a-short-payload-and-a-url) has the other forms and what pinning buys.

## What holds, and what does not

<!-- @section file="docs/TAB.md" under="5. Security notes" has="A hub that takes tabs takes any site you hand it" -->

## When it does not work

<!-- @table file="docs/TAB.md" under="6. Troubleshooting" n="1" has="The window says" -->

## What was tested

<!-- @section file="docs/TAB.md" under="7. What was tested" has="npm run test:tab" -->
