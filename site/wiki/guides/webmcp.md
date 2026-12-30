---
title: "WebMCP tools: run them under Reins"
nav: WebMCP tools
description: A page that registers WebMCP tools keeps them and gains a consent prompt that holds, for any agent and in browsers without WebMCP too. The steps, what a hint becomes, how Reins and WebMCP compare, and the limits.
order: 76
---

## Quick start

A page that offers tools through [WebMCP](https://webmachinelearning.github.io/webmcp/) registers them on `window.toolManager` in the draft as read on 23 December 2026, and on `document.modelContext` in Chrome's documentation. Reins adopts the tools of either as [actions](actions-and-risk.md), which takes three steps.

1. Before the page registers its tools, make sure WebMCP is there. A browser that has it keeps its own, and every other browser gets both `document.modelContext` and `window.toolManager`.

<!-- @code file="docs/WEBMCP.md" under="Quick start" n="2" has="installModelContext" -->

2. After the tools are registered, create the driver, adopt the tools and connect.

<!-- @code file="docs/WEBMCP.md" under="Quick start" n="3" has="adoptWebMcp" -->

3. Attach an agent as for any Reins page: with [the agent SDK](../start/drive-from-node.md), [the shell tools](../start/shell-tools.md) or [the MCP adapter](../start/mcp.md). A tool marked `effectHint: 'none'` (earlier `readOnlyHint`) runs at once. A tool marked `effectHint: 'modifies'` or `'consequential'` (earlier `consequentialHint`), and one that carries no hint, opens a [consent card](../concepts/consent.md) on the page and runs after the person presses Allow.

`bridge.adopted` lists every tool that became an action with its tier, and `bridge.skipped` lists every tool that was left out with the reason.

> [!NOTE]
> The [WebMCP guide](/docs/WEBMCP.md) says what was run and what was not. The tests run in a simulated DOM. The example ran in a Chromium browser with the `document.modelContext` this package installs, the last time on 24 December 2026. The shape with `window.toolManager` was run in no browser. The path through a browser's own WebMCP follows the draft of 23 December 2026 and was never tried in the origin trials of Chrome and Edge.

## Try it

In a checkout of the repository, `npm install` and then `npm run demo:webmcp` serve a page with three WebMCP tools on <http://127.0.0.1:5183>. Press "Run the assistant": the search runs without a question, and the booking waits for your answer. Everything runs in the one tab, with no hub and no model.

## What a hint becomes

WebMCP describes a tool with annotations that the draft calls hints. Reins turns them into the [risk tier](actions-and-risk.md) of the action, and the [policy](../concepts/policy-profiles.md) of the page decides on the tier.

<!-- @table file="docs/WEBMCP.md" under="What a hint becomes" n="1" has="consequentialHint" -->

Reins reads both generations of names: those of the draft as read on 24 December 2026, and the earlier ones that Chrome's documentation still shows. Where a tool carries both and they disagree, the stricter one counts and the `notes` of the adopted tool say so. A value the draft does not have counts as `"unknown"`. The [guide](/docs/WEBMCP.md#what-a-hint-becomes) has the details.

A tool with no hint is treated as one that changes things. `options.unhinted` reverses that, and `options.risk` sets the tier of single tools by name:

<!-- @code file="docs/WEBMCP.md" under="What a hint becomes" n="1" has="unhinted" -->

The person can still decide how often they are asked. "Always allow" on a card sets a rule for that one action and that one agent, and the [panel](../concepts/permission-levels.md) shows the rule and removes it.

## What an agent is shown

A tool's name becomes an action name, so `bookFlight` is the action `book_flight`. Its JSON Schema is written in the schema language of the [manifest](../concepts/manifest-and-prompt-card.md), and the arguments of every call are checked against it before the tool is called:

<!-- @table file="docs/WEBMCP.md" under="What an agent is shown" n="1" has="additionalProperties" -->

The description of a tool is cut at 500 characters and the description of a parameter at 150, and both reach a model as page data. When a tool fails, the agent learns that it failed and not why.

## Tools that come and go

The actions follow the tools of the page. A tool registered after `connect()` becomes an action, and an attached agent is told. A withdrawn tool takes its action with it, and a call fails with `E_NO_TARGET`. The action is back when the tool comes back unchanged, which is what a component that mounts again does.

A tool that comes back as something else is no action: `bridge.skipped` lists it with the reason, its old action stays in `bridge.status().withdrawn`, and neither runs until the adopted one is registered again. The person may have set a rule for the tool the agent was shown.

This takes a hub that supports [actions that come and go](../concepts/manifest-and-prompt-card.md#actions-that-come-and-go). With an older one a withdrawn tool keeps its action, which fails with `E_NO_TARGET`, and a later tool is listed as `late` in the state field `webmcp` and is no action.

## Reins and WebMCP side by side

As read on 23 and 24 December 2026:

<!-- @table file="docs/WEBMCP.md" under="Side by side" n="1" has="Who can call a tool" -->

WebMCP is ahead where being part of the browser matters: a page needs no library and a person needs no hub. Reins is ahead where the page or the person has to be able to hold an agent to something. Writing the tools once in WebMCP's shape and adopting them covers both.

A `preview`, an `undo` and a decoy are things a WebMCP tool has no way to say. Declare such an action with `driver.action()` or `driver.decoy()`: see [Safeguards](safeguards.md). [Reins next to WebMCP, Claude in Chrome and others](../start/comparison.md) has the wider comparison.

## Read this before relying on it

> [!WARNING]
> **A call that does not come through Reins is not held by it.** In a browser that has WebMCP, its own agent and extensions call a tool directly, and no consent card, audit entry or Stop of Reins applies to such a call. A tool that every caller has to be held for belongs in `driver.action()` alone.

The tier of an adopted tool comes from what the tool says about itself or from `options.risk`, so a tool that books a flight and says `effectHint: 'none'` or `readOnlyHint` runs without a question. The [guide](/docs/WEBMCP.md#limits) lists the other limits, and the [security model](/docs/SECURITY.md#threats-and-what-stops-them) has the threats as T99 to T103.

## Next

- [The WebMCP guide](/docs/WEBMCP.md), with the API
- [Writing good actions and risk tiers](actions-and-risk.md)
- [Consent](../concepts/consent.md)
