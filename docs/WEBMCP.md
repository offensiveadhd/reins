# Reins and WebMCP

WebMCP is a draft of the W3C Web Machine Learning Community Group in which a page registers
tools, each with a name, a description, a JSON Schema and a function. Reins reads those
tools and runs them as actions of a Reins surface, which means that the hints a tool carries
become decisions the page enforces and the person can see.

A page that already has WebMCP tools keeps them as they are. The tools then also work for
any agent that speaks Reins, and in browsers that have no WebMCP, behind the same consent
prompt, Pause and Stop, permission levels and audit log as every other Reins action.

The draft changed its shape in December 2026, and Reins works with both. As read on 23
December 2026, the draft registers tools with `window.toolManager.registerTool()`, while
Chrome's documentation still shows `document.modelContext.registerTool()`. The steps below
are the same for either.

- [Quick start](#quick-start)
- [Try the example](#try-the-example)
- [What a hint becomes](#what-a-hint-becomes)
- [What an agent is shown](#what-an-agent-is-shown)
- [Tools that come and go](#tools-that-come-and-go)
- [Side by side](#side-by-side)
- [Which one to write for](#which-one-to-write-for)
- [Limits](#limits)
- [API](#api)
- [What was run](#what-was-run)

## Quick start

1. Install the package in the project of the page.

   ```bash
   npm i github:offensiveadhd/reins
   ```

2. Call `installModelContext()` before the page registers its tools. A browser that has
   WebMCP keeps its own, untouched. Everywhere else the call installs both
   `document.modelContext` and `window.toolManager` on one list of tools, so registration
   code written for either runs unchanged where the browser has no WebMCP.

   ```js
   import { installModelContext } from '@offensiveadhd/reins/webmcp';

   installModelContext();
   ```

3. After the tools are registered, create the driver, adopt the tools and connect.

   ```js
   import { createDriver } from '@offensiveadhd/reins';
   import { adoptWebMcp } from '@offensiveadhd/reins/webmcp';

   const driver = createDriver({
     app: { id: 'flight-desk', name: 'Flight Desk', version: '1.0.0' },
     policy: 'guarded',
   });
   const bridge = await adoptWebMcp(driver);
   await driver.connect();

   console.table(bridge.adopted); // tool, action, risk, notes
   console.table(bridge.skipped); // tool, reason
   ```

4. Start a hub and attach an agent, as for any Reins page: see
   [Drive it from an agent](../README.md#drive-it-from-an-agent) for the SDK and
   [Use it from an MCP harness](../README.md#use-it-from-an-mcp-harness) for Claude Code and
   other harnesses.

5. Call a tool from the agent. A tool marked `effectHint: 'none'` (earlier `readOnlyHint`)
   runs at once. A tool marked `effectHint: 'modifies'` or `'consequential'` (earlier
   `consequentialHint`), and one that carries no hint, opens a card on the page that names
   the agent, the action and its arguments, and the tool runs only after the person presses
   Allow.

For a static page with no build step, copy `dist/bundle/reins.js` and
`dist/bundle/reins-webmcp.js` out of the package and import from those two files.

## Try the example

In a checkout of this repository:

1. Build the package once.

   ```bash
   npm install
   ```

2. Start the example.

   ```bash
   npm run demo:webmcp
   ```

3. Open <http://127.0.0.1:5183>. The first table lists the three WebMCP tools of the page
   with the hint each one carries, the action it became and its tier.

4. Press "Run the assistant". The page asks whether the assistant may attach, and after
   Allow the assistant searches for flights, which runs without a question because the tool
   says it only reads.

5. The assistant then sorts the list and tries to book a flight. Each of the two opens a
   card. Press Deny on the booking, and the log says `book_flight: did not run (E_CONSENT:
   the user declined)` while the page still shows "Nothing booked".

The example runs in one tab without a hub or a model, since the page hosts the broker and
the assistant is a script (`examples/webmcp/public/main.js`). The tools are in
`examples/webmcp/public/tools.js`, written for WebMCP alone, in the shape Chrome documents
(`document.modelContext`).

## What a hint becomes

WebMCP describes a tool with annotations, and the draft calls each one a hint. Reins turns them
into the risk tier of the action, and the policy of the surface decides on the tier (section 12
of the [specification](SPEC.md)). The draft renamed its hints on 23 December 2026, and Reins
reads both generations of names. The table gives the names of the draft as read on 24 December
2026 first and the earlier ones, which Chrome's documentation still shows, second.

| Current draft | Earlier name | Tier | Under `guarded` | Under `kiosk` | Under `open` |
|---|---|---|---|---|---|
| `effectHint: "none"` | `readOnlyHint` | `safe` | runs | runs | runs |
| `effectHint: "modifies"` | none | `sensitive` | the person is asked for each call | refused | the person is asked |
| `effectHint: "consequential"` | `consequentialHint`, also beside `readOnlyHint` | `sensitive` | the person is asked for each call | refused | the person is asked |
| `effectHint: "unknown"`, or left out | neither of the two | `sensitive`, or what `options.unhinted` says | the person is asked | refused | the person is asked |
| `audienceHint: "developer"` | `debugging` | left out, unless `options.debugging` is set | no action | no action | no action |
| `audienceHint: "user"` or `"unknown"` | no `debugging` | unchanged | as its tier says | as its tier says | as its tier says |
| `outputTrustHint: "trusted"` or `"unknown"` | no `untrustedContentHint` | unchanged | the result is not marked | the result is not marked | the result is not marked |
| `outputTrustHint: "untrusted"` | `untrustedContentHint` | unchanged | the action is declared `untrusted: true` and its `returns` line says `untrusted content`. A later call that needs approval and reuses a value from the result asks, whatever rule or level would let it run | declared the same, and nothing is compared | as under `guarded` |

**A tool can carry both generations.** Where the two disagree, the stricter reading counts:
`sensitive` over `safe`, untrusted over trusted, and developer over user. The `notes` of the
adopted tool then say which hints disagreed. An earlier hint that is `false` says nothing, since
`false` was its default.

**A value the draft does not have** counts as `"unknown"`, and `notes` says so.

**A browser reports only the names it knows.** A browser that implements one generation drops the
names of the other before Reins can read them, and the tool then counts as one with no hint. A
page that writes both generations keeps its hints in either browser.

A tool with no hint is treated as one that changes things, since nothing says otherwise.
`options.unhinted: 'safe'` reverses that for a page whose unmarked tools are harmless, and
`options.risk` sets the tier of single tools by name, `dangerous` included:

```js
await adoptWebMcp(driver, {
  unhinted: 'safe',
  risk: { deleteAccount: 'dangerous', sortResults: 'safe' },
});
```

Everything a surface returns is untrusted input in Reins whether a tool says so or not: the
MCP adapter and the shell tools mark it as page data wherever a model reads it
([security model](SECURITY.md#relation-to-the-model-context-protocol)).

The person can still loosen what they are asked, within what the policy offers: "Always
allow" on a card sets a rule for that one action and that one agent, and the panel shows
the rule and removes it ([permission levels](../README.md#permission-levels)).

## What an agent is shown

**Names.** A Reins action name is lower case with `_` and `.`, so camel case and `-` are
rewritten: `bookFlight` becomes `book_flight`, `search-web` becomes `search_web` and
`cart.addItem` becomes `cart.add_item`. `options.prefix: 'webmcp'` puts every tool under
`webmcp.`, which keeps them apart from actions the app declares itself. A tool whose name
is taken by an action of the app is left out and reported. A part of a name that would start with
a digit or `_` gets `t_` in front. A tool whose name still gives no action name of at most 64
characters is left out too, and so is one that no longer fits the manifest.

**Arguments.** Reins checks the arguments of every call against the schema in the manifest
before a handler runs, and it uses a small schema language of its own for that (section 7).
The JSON Schema of a tool is translated:

| In the tool's JSON Schema | In the action's schema |
|---|---|
| `type`, `properties`, `required`, `items`, `enum` of strings, `minimum`, `maximum`, `minLength`, `maxLength`, `pattern`, `minItems`, `maxItems`, `description` | kept |
| `const`, and `oneOf` or `anyOf` made of string constants | an `enum`. A `const` that is no string is dropped and listed in `notes`, where a `type` stands beside it |
| `title`, `default`, `examples`, `$schema`, `$id`, `$comment`, `deprecated` | dropped, since they say nothing about the value |
| `format`, `multipleOf`, `exclusiveMinimum`, `exclusiveMaximum`, `uniqueItems`, an `enum` of numbers, a `pattern` that is no Unicode regular expression | dropped and listed in `notes`, so the tool has to check them itself. The same goes for `minProperties`, `maxProperties`, `dependentRequired` and `propertyNames`. An `enum` of numbers needs a `type` beside it, or the tool is left out |
| `additionalProperties` that allows more | narrowed: a property the schema does not declare is refused, and `notes` says so |
| `type: ['string', 'null']` | the one type that is not `null`, and `notes` says that `null` is refused |
| `$ref`, `allOf`, `not`, `if`, `patternProperties`, several types, an array without `items` | the tool is left out, with the reason. So is a tool whose schema has a keyword Reins does not know, a keyword of another type (`minLength` on a number), no type that can be told, an `enum` that mixes strings with other values, any other `oneOf` or `anyOf`, a property name with a space, or a `required` name it does not declare |

WebMCP itself validates none of this, so a constraint that is dropped leaves the tool where
it was. A constraint that is kept is checked before the tool is called at all.

**Descriptions.** The description of a tool is cut at 500 characters and the description of
a parameter at 150. These are the character budgets of Chrome's guidance. The draft
recommends 750 and 500 as soft maximums since 23 December 2026, and it advises an agent to
leave an oversized tool out instead of cutting its text. Reins keeps the smaller budgets,
cuts, and lists a tool whose description was cut in `notes`. A parameter description that was
cut is not listed. The prompt card prints each
description on one line, with control characters taken out.

**Results.** What `execute` returns is the result of the action: a value, a text, or
nothing. An `outputSchema` that describes an object becomes the action's `returns` line, such
as `{count?: int}`. It tells the agent what to expect, and no result is checked against it.

**Failures.** When a tool throws, the agent gets `E_INTERNAL` with the text "the tool
failed", and the reason stays with the page. The draft now hands the tool's own message to
the caller in a `ToolExecutionError`, for the model to read. Reins does not pass it on,
since any exception the tool did not expect ends up there too. A tool that wants the agent
to know why it refused returns that as its result.

**Tools for other documents.** The draft lets a page register a tool without
`naturalLanguageProperties`, and keeps such a tool from the browser's agent. Reins leaves it
out too, with the reason in `bridge.skipped`.

## Tools that come and go

WebMCP tools can be registered and withdrawn at any time, and the actions follow them. There is
nothing to call:

1. Register a tool when its view opens. It becomes an action, by the same rules as the tools
   that were there before `connect()`, and `bridge.adopted` lists it. An attached agent is told.
2. Withdraw it when the view closes (its `AbortSignal` fires). Its action is removed, and a call
   fails with `E_NO_TARGET`. `bridge.status().withdrawn` lists the action.
3. Register it again with the same description, schemas and annotations. The action is back.
   A component that unmounts and mounts again is the usual case.

What to know about it:

- **A tool that changed.** A tool that comes back under its old name as something else is no
  action. The old action stays in `status().withdrawn`, `bridge.skipped` lists the tool with the
  reason, and neither of the two runs until the tool that was adopted is registered again. The
  rules a person set go by the action's name, and must never pass to a different tool. Give
  the changed tool another name, or load the page again.
- **What the person set.** Ask and Block hold again when the action comes back. "Always allow"
  ends when the tool is withdrawn.
- **The state field `webmcp`.** It holds `{withdrawn, late}`, at most 32 names each: action names
  in `withdrawn`, tool names in `late`. An agent that subscribed to state is told of a change. It
  is declared when at least one tool was adopted before `connect()`.
- **An older hub.** This takes a hub that supports adding and removing actions. With one that
  does not, a tool registered later is listed under `late` and is no action, and a withdrawn
  tool keeps its action, which fails with `E_NO_TARGET`.
- **A tool the hub refuses** is listed under `late` as well. An app that the hub pins to a
  manifest, and a page with the `kiosk` profile, can only bring back the actions they connected
  with.
- **Tools to wait for.** For a page that registers its tools a little late, pass a promise
  as `options.ready`, and `adoptWebMcp` waits for it, for ten seconds at most. It also waits
  for `waitForToolsUntil(promise)` where Reins installed WebMCP. A browser's own
  `waitForToolsUntil` tells only the browser's agent, so there `options.ready` is needed.

## Side by side

The table states what each one specifies, from the
[WebMCP draft](https://webmachinelearning.github.io/webmcp/) and
[Chrome's documentation](https://developer.chrome.com/docs/ai/webmcp) as read on 23 December
2026, and from Reins protocol 0.2. The draft changed on that same day. The rows on hints,
preview, undo, the origin of values and a steered agent were read again on 24 December 2026.

| | WebMCP | Reins |
|---|---|---|
| What it is | An API in the browser through which a page offers tools: `window.toolManager` in the draft, `document.modelContext` in Chrome's documentation | A protocol between an agent and a page, with a reference implementation that ships as a library |
| Where it stands | A Community Group draft, in origin trials from Chrome 149 and Edge 150, and behind a flag in Chrome for local use | Protocol 0.2 before a stable 1.0, installed from Git, run in Chromium |
| Who can call a tool | The browser's own agent, extensions through content scripts, and script in the page | Any agent that holds a credential of the hub: an SDK client, an MCP harness, a shell tool, or an assistant in the page |
| Before a risky call | The tool says `effectHint: "consequential"`, and the agent or the browser may ask. The draft says it cannot define precise mitigations that agents must provide | The policy decides: the person approves on the page, with the agent, the action and the arguments in view, or the call is refused |
| What the call would change | Not described in the draft. [Issue 198](https://github.com/webmachinelearning/webmcp/issues/198), open, proposes an advisory hint whose value `review` asks for a preview or summary | An action with a `preview` shows it on the card, and the approval holds only while the preview stays the same. An adopted tool has none |
| Taking a call back | Not described in the draft. [Issue 398](https://github.com/webmachinelearning/webmcp/issues/398), open, asks for a way to group the calls of one instruction, so that an editor can undo them together | An action with `undo` can be taken back by the person, for 30 seconds by default. An adopted tool cannot |
| Where an argument value came from | A tool can say with `outputTrustHint` that its output is untrusted. Following a value into a later call is not described | The card names a value that also stands in content others wrote, and under `guarded` no rule or level lets a call that needs approval run with it unasked. Verbatim reuse only |
| An agent steered by planted text | The draft discusses the risk and puts the defence mainly with the agent's own security model | A page can plant a decoy action and a canary code. An agent that uses either is refused and, by default, loses its access. One that uses neither goes unnoticed |
| Who the caller is | The draft does not define agent identity and points to a proposed working group for it | Each agent authenticates to the hub with its own key, gets a grant with scopes and an expiry, and is named on the page while attached |
| What the person can do | Whatever the browser or the agent product offers | Pause and Stop at any time, a permission level and rules per agent and per action, a list of requests that wait for an answer |
| Reading the page | Left to each agent: the draft covers tools only | A compact tree of the elements that matter, with handles and deltas, and private fields that are never read |
| Showing the person what happens | Tools run in the page, visibly if the page makes them so | A cursor the page draws, highlights, toasts and views, and a chat tab |
| Arguments | A JSON Schema that describes them. The draft has no step that checks them, so that is up to the tool | Checked against the manifest's schema before the handler runs |
| A record | Not specified | A hash-chained audit log, where the hub keeps one (`--audit`) |
| Unattended stations | The documentation calls the API one for local use with a person in the loop | A kiosk profile with a fixed allowlist and nobody to ask |
| A page that offers nothing | Stays as it is | Can be handed over as [any tab](TAB.md), through an extension or pasted code |
| Setting it up | Nothing to install in a browser that ships it | A library in the page, and a hub when the agent is outside the browser |
| Who is behind it | Editors from Google and Microsoft, experimental support in React, Angular and Vue | One project, with a specification and a conformance suite for other implementations |

WebMCP is ahead where being part of the browser matters: a page needs no library, a person
needs no hub, and frameworks already wrap the API. Reins is ahead where the page or the
person has to be able to hold an agent to something, since everything in the right column
is enforced by the page and the hub, whichever browser and whichever agent is in use.

## Which one to write for

Writing the tools once in WebMCP's shape and adopting them into Reins covers both. The
browser's own agent finds the tools where the browser has WebMCP, and every other agent
reaches them through Reins with consent that holds.

Declare an action with `driver.action()` directly when it needs what a tool cannot say:
the tier `dangerous`, a view that puts data on screen without passing it through the model,
or state that an agent subscribes to. The same goes for a `preview` of what a call would
change, for `undo`, and for a decoy made with `driver.decoy()`, which a WebMCP tool has no way
to say. [Safeguards](SAFEGUARDS.md) shows how to write each of them, and
[COMPARISON.md](COMPARISON.md) sets Reins next to WebMCP and other projects in more detail.

## Limits

- **Calls that do not come through Reins.** In a browser that has WebMCP, its own agent and
  extensions call a tool directly. Nothing in Reins sees such a call, so the consent, the
  log and Stop described here apply to agents that come through Reins. A page that needs
  every caller held should keep its sensitive tools out of WebMCP and declare them as Reins
  actions only.
- **Late tools with an older hub.** Where the hub does not support adding actions, a tool
  registered after `connect()` is no action, as said above.
- **One document.** What `installModelContext` installs serves the document it is in. It
  checks `exposedTo` and `fromOrigins` as the draft does and gathers no tools from frames: a
  `ToolSource` for another window lists nothing. In a browser with the current shape, Reins
  adopts the tools of the page itself and none of its frames.
- **One shape in a browser that has WebMCP.** Reins adds nothing to such a browser. A page
  that registers on `window.toolManager` alone finds none in a browser that has only
  `document.modelContext`, with or without Reins. Adding it would hide the page's tools from
  the browser's own agent.
- **Both shapes at once.** Where a browser or a polyfill has both, Reins reads the current
  one, and `document.modelContext` only when the current one lists nothing. Pass
  `options.context` to choose.
- **A page without tools.** A `ToolSource` says nothing when there is nothing to list, so in
  a browser with the current shape `adoptWebMcp` waits one second before it adopts nothing.
- **Forms.** Chrome's declarative API turns a form with a `toolname` attribute into a tool.
  The draft dropped that part in October 2026. What Reins installs does not read those
  attributes. In a browser with WebMCP such a tool is adopted if the browser lists it, which
  was not tried.
- **A tool that returns nothing.** The action has no result, and neither has one whose tool
  returns `null`. The draft resolves both with `null`.
- **The page's own script.** A tool is the page's code, and Reins does not judge what
  `execute` does. The tier comes from what the tool says about itself or from
  `options.risk`, so a page that marks a booking as read-only gets what it asked for.
- **An earlier draft.** Where there is no `ToolSource` and `modelContext` has no
  `getTools()`, the browser implements an earlier draft, and `adoptWebMcp` says so with
  `E_BAD_ARGS` instead of adopting nothing silently. The same error comes where `executeTool()`
  is missing and the tools have no `execute()` of their own, and where a page has a `toolManager`
  without `ToolSource` and no `modelContext`.
- **A moving draft.** Reins follows the shape the draft had on 23 December 2026 and the names of
  its hints as read on 24 December 2026. A later change to the draft can need a new version of
  this module.

## API

`@offensiveadhd/reins/webmcp`, for a browser. The same names are in the single file
`dist/bundle/reins-webmcp.js`, which carries no driver.

```ts
installModelContext(doc?: Document): ModelContextLike
isInstalledModelContext(ctx: unknown): boolean

adoptWebMcp(driver: Driver, options?: AdoptOptions): Promise<WebMcpBridge>
adoptTools(driver: Driver, context: ModelContextLike, tools: readonly WebMcpTool[], options?: AdoptOptions): WebMcpBridge

interface AdoptOptions {
  context?: ModelContextLike          // default: the current shape, else installModelContext()
  unhinted?: Risk                     // a tool with no hint. Default 'sensitive'
  risk?: Record<string, Risk> | ((tool: WebMcpTool) => Risk | undefined)
  filter?: (tool: WebMcpTool) => boolean
  debugging?: boolean                 // adopt tools for developers too (`audienceHint`, `debugging`). Default false
  prefix?: string                     // 'webmcp' makes get_weather the action webmcp.get_weather
  ready?: Promise<unknown>            // wait for it before the tools are read
  readyMs?: number                    // at most this long. Default 10 000
  state?: string | false              // the state field. Default 'webmcp'
}

interface WebMcpBridge {
  readonly adopted: readonly { tool: string; action: string; risk: Risk; notes: string[] }[]
  readonly skipped: readonly { tool: string; reason: string }[]
  status(): { ready: string[]; withdrawn: string[]; late: string[] }
  close(): void                       // aborts calls in flight; every adopted action then fails with E_NO_TARGET
}

toSchemaLite(schema: unknown): { schema: Schema; notes: string[] } | { error: string }
actionName(tool: string, prefix?: string): string | undefined
TOOL_DESCRIPTION_CHARS = 500
PARAM_DESCRIPTION_CHARS = 150
```

`adoptTools` is the synchronous half of `adoptWebMcp`, for code that has read the tools
already. Call either before `driver.connect()`. With a hub that takes later actions they also work
after it, without the state field. The module also exports the types used
here, such as `WebMcpTool` and `ModelContextLike`, and those of both shapes.

Where the browser has no WebMCP, `installModelContext` installs two shapes on one list of
tools. A tool registered on either is found through both.

| Shape | What is installed |
|---|---|
| Early December 2026, and Chrome's documentation | `document.modelContext` with `registerTool` (`signal`, `exposedTo`), `getTools`, `executeTool` (`signal`), `waitForToolsUntil`, and the events `toolchange`, `toolactivated` and `toolcancel`. `executeTool` resolves with JSON text |
| The draft of 23 December 2026 | `window.toolManager` with `registerTool` (`signal`, `exposedTo`), `waitForToolsUntil`, and the events `toolactivated` and `toolcancel`. `new ToolSource(window)` with `tools` and the event `change`. `Tool.execute()` (`signal`), which resolves with a value and rejects with a `ToolExecutionError` when the tool fails |

The draft dropped `toolactivated` and `toolcancel` on 23 December 2026, and its `ToolManager` is no
`EventTarget` any more ([pull request 438](https://github.com/webmachinelearning/webmcp/pull/438)).
What Reins installs still fires both events on both objects. A page should not rely on them,
since a browser that follows the draft fires neither. `adoptWebMcp` does not use them.

In the current shape a tool's `description`, `inputSchema`, `outputSchema`, `title` and
`annotations` are in `naturalLanguageProperties`, and both schemas are required there. A page
that uses the name `toolManager` or `ToolSource` for something of its own keeps it, and gets
`document.modelContext` alone. The interface name `Tool` is not installed.
`navigator.modelContext`, the name earlier drafts used, is set to the same object as
`document.modelContext` when the browser has none.

Both shapes take the hints under either generation of names and report the names the page used,
with the members it left out of that generation at their default (`"unknown"` or `false`). A
value outside the draft's enums is kept as it was written, while the draft's interface
definition refuses such a tool with a `TypeError`.

In a browser that has the current shape alone, `installModelContext` returns an object with
the methods of the early one that registers and reads through the browser's. It is not put on
the page.

## What was run

- **Run:** `packages/driver/test/webmcp.test.ts` on 24 December 2026, 67 tests in a
  simulated DOM (36 single ones and four tables of cases). They cover both installed shapes against the draft's rules, the schema
  translation, the names, the hints in both generations, and adopted tools behind a driver and a hub played by a test
  double: tiers under `guarded` and `kiosk`, argument checks, results, a withdrawn tool, a
  changed tool and a late one. A browser that has `toolManager` and `ToolSource` is played
  by a test double too: registration, discovery, results, failure and withdrawal.
- **Run, before the current shape was added:** the example of this document in a Chromium
  browser (Chromium 156) on Windows in early December 2026, under a Content Security Policy
  without inline script, with the installed `document.modelContext`. The attach card, the
  card for `sort_results` and the card for `book_flight` appeared. Deny left the flight
  unbooked, and in a second run Allow booked it.
- **Run again** on 24 December 2026 against the build of that day, in the Chromium of the Claude
  desktop app's browser pane on Windows, with the person's clicks played by browser automation.
  The page used the installed `document.modelContext`. The attach card appeared,
  `search_flights` ran without a question, `sort_results` and `book_flight` each opened a card,
  and Deny left "Nothing booked". There were no console errors.
- **Not run in any browser:** the shape with `window.toolManager`. Only the tests in a simulated
  DOM cover it.
- **Not run:** a browser's own WebMCP, in either shape. The code follows the draft and was
  never tried in Chrome with the origin trial or the flag. Whether any browser has
  `toolManager` yet is not known here.
- **Not run:** the polyfill `@w3c/webmcp-polyfill`, whose readme of 10 December 2026 shows
  `document.modelContext`.
- **Not run:** Firefox and Safari, and a model calling the adopted tools.
- **Not reviewed:** this part was added after the reviews listed in the
  [security model](SECURITY.md#review) and nobody but its author has read it.
