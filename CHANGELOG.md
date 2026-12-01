# Changelog

What changed in each version of the package and of the protocol it speaks. The protocol is
specified in [docs/SPEC.md](docs/SPEC.md); section 16 has the versioning rules.

## Unreleased

Any tab: a page that was not built for Reins becomes a surface. The protocol is still 0.2
and no frame changed; a hub of this version takes a new kind of socket (below).
[docs/TAB.md](docs/TAB.md) is the guide.

### For the person at the page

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

### For implementers

- `@offensiveadhd/reins/tab` (Node): `pasteCode`, `loaderCode`, `loaderTag`, `bookmarklet`,
  `integrity`, `serveTab`, `extensionDir`, and `Relay`, the extension's service worker
  apart from the browser's API. `dist/bundle/reins-tab.iife.js` and `reins-tab.min.js`
  are the page code, with the global `ReinsTab`.
- `@offensiveadhd/reins/electron/page`: the page half of an adoption, which now also takes
  a port in place of the two functions a debugging connection puts in its world. A
  document that was told to stop can be started again by a later hand-over.
- `createDriver({ pass })` offers a pass whenever the driver dials. `mintPass` and
  `PassBook` in `@offensiveadhd/reins/hub`; `pastePass` in `@offensiveadhd/reins/tab`.
- Conformance: `CS-1` to `CS-5` (the carried socket), `PS-1` to `PS-6` (passes) and `TB-1`
  to `TB-3` (the extension and the page code). `npm run test:tab` runs all three ways in a
  real Chromium.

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
