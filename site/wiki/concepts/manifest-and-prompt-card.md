---
title: Manifest and prompt card
description: How a surface describes itself, and the short text rendered from that description that teaches a model to drive the app.
order: 40
---

## The manifest

A surface describes itself in `hello.surface.manifest`:

| Field | What it holds |
|---|---|
| `reins` | The protocol version the manifest was written for. |
| `app` | The app's `id`, `name`, `version` and `description`. |
| `actions` | For each action: `name`, `description`, `params` (a schema-lite object), `risk`, `returns`, and (0.2) `preview`, `undo` and `untrusted`, each `true` or left out. |
| `views` | Named renderers the app offers for showing data. |
| `state` | Named pieces of app state an agent may read. |
| `exposure` | What the UI tree exposes: `auto`, `annotated` or `none`. |
| `profile` | Which policy profile runs: `open`, `guarded` or `kiosk`. |

`preview` says that the app can tell what a call would change, `undo` that the person can take a call back for a while, and `untrusted` that the result contains content other people wrote. A decoy stands among the actions as a `safe` one, and nothing in the manifest says that it is a decoy. See [Safeguards](../guides/safeguards.md).

You do not write a manifest by hand. The driver builds it from what you registered with `action`, `view` and `state`: see [Make an app drivable](../start/make-an-app-drivable.md).

Names of actions, views and state are dot-separated lowercase identifiers such as `cart.add`. A manifest is at most 64 KiB, 256 actions and 64 views. The hub validates it and computes `digest`, the base64url SHA-256 of its canonical JSON. An agent sees the digest in the surface listing, and a hub can pin an app id to one.

## Actions that come and go

(0.2) A page can add and remove actions while it is connected. Call `driver.action()` or `driver.removeAction()`, and the driver sends the hub one `manifest.update` for all changes of a task. The hub checks the manifest that would result, records the change, and tells every agent with a live grant.

- **One name, one definition.** A name that was seen on the connection with another definition is refused, so nothing a person allowed or blocked comes to cover something else.
- **Pinned apps and kiosks** can only remove the actions they connected with and bring them back.
- **A removed action** answers `E_NO_TARGET`. Ask and Block hold again when it comes back; Allow and remembered approvals end.
- **An agent without a grant** is not told, and goes on seeing the digest of the manifest the page connected with.
- Views, state, exposure and profile hold for the connection.

A hub that takes the request lists `manifest.update` in `caps` of `welcome`. With any other hub the actions hold for the connection as well.

## Canonical JSON

Canonical JSON, which the audit log uses as well, is JSON without whitespace, with object keys sorted by UTF-16 code units, strings and finite numbers written as ECMAScript `JSON.stringify` writes them, other numbers as `null`, and properties whose value is undefined left out. For JSON input this is the serialisation of RFC 8785. A value nested more than 100 levels deep has no canonical JSON.

## The prompt card

The prompt card is the text an assistant is given so it can drive the app. It is rendered from the manifest and is the same wherever it is produced:

<!-- @code file="docs/SPEC.md" under="7. Manifest and prompt card" n="1" has="# Reins surface" -->

That is the whole briefing. A model that has read it knows what the app is, which scopes it holds, which actions exist with their arguments, which of them will ask the person and which are blocked. The README puts its size at about a thousand characters.

With the agent SDK the card is `handle.card()`. With the MCP adapter and the shell tools it is what `reins_attach` returns.

## How a card is built

Line by line:

1. `# Reins surface`, then the surface id when it is known, then the app's name, its version if there is one, and its id in parentheses.
2. The app description, if any.
3. `origin`, `profile` and `scopes` (the granted scopes, in canonical order), joined by ` | `.
4. The fixed line: `Prefer actions over ui ops. [confirm] asks the user on screen. [deny] is blocked.` It goes on with one sentence for each marker that an action has, in this order: `[preview] can say what a call would change without running it.`, `[undo] can be taken back by the user for a short time after it ran.`, `[untrusted] returns content that other people wrote.`
5. For each of actions, views and state that is not empty: an empty line, the heading, and one line per entry in manifest order.

An action line is the name, its signature, ` -> <returns>` if any, ` [<decision>]` unless the decision is `allow`, the markers ` [preview]`, ` [undo]` and ` [untrusted]` where they apply, and `. <description>`. A view line is the name, its signature and the description. A state line is `<name>: <description>`, or the name alone.

Free text is put on one line first: every run of whitespace and control characters becomes one space and the ends are trimmed. So a description cannot break out of its line.

## Signatures

The signature lists the params of an object schema in declaration order inside parentheses; `()` without params. Each is `name: type`, with `?` after the name when it is not required.

| Schema | Written as |
|---|---|
| a string with `enum` | the values as JSON strings joined by a vertical bar: `"latte"` or `"mocha"` |
| string | `str` |
| integer, number | `int`, `num`, with ` a..b` when a range is given (either end may be missing) |
| boolean | `bool` |
| array | `[T]` |
| object | `{name: T, ...}` |

## The decision tag can be optimistic

The decision tag is what policy says for that action. `allow` has no tag.

A manifest names its profile but does not carry policy overrides, so a card rendered on the agent side shows the profile's decision for each risk tier. Where an app overrides single actions, or the hub's policy is stricter, the tag can be more permissive than what happens: the refusal (`E_DENIED`, `E_CONSENT`) is the truth.

The level and the rules the person sets are not on the card either: under `auto` or `bypass` a `[confirm]` action may run unasked, and a rule may block an action that has no tag. See [Permission levels](permission-levels.md).

## For implementers

The manifest behind the example card, its canonical JSON, its digest and the card are in the test vectors: [`manifest.json`](/conformance/vectors/manifest.json). A card has to match character for character.

## Further reading

- [Writing good actions and risk tiers](../guides/actions-and-risk.md)
- [Specification, section 7](/docs/SPEC.md#7-manifest-and-prompt-card)
