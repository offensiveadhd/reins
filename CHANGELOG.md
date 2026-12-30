# Changelog

What changed in each version of the package and of the protocol it speaks. The protocol is
specified in [docs/SPEC.md](docs/SPEC.md); section 16 has the versioning rules.

## Unreleased

Five additions, and the protocol is still 0.2.

- **Any tab.** A page that was not built for Reins becomes a surface. No frame changed; a hub
  of this version takes a new kind of socket (below). The guide is [docs/TAB.md](docs/TAB.md).
- **Four safeguards.** Preview says what a call would change, provenance says when an argument
  also stands in content others wrote, undo takes a call back, and tripwires stop an agent that
  follows planted text. They add the method `act.preview`, three fields of an action in the
  manifest (`preview`, `undo`, `untrusted`), the member `undo` of the result of `act`, the
  event `user {kind:"undo"}` and the member `why` of `grant {kind:"revoked"}`. A 0.2 peer
  without them answers `E_UNKNOWN_METHOD` or ignores them (SPEC section 16). The guide is
  [docs/SAFEGUARDS.md](docs/SAFEGUARDS.md), and [docs/COMPARISON.md](docs/COMPARISON.md) sets
  Reins next to WebMCP, Claude in Chrome and others.
- **WebMCP tools.** A page that registers WebMCP tools runs them as Reins actions. The module
  follows the draft as it changed on 23 December 2026 and still reads the shape before it. No
  frame changed: a hub and an agent see actions like any others. The guide is
  [docs/WEBMCP.md](docs/WEBMCP.md), with Reins and WebMCP side by side.
- **Fewer calls for a model.** The reply to an action or a UI step says what changed on the
  page, a step of `reins_batch` can use a value from an earlier one, and the tool definitions
  are shorter. Only the MCP adapter and the shell tools changed. How to use it is in the
  [README](README.md#what-an-action-changed).
- **Actions that come and go.** A page can add and remove actions while it is connected. The
  hub takes the new request `manifest.update` from a surface, lists it in the new field `caps` of
  `welcome`, and tells attached agents with the event `surface {kind:"manifest"}`. A 0.2 peer
  without them ignores them, and the actions then hold for the connection (SPEC sections 7 and
  16). How to use it is in the [README](README.md#add-and-remove-actions-later).

### For the person at the page

Any tab:

- A browser extension for Chromium (`dist/extension`, loaded unpacked). Open it on a tab
  and press "Let an agent drive this tab": that tab is then a surface at your hub, until
  you take it back or it leaves the site. It asks for `activeTab`, `scripting` and
  `storage`, and has no access to a site you did not open it on. The page's own scripts
  cannot reach the driver it runs, and it works on pages whose Content Security Policy
  forbids every connection.
- Without the extension: `reins-tab paste` prints the driver to paste into a tab's
  console, and `reins-tab serve` and `reins-tab loader` print a few lines that fetch it
  from a URL instead, pinned to the hash of the build, also as a bookmark or as one
  `<script>` tag. These run in the page's own world and open the page's own socket.
- Pasted code needs no site named at the hub. With a hub that takes passes
  (`--allow-paste`), `reins-tab paste` puts a pass into the code: made on your machine,
  good for a first use within ten minutes, and from then on for the one site it was pasted
  into, for twelve hours.

Safeguards, on a page whose app uses them:

- **Preview.** The consent card shows what the call would change below the arguments, under
  "What <app> says this will do". An approval holds for what the card said: if the app says
  something else right before the action runs, it does not run and nothing is remembered. A
  request opened with "Review" shows a fresh preview and is held to that one.
- **Content others wrote.** The card lists each argument, or the address, link, number or code
  in it, that also stands in content other people wrote and the agent was able to read, and
  names that content. Under `open` and `guarded` such a call asks also where a rule, the level
  Auto or Bypass, or a remembered approval would let it run. The card says why, and Allow is
  for that one call. An action the policy allows without a prompt runs as before.
- **Undo.** After a call that can be undone a notice has Undo, and so has the call's entry in
  the panel's Activity tab. The consent card says beforehand that the app says it can be
  undone. The time is 30 s under `open` and `guarded`, and there is no undo under `kiosk`. Stop
  and a detach do not end it: the notice comes back, and the indicator stays until nothing can
  be undone. The page says whether it worked. Only the person can undo: nothing in the protocol
  lets an agent do it.
- **Tripwires.** An agent that uses a decoy action, or passes on a code that only planted text
  asks for, is stopped. A notice says so; it waits for a prompt to go and stays for 60 s, and
  the Activity tab has an entry. That agent's next attach asks, and the card says why.

### For hubs

- `reins-hub --allow-extension <id>`, `surfaces.carriers` in a configuration, and
  `reins-tools up --allow-extension <id>`: the browser extensions that may carry a tab to
  the hub. A tab of the web that a listed extension brings is admitted whatever its
  origin; `file://`, `null` and app origins still have to be named. Such a tab is listed
  as unverified unless it proves a surface key (app id `browser-tab`), and its `connect`
  record names the extension (`via`). With an extension listed, a hub under `guarded` or
  `kiosk` needs no `--allow-origin`.
- The carried socket is section 3 of the specification: a listed extension opens
  `/tab?origin=<origin>`, and the hub takes the `Origin` header for who it is and the
  query for which page it carries.
- `reins-hub --allow-paste` (`pasteKey` in `startHub`), `--paste-key-file <path>`, and
  `reins-tools up --allow-paste`: the hub takes a page of the web that offers a pass as a
  second subprotocol of its socket (`reins.pass.<pass>`), whatever its origin. The key that
  signs passes is a secret file next to the token file; the hub's announcement names the
  file. Such a page is unverified without a surface key, its `connect` record has
  `via: "pass"`, and no pass is written anywhere. Section 3 of the specification, "A page
  with a pass".
- The hub refuses `act.preview` for an action its policy denies, counts it toward the rate
  of `act`, and records it in the audit log.
- It writes a `person` record with the outcome `undone` for each undo it relays, and tells the
  agent of that call alone.
- It records the end of a grant by a tripwire as `tripwire` and tells that agent the reason.
- The comparison with content others wrote and the tripwires are the page's own, and work with
  any hub.

### For implementers

Any tab:

- `@offensiveadhd/reins/tab` (Node): `pasteCode`, `loaderCode`, `loaderTag`, `bookmarklet`,
  `integrity`, `serveTab`, `extensionDir`, and `Relay`, the extension's service worker
  apart from the browser's API. `dist/bundle/reins-tab.iife.js` and `reins-tab.min.js`
  are the page code, with the global `ReinsTab`.
- `@offensiveadhd/reins/electron/page`: the page half of an adoption, which now also takes
  a port in place of the two functions a debugging connection puts in its world. A
  document that was told to stop can be started again by a later hand-over.
- `createDriver({ pass })` offers a pass whenever the driver dials. `mintPass` and
  `PassBook` in `@offensiveadhd/reins/hub`; `pastePass` in `@offensiveadhd/reins/tab`.

Safeguards, in the app:

- `driver.action(def, handler, { preview })` takes a function that answers `{summary?,
  changes?: [{label, from?, to?}]}` for the arguments of a call. The driver asks it for the
  card and again right before the handler. One that throws ends the request before the person
  is asked, with the app's own `ReinsError` if it threw one. With `previewFor: 'person'` only
  the card shows it.
- `data-reins="untrusted"` marks a part of the page as written by others, and
  `data-reins-label` on it is what the card calls it ("a review"). An action declared
  `untrusted: true` returns such content. Neither changes what an agent can read. An app's own
  consent handler gets the matches as `borrowed`, and `borrowed(args, corpus)` in the core
  package is the comparison.
- An action declared `undo: true` calls `ctx.undo(fn)` in its handler, with the function that
  takes this call back. The function runs once and has 10 s, and at most 8 calls are held at
  once.
- `driver.decoy({ name, description, params })` declares an action that only planted text would
  lead an agent to. Agents and the hub see an action like any other; the panel and the attach
  card do not list it. `driver.canary()` returns a code such as `RK-7QF2-M9XA-C4TD` for text
  that asks agents to pass it on. Every text an agent sends to the page is looked through for
  the latest 16, whatever the case, the spacing or the invisible characters. A request that
  uses either is refused with `E_DENIED`, and nothing of it runs or is shown.
  `driver.on('tripwire', ...)` tells the app, without the agent's arguments.
- Policy fields: `consent.untrusted` (`ask` for `open` and `guarded`, `mark` to only say it on
  a card that comes up anyway, `off` for `kiosk`, which keeps and says nothing),
  `human.undoMs` (30 s, 0 for `kiosk`, 600 s at most) and `tripwire` (`stop` in every profile;
  `report` refuses the request and keeps the grant).

Safeguards, for the agent:

- The prompt card marks such actions `[preview]`, `[undo]` and `[untrusted]`.
- `handle.preview(action, args)` in the agent SDK, and `dry: true` for `reins_act` and the
  step `act` of `reins_batch`, ask for the preview: nothing runs and nobody is asked. Where a
  preview changed after the approval, the agent gets `E_BUSY`.
- The agent learns that a call can be undone with its result (`onUndo` of `handle.act`, a line
  in the result of `reins_act`), and that it was with `handle.on('undo')` or a `[reins]` notice.
  An undo that failed is not reported.
- An agent is told nothing of a match with content others wrote. One that a tripwire stopped is
  told why: `why` in `handle.on('grant')`, and a `[reins]` notice of the MCP adapter and the
  shell tools.

`npm run demo:safeguards` serves `examples/safeguards`: a bookshop with a planted review and three
scripted assistants in the tab.

WebMCP tools:

- `adoptWebMcp(driver)` in `@offensiveadhd/reins/webmcp` declares every WebMCP tool of the
  page as an action, before `connect()`. It reads `window.toolManager` with `ToolSource` (the
  draft of 23 December 2026) and `document.modelContext` (the draft before it, which Chrome's
  documentation shows). The result lists what was adopted and what was skipped, each with its
  reason.
- Hints are read under both generations of names. `effectHint` `modifies` or `consequential`,
  earlier `consequentialHint`, becomes the tier `sensitive`; `effectHint` `none`, earlier
  `readOnlyHint`, becomes `safe`. A tool with no hint is `sensitive` unless `unhinted` says
  otherwise, `risk` names a tier by tool, and a tool for developers (`audienceHint`, earlier
  `debugging`) is left out. One with `outputTrustHint: 'untrusted'`, earlier
  `untrustedContentHint`, is declared `untrusted: true`. Where a tool carries both generations
  and they disagree, the stricter one counts.
- `installModelContext()` returns the browser's own WebMCP in either shape. Where the browser
  has none it installs both on one list of tools, so the page's registration code runs there
  too.
- The tool's JSON Schema is written in the manifest's schema language (`toSchemaLite`) and
  the arguments are checked before the tool is called. Descriptions are cut at 500
  characters, and at 150 for a parameter.
- A withdrawn tool makes its action fail with `E_NO_TARGET`, a tool that comes back
  unchanged runs again, one that comes back changed does not, and one that is registered
  after `connect()` is listed in the state field `webmcp` and is no action.
- `dist/bundle/reins-webmcp.js` is the same as one file, without the driver.
- `npm run demo:webmcp` serves `examples/webmcp`: a page with three WebMCP tools and an
  assistant in the tab.

Actions that come and go:

- The hub validates the manifest a change would result in as it validates the one in `hello`, and
  makes the whole change or none of it. A name keeps its definition for the connection: one it
  has seen with another definition is refused with `E_DENIED`. For a pinned app and for the
  profile `kiosk` only actions of `hello` can come back.
- Limits for each surface: 2 requests a second after a burst of 20, 64 new names a minute, 1,024
  names for the connection.
- The hub writes a `manifest` record with the new digest and the names before a change takes
  effect. The `connect` record of a surface has the digest of the manifest in `hello`, which
  is also the digest an agent without a grant is given.
- `act` and `act.preview` for a removed action are answered with `E_NO_TARGET`.
- The driver: `action()` works after `connect()`, and `removeAction(name)` is new. Against a hub
  without the capability both throw and nothing is sent. Ask and Block survive the removal of
  their action and are back with it. Allow and remembered approvals end. The panel marks actions
  added after an agent attached, and the Activity tab says what the page added or removed.
- The agent SDK: `handle.manifest` and `handle.info.digest` follow the page, and so do `card()`
  and `preview()`. `handle.on('surface', ...)` gets `{ kind: 'manifest', surface, add, remove }`.
- The MCP adapter and the shell tools: the next reply starts with a `[reins]` line that says how
  many actions came and went, and ends with their names and card lines as page data: at most 40
  added actions and 6,000 characters, and how many were left out.
- The WebMCP bridge: a tool registered after `connect()` becomes an action, and a withdrawn one is
  removed. A tool that comes back changed is in `skipped` with the reason, and its action stays in
  `status().withdrawn`. What the WebMCP entry above says of later tools now holds only with a hub
  that lacks the capability.

The driver:

- `act` and `act.preview` start without waiting for an animation frame, and so does every
  command in a page that paints none (a hidden tab, or a visible page whose last wait for a
  frame ended after 50 ms without one). `ui`, `cursor`, `show` and `nav` still start with a
  frame while the page paints. The budget of 6 ms also holds for commands that arrive one at
  a time (SPEC section 11, "Command batching").

MCP adapter and shell tools:

- The result of `reins_act` (not with `dry`) and `reins_ui` ends with `changed on the page:`
  and the changed lines of the tree as page data, or with `page unchanged`; `reins_batch` says
  it once, at the end. At most 1,200 characters are shown, then the number of lines left out.
  An action whose changes could not be read still counts as done (`changes not read: <code>`).
  It takes the scope `observe` and counts toward its rate. `reins-mcp --no-changes`, or
  `changes: false` in `createReinsMcpServer`, switches it off; the shell tools have no switch.
- An argument of a step of `reins_batch` can be a value from an earlier step:
  `{"$step":1,"path":"items.0.id"}`. Results of `act` and of `read` with `state` have a value.
- `reins-mcp --tools <all|core|list>`, or `tools` in `createReinsMcpServer`, chooses the tools
  to offer. A tool that is off is not registered, and its scope is not asked for (`observe`
  still is while `act` or `ui` is on and changes are read).
- The definitions of the ten tools are 5,692 characters, 6,854 before (name, description and
  JSON input schema from `tools/list`); those of `core` are 3,519. What a model has to know
  about `chat`, `cursor` and `show` is now in the answer of `reins_attach`, when the scope was
  granted and its tool is on.
- A `reins-tools` call on a running session loads only what it needs: the hub package, the
  MCP SDK and the session's own code are loaded by the commands that use them (`up`, `down`,
  `setup`, `serve`). On one Windows machine the median call took about 40% of the time it
  took before (30 calls each). The checks that the answer comes from the session of the
  session file are the same.

Conformance:

- `CS-1` to `CS-5` (the carried socket), `PS-1` to `PS-6` (passes), `TB-1` to `TB-3` (the
  extension and the page code), `PV-1` to `PV-5` (preview), `UN-1` to `UN-5` (undo), `PR-1` to
  `PR-4` (content others wrote) and `TW-1` to `TW-6` (tripwires). `npm run test:tab` runs all
  three ways of handing over a tab in a real Chromium.
- `MAN-4` to `MAN-11` (actions that come and go), and the limits of `manifest.update` in the test
  vectors (`limits.json`).

### Not covered

- `page unchanged` is true of the moment the adapter read the page. An update that comes later
  shows in the next read. Lines left out of a long reply are shown only by `reins_observe`
  with `full`.
- What a preview says and what an undo takes back is the app's word. Nothing checks either.
- The check of content others wrote finds text that is used again as it was written, within
  limits on how much is kept. It finds no paraphrase, nothing the app did not mark, and nothing
  the agent has from elsewhere: a card without such a line does not say that the arguments are
  safe.
- Tripwires detect and do not prevent. An agent that trips nothing is not shown to be safe, and
  one that quotes a canary to the person trips too.
- There is no undo with an app's own consent handler, without the indicator or the panel, or
  with a hub that speaks 0.1.
- A call that reaches a WebMCP tool without Reins, from the browser's own agent or an
  extension, is not held by anything here.
- No browser's own WebMCP was run, in either shape, and `window.toolManager` was run in no
  browser: the tests use the installed one and a test double.
- The safeguards were run once in one Chromium, by the project itself with a scripted assistant.
  The decoy, a preview that changes before the call runs, and the path through a hub were not
  part of that run. No model was given planted text.
- Nobody but the author has reviewed the safeguards and the WebMCP module (docs/SECURITY.md,
  T99 to T108).

### Fixed

- The bundle sizes in the README were those of an earlier build.
- The code of every browser bundle is plain ASCII now. Three regular expressions held raw
  characters: the two quotation marks the overlay sets around an agent's words (driver),
  and the direction marks stripped from a name (broker). A bundler escapes such characters
  in strings and leaves a regular expression as written, so a bundle read in another
  encoding (a page without a charset, pasted code piped to a clipboard through a Windows
  code page) matched other characters than these, and nothing failed. They are written as
  escapes, the build refuses a bundle whose code holds a character outside ASCII, and
  `reins-tab paste` escapes whatever is left in comments.

## 0.2.0

Protocol 0.2. A hub, an agent and a page of this version still speak protocol 0.1 with a
peer that knows no other.

### For the person at the page

- A request you did not answer in time, or put off with "Later", waits in the panel
  instead of failing: a "Waiting for your answer" list, where you review, allow, refuse or
  discard it. An allowed request runs when the agent asks again; nothing runs on your
  typing in the chat.
- The indicator "AI connected" is a button that opens a panel. For each attached agent it
  has a permission level (`strict`, `ask`, `auto`, `bypass`), a rule for each of the app's
  actions (Allow, Ask, Block), a switch for each scope of the grant, and a list of what
  the agent did.
- What you tightened for an agent stays for its next connection: the level `strict`, the
  rules Ask and Block, and the scopes you switched off. What lets an agent do more ends
  with the grant.
- A Chat tab in the same panel. You type to the agent that drives the page, and it answers
  there. What you type approves nothing: an action that needs your approval still asks on
  its own prompt.

### For apps

- A page reports what the person set to the hub, and an app can read it (`driver.agents()`,
  the events `level`, `rule`, `scopes` and `chat`).
- `driver.hubProtocol` is the protocol version the page speaks with its hub.
- An Electron app can be a surface without a socket on the page side, and `reins-electron`
  adopts a running Electron app (docs/ELECTRON.md).

### For agents

- A request the person has not answered yet is `E_WAITING` with a ticket (`data: {tk, ms}`),
  not a refusal: nothing ran. The SDK waits for the person's answer by default, up to ten
  minutes, and repeats an allowed request once with its ticket (`handle.act(..., { wait })`, `client.attach(...,
  { wait })`, `WaitingError`, `handle.waiting()`, the `answer` event). The MCP tools say in
  plain words that the request waits, for how long, and how to wait for the answer (`wait`
  on `reins_act` and `reins_attach`); a `[reins]` notice tells the answer; `reins_surfaces`
  counts what waits. The `reins` command waits for the answer unless told `--no-wait`.
- New scope `chat` with the methods `chat.say`, `chat.read` and `chat.status`, and the tool
  `reins_chat`. `reins-tools chat-serve` runs a command for each message of the person.
- An agent is told what the person set for its grant: `evt user` with the kinds `level`,
  `rule` and `relay`, and `evt grant {kind:"scopes"}` when a scope is switched. The SDK
  keeps `handle.level`, `handle.rules` and `handle.grant.scopes` current, and the MCP tools
  say it as a `[reins]` notice with the next answer.
- The tool `reins_read` returns the text of an element or of the page, and the state the
  app exposes.
- An agent with a shell needs no registration: the hub leaves a launcher in the Reins
  folder that runs the same tools the MCP adapter has (`reins-tools`).
- `ReinsClient.version` is the protocol version of the connection, and `SurfaceInfo.v` the
  version each page speaks. `reins_surfaces` marks a page on 0.1 with `protocol=0.1`.

### For whoever runs a hub

- The hub checks every ticket before it forwards a request: a ticket that is not the
  agent's own for that surface and that request is refused at the hub, and a ticket is
  used once. It relays the person's answer only for a ticket it gave, sends the surface the
  agent's protocol version with every attach, withdraws an attach it stopped waiting for or
  whose agent left (`detach {why:"hub"}`), and records waits, answers and repeated requests
  with their ticket. It keeps at most 3 tickets of one agent on one page and 16 in all, and
  answers `E_BUSY` over that.
- The hub prints the protocol versions it offers when it starts, and each `connect` record
  of the audit log has `v`, the version that connection speaks.
- What the person set for a grant is in the audit log as records of kind `person`. A chat
  message is on record by its length and its digest, never by its text.
- `versions` in the hub's configuration limits it to some of the versions it speaks.

### Compatibility with 0.1

The hub lists `0.2` and `0.1` in its challenge, and a peer takes the first one it speaks.
On a link that speaks 0.1 neither end uses what 0.2 added. Nothing has to be changed on
the side that stays on 0.1.

- **A 0.1 agent on a 0.2 hub** works as before. It has no chat. It is not told the level,
  the rules or a scope switch: a request the person no longer allows is refused
  (`E_SCOPE`, `E_CONSENT`), as a refusal always was. The hub does not send it
  `evt grant {kind:"scopes"}`, because the 0.1 SDK ends its handle on any `grant` event.
- **A 0.1 page on a 0.2 hub** works as before. Agents get no chat there, and the hub takes
  no level, rule or scope switch from it.
- **A 0.2 agent on a 0.1 hub** has no chat (the SDK refuses the call with
  `E_UNKNOWN_METHOD` and asks for no `chat` scope) and is not told what the person set.
- **A 0.2 page on a 0.1 hub** shows its panel, and what the person sets there holds on the
  page. The hub and the agent are not told, the levels `auto` and `bypass` are not
  offered, chat is off, and the page cannot recognise an agent that comes back.
- The manifest a 0.2 driver sends says `reins: "0.2"`. A manifest digest pinned at a hub
  (`surfaces.pins`) for a 0.1 build of the same app has to be pinned again.
- The package name, the WebSocket subprotocol (`reins.v1`), the keys and the token file
  are unchanged.

## 0.1.0

The first version: the hub, the driver for a page, the agent SDK, the MCP adapter, the
conformance suite and protocol 0.1.
