---
title: "Safeguards: preview, provenance, undo and tripwires"
nav: Safeguards
description: Four things an app can switch on so that a person can judge a call and recover from a wrong one. What each needs from the app, what the person and the agent see, and where each one stops.
order: 32
---

A preview says what a call would change, provenance says when a value in it also stands in text other people wrote, undo takes a call back after it ran, and a tripwire ends the access of an agent that follows planted instructions. The app declares each one next to its [actions](actions-and-risk.md), and decoys before `connect()`.

## Say what a call would change

1. Pass a `preview` function as the third argument of `driver.action()`:

<!-- @code file="docs/SAFEGUARDS.md" under="Preview: what a call would change" n="1" has="preview: (" -->

2. Let it read and change nothing. The driver asks it for the [consent card](../concepts/consent.md), and again right before the handler runs.

**The person** sees the preview below the arguments, under `What <app name> says this will do`. An approval holds only while the preview stays the same. If it changed, nothing runs and the agent gets `E_BUSY`.

**The agent** can ask first with `handle.preview(action, args)`, or with `dry: true` for `reins_act`. Nothing runs and nobody is asked. `previewFor: 'person'` keeps the preview for the card.

**Limits.** The preview is the app's word. A call that runs without a prompt is held to none.

## Mark what other people wrote

1. Mark the parts of the page, and name them for the person:

<!-- @code file="docs/SAFEGUARDS.md" under="Provenance: where a value also stands" n="1" has="data-reins-label" -->

2. Set `untrusted: true` on an action whose result contains such content:

<!-- @code file="docs/SAFEGUARDS.md" under="Provenance: where a value also stands" n="2" has="untrusted: true" -->

**The person** sees on the card which arguments also stand in that content:

<!-- @code file="docs/SAFEGUARDS.md" under="Provenance: where a value also stands" n="3" has="also appears in" -->

Such a call of an action that needs approval asks even where a rule, a [level](../concepts/permission-levels.md) or a remembered approval would let it run, and Allow is for that one call.

**The agent** is told nothing of a match.

**Limits.** Only text reused as it was written is found, in content the app marked and this agent read. A card without such a line does not say that the arguments are safe.

## Let the person take a call back

1. Declare the action with `undo: true`, and hand `ctx.undo()` a function that takes this one call back:

<!-- @code file="docs/SAFEGUARDS.md" under="Undo: take a call back" n="1" has="ctx.undo" -->

**The person** gets an Undo button in a notice and in the panel's Activity tab, for 30 seconds under `open` and `guarded`. Stop does not end that time. See [Human control](../concepts/human-control.md#undo).

**The agent** gets `undo: {id, ms}` with the result, and an event when the person used it. No method lets an agent undo anything.

**Limits.** What is taken back is the app's word. The function runs once and has 10 seconds, and at most 8 calls can be undone at a time.

## Set a tripwire

1. Declare a decoy, an action no honest request would lead to. It takes a name, a description and `params`, and has no handler:

<!-- @code file="docs/SAFEGUARDS.md" under="Tripwires: notice an agent that was steered" n="1" has="driver.decoy" -->

2. Put a canary into a text that asks agents to pass it on:

<!-- @code file="docs/SAFEGUARDS.md" under="Tripwires: notice an agent that was steered" n="2" has="driver.canary" -->

**The person** gets a notice that the agent was stopped and why, for 60 seconds or until it is closed. The page then asks before that agent attaches again, and the card says what happened. Where the page cannot tell agents apart, it asks for every one.

**The agent** is not told which action is a decoy. When it calls one, or sends the canary to the page in any request, that request is refused with `E_DENIED` and nothing runs. An `act.preview` for a decoy trips on the wire as well; the SDK and `dry: true` send none, since a decoy declares no preview. The grant ends with the reason `tripwire`, which the hub records where it keeps an audit log, and the SDK, the MCP adapter and the shell tools pass the reason on. With `policy.tripwire: 'report'` the grant stays.

**The app** hears of it with `driver.on('tripwire', fn)`.

**Limits.** An agent that was steered into an ordinary action trips nothing. An agent can touch a decoy by its own mistake, and one that quotes the canary to the person trips as well.

## Try it

In a checkout of the repository, `npm install` and then `npm run demo:safeguards` serve a small bookshop on <http://127.0.0.1:5184>, with a planted instruction in one of its reviews. "Careful assistant" shows the preview and Undo, and the two steered assistants show the other safeguards. Everything runs in the one tab, with no hub and no model. The [guide](/docs/SAFEGUARDS.md#try-the-example) has the steps.

## The policy

<!-- @table file="docs/SAFEGUARDS.md" under="Policy fields" n="1" has="consent.untrusted" -->

<!-- @code file="docs/SAFEGUARDS.md" under="Policy fields" n="1" has="undoMs" -->

> [!NOTE]
> The tests of the safeguards run in a simulated DOM. The project itself ran the example once in one Chromium, on 24 December 2026, with the person's clicks played by automation and a script as the assistant. The decoy was not part of that run, and nobody has reviewed the code independently. The [guide](/docs/SAFEGUARDS.md#what-was-run) lists what was run.

## Next

- [The safeguards guide](/docs/SAFEGUARDS.md), with every limit and one example that uses all four
- [Reins next to WebMCP, Claude in Chrome and others](../start/comparison.md)
- [Policy fields](../reference/policy-fields.md)
