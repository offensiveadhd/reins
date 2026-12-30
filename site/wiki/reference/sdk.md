---
title: SDK API
description: The public API of the reference implementation. The driver for pages, the agent SDK, the broker and the hub, the MCP adapter, and the core every part is built on.
order: 70
---

## One package, several entry points

<!-- @table file="README.md" under="Install" n="2" has="Runs in" -->

The signatures on this page are taken from section 15 of the specification when the site is built. There, the packages go by their internal names: `@reins/driver` is `@offensiveadhd/reins/driver`, and so on.

## The driver

`@offensiveadhd/reins/driver`, also exported by the kit. Browser only.

<!-- @code file="docs/SPEC.md" under="@reins/driver (browser)" n="1" has="createDriver(options" -->


Views, state and decoys are registered before `connect()`. Actions are too, and (0.2) with a hub that takes `manifest.update` they can come and go afterwards: `action` adds one and `removeAction(name)` takes one away. Another definition under a name the page has had throws `E_DENIED`, and with an older hub both calls throw after `connect()`. See [Actions that come and go](../concepts/manifest-and-prompt-card.md#actions-that-come-and-go). `createDriver` throws when the profile is `kiosk` and the driver would dial a hub without a `key`. `connect()` rejects with `E_DENIED`, and connects to nothing, in a page inside a frame whose policy does not set `framed`.

The events `level`, `rule` (with `ms` on a rule `allow` set for a time) and `scopes` fire when the person changes one in the panel, and `agents()` returns each attached agent with what the person set for it, `timed` saying when each rule for a time ends. The event `attention` (0.2) fires when the number of consent prompts showing or queued, or of requests that wait, changes: two counts and nothing an agent wrote, for an app to flash its taskbar entry or raise a notification; the driver changes nothing of the page for it. `hubProtocol` is the protocol version spoken with the hub. The policy keys of 0.2 (`consent.waitMs`, `consent.untrusted`, `human.offer`, `human.allowMs`, `human.burst`, `human.undoMs`, `tripwire`) are the page's own; with an app's own `consent` handler there is no waiting list, no offer, no undo and no notice after a refusal. The API only reads them: nothing in it sets a level, a rule or a scope switch, and no option opens the panel. The event `chat` says who posted a message and how long it is, not its text, and nothing in the API posts a message or reads the transcript.

**Safeguards** (0.2). `action(def, handler, { preview, previewFor })` takes a function that says what one call would change. In the handler of an action declared `undo: true`, `ctx.undo(fn)` registers how to take the call back, once and while the handler runs. `untrusted: true` on an action says that its result holds content other people wrote. `decoy({ name, description, params? })` declares a decoy, `canary()` returns a code such as `RK-7QF2-M9XA-C4TD` for text that asks agents to pass it on, and `on('tripwire', fn)` hears of an agent that used either: `{agent, kind, action?, method, stopped}`, without its arguments. An app's own `consent` handler gets `preview` and `borrowed` with an action, and `tripped` (`this` or `unknown`) with an attach that asks because of a tripwire.

Guides: [Make an app drivable](../start/make-an-app-drivable.md), [Writing good actions and risk tiers](../guides/actions-and-risk.md), [Safeguards](../guides/safeguards.md).

## The agent SDK

`@offensiveadhd/reins/agent`, also exported by the kit. Node and browser.

<!-- @code file="docs/SPEC.md" under="@reins/agent (Node and browser)" n="1" has="interface ReinsClient" -->

`connect` reads the key from `options.key`, else `REINS_TOKEN`, else the file named by `REINS_TOKEN_FILE`, else the token file that the running hub at `options.url` announced in the Reins folder, else `.reins/token` in the working directory (Node only).

`attach` asks for `observe`, `act`, `cursor` and `show` unless told otherwise: an agent that wants to be in the chat room names `chat`. `grant.scopes` holds the scopes in force and follows the person's switches; `level` and `rules` hold what the person last set. An agent cannot change any of it.

**Requests that wait** (0.2). `act` and `attach` may be answered `E_WAITING`: the person has not answered, the request waits in their window, nothing ran. By default the SDK then waits for the answer up to ten minutes, or as long as the request stays in the list if that is shorter, and once it is allowed repeats the same request with its ticket; a refusal, or no answer in time, is `E_CONSENT`. `wait: false` throws the `WaitingError` at once (`ticket`, `ms`, `action`, and the wire's `code` and `data`), and a number waits at most that many milliseconds. The SDK keeps each ticket with the request it stands for, so the same call made again is the repeat; `waiting()` on the handle and on the client list what waits, and `on('answer', ...)` gets each answer. A grant that ends, or a connection that closes, ends a wait with `E_NOT_ATTACHED`. `ReinsClient.version` is the protocol version of the connection, and `connect({ versions })` limits an agent to some of the versions it speaks; a hub on 0.1 never produces `E_WAITING`. See [Requests that wait](../concepts/waiting-requests.md) and [Protocol versions](protocol-versions.md).

**Preview and undo** (0.2). `preview(action, args)` asks what a call would change, and is `E_BAD_ARGS` without sending anything when the manifest does not mark the action. `act` takes `onUndo`, called with `{ id, ms }` before `act` returns when the person can take the call back, and `on('undo', ...)` gets `{ action, id }` when they did. The agent cannot undo anything itself.

**Actions that come and go** (0.2). `handle.manifest` and `handle.info.digest` are the current ones, and `card()` and `preview()` go by them. `handle.on('surface', ...)` gets `{ kind: 'manifest', surface, add, remove }` after the handle has taken the change: `add` holds definitions, `remove` names. `act` on a removed action is `E_NO_TARGET`.

Guide: [Drive it from Node](../start/drive-from-node.md).

## The broker and the hub

`@offensiveadhd/reins/broker` is isomorphic: it runs in Node and in a page. `@offensiveadhd/reins/hub` is Node only and binds the broker to a loopback WebSocket.

<!-- @code file="docs/SPEC.md" under="@reins/hub" n="1" has="interface BrokerConfig" -->

```js
import { startHub } from '@offensiveadhd/reins/hub';

const hub = await startHub({
  agents: [{ kid: 'default', key }],
  surfaces: { origins: ['http://localhost:5173'] },
  policy: 'guarded',
});
console.log(hub.url);
// ...
await hub.close();
```

The `Broker` constructor throws a `TypeError` on malformed configuration, keys shorter than 32 characters included. Guides: [The in-tab shape](../start/in-tab.md), [The audit log](../concepts/audit-log.md).

## The MCP adapter

`@offensiveadhd/reins/mcp`. Node only.

```ts
createReinsMcpServer(options?: {
  url?: string            // hub URL, passed to the SDK's connect
  key?: string            // else the SDK's own lookup
  kid?: string
  name?: string           // agent name shown to the user, default "mcp-agent"
  scopes?: Scope[]        // scopes requested on attach, default observe, act, ui, cursor, show, chat
  dataDir?: string        // directory reins_show may read files from; unset disables `file`
  notices?: Notices       // post notices of your own into the same tool results
  chatMeta?: boolean      // also give the messages of a reins_chat result as data, in the result's _meta
  changes?: boolean       // add what changed on the page to the result of an action or a UI step, default true
  tools?: ToolName[]      // the tools to offer, names without "reins_", default all; surfaces and attach are always on
}): McpServer
```

It returns a server of the MCP TypeScript SDK; connect it to a transport yourself. The `reins-mcp` command does that with stdio. Guide: [Use it from Claude Code and other MCP harnesses](../start/mcp.md).

## Electron

`@offensiveadhd/reins/electron` for the main process, `/electron/bridge` for a preload of your own, `/electron/renderer` for the page, `/electron/adopt` for adopting an app that was not built for Reins, and `/electron/page` for the page half of an adoption. Nothing in the package imports `electron`.

<!-- @code file="docs/SPEC.md" under="@reins/electron" n="1" has="reinsMain(options" -->

Guides: [Electron: build Reins into your app](../guides/electron.md), [Adopt an Electron app](../guides/adopting-an-electron-app.md).

## WebMCP tools

`@offensiveadhd/reins/webmcp`. Browser only. Call `installModelContext()` before the page registers its tools, and `adoptWebMcp(driver)` after that and before `driver.connect()`. From then on the actions follow the page's tools.

<!-- @code file="docs/SPEC.md" under="WebMCP tools" n="1" has="adoptWebMcp" -->

Guide: [WebMCP tools](../guides/webmcp.md).

## Any tab

`@offensiveadhd/reins/tab`. Node only: the texts to paste, the loader, and where the browser extension is. The `reins-tab` command prints the same.

<!-- @code file="docs/SPEC.md" under="@reins/tab" n="1" has="pasteCode" -->

Guide: [Any tab](../guides/any-tab.md).

## The core

`@offensiveadhd/reins/core`: wire types, codec, schema validation, the policy engine, flow control, crypto, links and RPC. Isomorphic, no dependencies. It holds everything in `protocol.ts`, plus:

<!-- @code file="docs/SPEC.md" under="@reins/core (isomorphic, no dependencies)" n="1" has="encodeFrame" -->

`clientConnect` runs the handshake and, when a key was used, returns the sealed link after key confirmation. Build the `Peer` on the link it returns. `Peer` answers `ping` itself, turns a thrown `ReinsError` into an error response and anything else into `E_INTERNAL`, and fails pending requests with `E_GONE` when the link closes. It runs no timers of its own: the owner of a connection sends `ping` when the link has been idle.

## The wire types

Every frame, method, event and data shape is a TypeScript type in [`packages/core/src/protocol.ts`](/packages/core/src/protocol.ts). That file is the single source of truth for the wire contract, and holds types and constants only. The kit re-exports the types an app needs.

## Further reading

- [Specification, section 15](/docs/SPEC.md#15-reference-implementation)
- [CLI](cli.md)
