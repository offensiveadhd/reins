---
title: What's new in 0.2
nav: What's new in 0.2
description: Protocol 0.2 next to 0.1, requests that wait in the panel instead of failing, offers on the attach card, a rule for a time, the rate cap, and what a peer on 0.1 still gets. From the repository's changelog.
order: 15
---

## In one paragraph

Protocol 0.2 is the version this build of the package speaks ({{fact name="package"}}). A hub, an agent and a page of this version still speak 0.1 with a peer that knows no other: the hub lists both in its challenge, newest first, and each link has its own version. What 0.2 adds, in the person's hands, is that a request they did not answer in time, or put off with "Later", waits for them in the panel instead of failing; offers on the attach card; an Allow rule for a time; a cap on how often an action runs unasked; and a notice after a refusal. On the wire it adds the error `E_WAITING` with a ticket, the ticket on a repeated request, the event kind `answer`, `v` on the attach the surface receives, and `SurfaceInfo.v`. The pages that explain each: [Requests that wait](../concepts/waiting-requests.md), [Permission levels](../concepts/permission-levels.md#offers-on-the-attach-card), [Protocol versions](../reference/protocol-versions.md).

The text below is the entry for 0.2.0 of the repository's [changelog](/CHANGELOG.md), as it is in the file.

## The changelog entry for 0.2.0

<!-- @section file="CHANGELOG.md" under="0.2.0" level="3" has="E_WAITING" -->

## Added since 0.2.0

The [changelog](/CHANGELOG.md#unreleased) lists four additions as unreleased. The protocol is still 0.2, and [Protocol versions](../reference/protocol-versions.md#added-to-02-later) says what a peer without them does.

- [Any tab](../guides/any-tab.md): a page that was not built for Reins becomes a surface, by a browser extension, pasted code or a loader.
- [Safeguards](../guides/safeguards.md): preview, provenance, undo and tripwires.
- [WebMCP tools](../guides/webmcp.md): the tools a page registered through WebMCP run as Reins actions.
- [Fewer calls for a model](../start/mcp.md#what-an-action-changed): the reply to an action says what changed on the page, a batch step can use an earlier result, and `--tools` offers fewer tools.

## Where to read on

| What changed | Where it is explained |
|---|---|
| A request that waits, "Later", the ticket, `E_WAITING` | [Requests that wait](../concepts/waiting-requests.md), [Consent](../concepts/consent.md) |
| Offers at attach, a rule for a time, the rate cap, the notice after a refusal | [Permission levels](../concepts/permission-levels.md) |
| The `attention` event, the taskbar flash and badge in Electron | [Human control](../concepts/human-control.md#drawing-the-persons-eye), [Electron: build it in](../guides/electron.md) |
| The Hermes plugin's offer, cap and notification | [Claude and Hermes](../guides/claude-and-hermes.md), [The Hermes Desktop plugin](/integrations/hermes-desktop/README.md) |
| Version negotiation and what a link on 0.1 leaves out | [Protocol versions](../reference/protocol-versions.md), [Error codes](../reference/error-codes.md) |
| The `wait` option of the SDK, the tools and the `reins` command | [Drive it from Node](../start/drive-from-node.md), [Use it from Claude Code and other MCP harnesses](../start/mcp.md), [SDK API](../reference/sdk.md) |
| What the hub records: `v`, tickets, answers | [The audit log](../concepts/audit-log.md) |
| The new requirements and test vectors | [Requirements index](../implementers/requirements.md), [Test vectors](../implementers/test-vectors.md) |

A manifest digest pinned at a hub (`surfaces.pins`) for a 0.1 build of the same app has to be pinned again: the manifest of a 0.2 driver says `reins: "0.2"`. See [Surface keys](../guides/surface-keys.md#manifest-pins).
