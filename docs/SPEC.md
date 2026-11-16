# Reins Protocol 0.1

Reins lets an AI agent drive a web app that is running in a browser tab: read what is
on screen, call the app's own actions, move a visible cursor, and put data in front of
the user. The app decides what an agent may do, the user can watch and stop it, and a
kiosk can lock it down to a fixed allowlist.

The wire types are in [`packages/core/src/protocol.ts`](../packages/core/src/protocol.ts).
This document describes the behaviour behind them. The words MUST, SHOULD and MAY are
normative.

## 1. Goals

1. **Live control.** Commands take effect within one animation frame of arriving. Cursor
   motion is smooth at display rate whatever the network does.
2. **Token economy.** An agent learns an app from a short prompt card, acts through the
   app's own semantic actions, and reads the screen as a compact tree with deltas. Bulk
   data goes to the screen without passing through the model.
3. **App-defined guardrails.** The app declares its actions and their risk. Policy
   decides allow, confirm or deny. There is no path to run agent-supplied code.
4. **Human in control.** The user sees when an agent is connected, approves what the
   policy says needs approval, and can pause or stop at any time. Real input wins over
   synthetic input.
5. **Kiosk grade.** An unattended station runs a fixed policy: allowlisted actions,
   annotated elements only, no synthetic input, no navigation, tamper-evident audit.
6. **One protocol, any transport.** The same frames run over a loopback WebSocket and
   over an in-page message port.

## 2. Roles

```
  agent harness                 hub (loopback)                  browser tab
 ┌──────────────┐   reins.v1   ┌──────────────┐   reins.v1   ┌────────────────┐
 │ agent SDK    │◄────────────►│ broker       │◄────────────►│ driver         │
 │ or MCP tools │  ws / port   │ auth, grants │  ws / port   │ app actions,   │
 └──────────────┘              │ policy, audit│              │ UI tree, cursor│
                               └──────────────┘              └────────────────┘
```

- **Surface**: a web page that embeds the driver. It dials out to the hub, because a tab
  cannot listen.
- **Agent**: an AI harness, or an assistant running in another tab or in the same page.
- **Hub**: the broker both connect to. It authenticates peers, issues grants, enforces
  the hub policy and rate limits, routes requests and keeps the audit log. The broker
  is transport-agnostic: the hub process binds it to WebSocket, a page can bind it to
  in-memory links.

Trust: the hub is trusted by both sides. The agent is constrained by the hub policy and
by the surface policy. The surface enforces its own policy even though the hub already
checked, because the app owner's guardrails belong to the app. Page content is
untrusted data from the agent's point of view.

## 3. Transports

**Loopback WebSocket.** The hub listens on `127.0.0.1` (default port 7346). Peers open
`ws://127.0.0.1:7346/` with subprotocol `reins.v1`. The hub MUST:

- bind loopback addresses only and refuse any other bind address;
- reject a socket whose remote address is not loopback;
- reject a request whose `Host` header is not `127.0.0.1`, `localhost` or `[::1]` with
  the hub's port (DNS rebinding defence);
- require the `reins.v1` subprotocol;
- disable per-message compression;
- answer plain HTTP requests with a bare status and no body.

Browsers treat loopback as a secure context, so an `https:` page may open
`ws://127.0.0.1`. A browser may put loopback access behind a user permission. The
driver treats a blocked connection as an ordinary connect failure and reports it.

**In-page port.** A `MessagePort`, or the in-memory `linkPair()`, carries the same
frames with strings for text frames and `Uint8Array` for binary frames. An assistant
that runs inside the browser uses this to reach a surface with no network at all.

Every transport is wrapped as a `Link` (see `protocol.ts`). A link queues inbound
messages until a handler is assigned.

## 4. Framing

**Text frames** are JSON objects with a `t` field: `challenge`, `hello`, `welcome`,
`req`, `res`, `evt`, `flow`, `ping`, `pong`, `bye`.

**Binary frames** start with a kind byte. The only kind in 0.1 is the pointer frame
(section 11).

Limits (`DEFAULT_LIMITS`): text frame 256 KiB, binary frame 16 KiB. The hub announces
its limits in `welcome`. A receiver MUST close with `E_TOO_LARGE` on an oversize frame
and with `E_BAD_FRAME` on a frame that is not valid JSON, has an unknown `t`, or lacks
a required field. Decoding validates shape: field presence and primitive types.

## 5. Handshake and authentication

```
hub  → peer   challenge { v:["0.1"], nonce, hub }
peer → hub    hello     { v, role, name, cnonce, auth?, surface? }
hub  → peer   welcome   { v, session, role, limits, proof? }      or   bye { code }
```

- `nonce` and `cnonce` are 32 random bytes, base64url, fresh per connection.
- `auth.proof = b64url(HMAC-SHA256(key, "reins.v1.auth\n" + role + "\n" + kid + "\n" + nonce + "\n" + cnonce))`.
  The key is the UTF-8 bytes of the shared secret. Secrets are 32 random bytes,
  base64url. A secret never appears in a URL or a log.
- When the peer authenticated, `welcome.proof` is the same HMAC with the context
  `reins.v1.hub`. A peer that holds a key MUST verify it and close on mismatch. This
  defeats a process squatting on the hub's port.
- The hub compares proofs in constant time, answers a failed hello with
  `bye {code:"E_AUTH"}`, and closes. A peer that sends anything but `hello` first, or
  takes longer than 5 s, is closed.
- A failed proof is answered after a delay: 200 ms, doubling with each failure in the
  last minute, up to 3 s. A correct proof is never delayed and never refused because
  others failed. At most 16 handshakes may be pending or waiting out a delay; further
  connections are closed with `E_BUSY`.
- Keys shorter than 32 characters are rejected when the hub is configured.

**Sealed sessions.** When a peer authenticated with a key, every message after
`welcome` is sealed in both directions, so a process relaying the connection cannot
inject, alter, drop, reorder or replay anything.

- Both sides derive one key per direction from the shared secret and the handshake:
  `k = HMAC-SHA256(key, context + "\n" + nonce + "\n" + cnonce + "\n" + b64url(SHA-256(helloText + "\n" + welcomeText)))`
  with context `reins.v1.seal.peer` for what the peer sends and `reins.v1.seal.hub`
  for what the hub sends. `helloText` and `welcomeText` are the exact frame strings,
  so the keys only agree if both sides saw the same handshake.
- Each direction counts its messages from 0. The MAC of a message is
  `HMAC-SHA256(k, u64be(seq) || kind || payload)`, with kind `0x74` for text and `0x62`
  for binary. The counter is never sent.
- A sealed text message is the base64url MAC (43 characters), `.`, then the text. A
  sealed binary message is the bytes followed by the 32 MAC bytes.
- A message that does not verify closes the connection and is not delivered.
- **Key confirmation.** Right after `welcome` the peer sends a sealed `ping`. The hub
  answers with a sealed `pong` and only then registers the peer and acts on anything
  that was in `hello`. The peer treats the session as established only when that
  `pong` verifies. Either side gives up after 5 s.

**Agents** MUST authenticate. Each agent credential has a `kid`, a key, and optional
caps: allowed scopes, allowed surface origins, a session limit (4 by default). If the
connection carries an `Origin` header (the agent is a browser page), that origin MUST
be listed on the credential. The name shown to users is the credential's `name` when
the operator set one, otherwise the name the agent declared, with control characters
removed and cut to 64 characters.

**Surfaces** are identified by origin. The hub takes the origin from the WebSocket
`Origin` header, or from the embedding code for in-page links, and MUST find it in the
configured allowlist. Entries are exact origins, `scheme://host:*` for any port, or `*`.
`hello.surface.url` MUST have that origin. A hub MAY also demand a surface key
(`kid` = app id): `requireKey` makes it mandatory, and kiosk deployments SHOULD use it,
because a local non-browser process can forge an `Origin` header. A hub MAY pin an app
id to a manifest digest and refuse a surface whose manifest differs. Pinning catches
a modified build of the app. It does not stop a forger, who can copy the manifest.

A surface that holds no key cannot check the hub's proof, so it cannot tell the hub
from another process listening on the same port. Such a surface treats the hub as
**unverified**: it never accepts an attach silently (the decision is at least
`confirm`), and it tells the user so in the consent prompt and in the indicator. The
kiosk profile has nobody to ask, so a kiosk surface MUST hold a key. A link the app
built itself (the in-page transport) counts as verified.

Session ids (`a1`, `s1`) are labels. Nothing is authorised by knowing one.

Either side sends `bye` before closing on purpose.

## 6. Requests, responses, events

`req {id, m, p}` is answered by exactly one `res {re, ok, r}` or
`res {re, ok:false, e:{code, msg}}`. Ids count up from 1 per sender per connection.
Error messages are short and safe to show to a model. They never contain stack traces,
file paths or secrets.

An agent addresses a surface with `p.s`. The hub answers the methods in `HUB_METHODS`
itself. Every other method is forwarded: the hub checks the grant, the scope
(`METHOD_SCOPE`) and the rate limit, strips `s`, and sends the request to the surface
with `ag` set to the agent's session id, and `c:1` when the hub policy demands a human
confirmation. The surface's answer is relayed back unchanged.

A request waits `reqTimeoutMs` for its answer, plus `consentTimeoutMs` when a consent
prompt may be involved (`surface.attach`, `act`). On timeout the asker gets
`E_TIMEOUT`. When a surface disconnects, its pending requests fail with `E_GONE`.

Events are `evt {topic, d}`. A surface addresses one agent with `ag`, or omits it to
reach every attached agent. The hub adds `s` when it relays. Agents opt into `ui`,
`state`, `user` and `nav` with `sub`. `grant` and `surface` events need no
subscription.

Either side sends `ping {ts}` after `heartbeatMs` of silence. The answer is
`pong {ts}` with the same value. A peer silent for 2.5 × `heartbeatMs` is dropped.

## 7. Manifest and prompt card

A surface describes itself in `hello.surface.manifest`:

- `app`: id, name, version, description;
- `actions`: name, description, `params` (schema-lite object), `risk`, `returns`;
- `views`: named renderers the app offers for showing data;
- `state`: named pieces of app state an agent may read;
- `exposure` and `profile`: what the UI tree exposes and which policy profile runs.

Names match `NAME_PATTERN`. A manifest is at most 64 KiB, 256 actions, 64 views. The
hub validates it and computes `digest`, the base64url SHA-256 of its canonical JSON
(keys sorted, no whitespace).

The **prompt card** is the text an assistant is given so it can drive the app. It is
rendered from the manifest by `renderCard` and is the same wherever it is produced:

```
# Reins surface s1: Brew Kiosk 1.0.0 (brew-kiosk)
Self-service coffee ordering.
origin http://localhost:5173 | profile guarded | scopes observe act cursor show
Prefer actions over ui ops. [confirm] asks the user on screen. [deny] is blocked.

## actions
cart.add(sku: "latte"|"mocha"|"tea", qty?: int 1..9) -> cart totals. Add an item.
order.submit() [confirm]. Place the order.
admin.refund(order: str) [deny]. Refund an order.

## views
chart(title: str, series: [{label: str, value: num}]). Bar chart panel.

## state
cart: items and totals
```

Signature syntax: `name: type`, `?` marks optional, enums as quoted alternatives,
`int a..b` and `num a..b` for ranges, `str`, `bool`, `[T]` for arrays, `{...}` for
objects. The decision tag is what policy says for that action. `allow` has no tag.

A manifest names its profile but does not carry policy overrides, so a card rendered
on the agent side shows the profile's decision for each risk tier. Where an app
overrides single actions, or the hub's policy is stricter, the tag can be more
permissive than what happens: the refusal (`E_DENIED`, `E_CONSENT`) is the truth.

## 8. Grants and scopes

Scopes, in canonical order:

| scope | lets the agent |
|---|---|
| `observe` | read the UI tree, visible text and exposed state; subscribe to events |
| `act` | call the app's declared actions |
| `ui` | synthesise clicks, typing, selection, scrolling and keys on exposed elements |
| `cursor` | show and move the virtual cursor. Visual only: it never dispatches input |
| `show` | toasts, highlights, and the app's data views |
| `nav` | open same-origin URLs the policy allows |

`surface.attach {s, scopes, reason}`:

1. The hub intersects the requested scopes with the agent credential's cap and the
   hub policy's `scopes`. An empty result is `E_SCOPE`. Hub policy `attach: deny` is
   `E_DENIED`.
2. The hub sends `attach {agent, scopes, reason}` to the surface, with `c:1` when the
   hub policy says `confirm`.
3. The surface intersects with its own policy, decides by its `attach` setting
   (`allow`, `confirm` with an on-screen prompt, `deny`), and answers
   `{scopes, ttlMs}`. A refusal is `E_CONSENT` or `E_DENIED`.
4. The hub records the grant with expiry `min(hub ttl, surface ttl)` and returns
   `{grant, surface, manifest}`.

Attach is bounded, because each one may put a prompt in front of a person. The hub
forwards one attach at a time per agent session per surface (`E_BUSY` for a second)
and allows a credential a burst of 3 attaches per surface, then one every 2 s
(`E_RATE`). The surface asks even when its policy says `allow` if the hub is
unverified, or if the user has pressed Stop since the page loaded.

One agent holds at most one grant per surface. Attaching again replaces it. A grant
ends when the agent detaches or disconnects, when the surface disconnects, when it
reaches `exp`, after `idleMs` without a request, or when the user presses Stop. The
hub tells the surface with `detach {why}` and the agent with a `grant` event. A request
without a live grant fails with `E_NOT_ATTACHED`. A request whose scope the grant
lacks fails with `E_SCOPE`.

## 9. Methods

Agent side. All but the first two and `stream.close` take `s`.

| method | params | result | scope |
|---|---|---|---|
| `hub.info` | | `HubInfo` | |
| `surfaces.list` | | `{surfaces}` | |
| `surface.attach` | `scopes, reason?` | `{grant, surface, manifest}` | |
| `surface.detach` | | `{}` | |
| `observe` | `since?, boxes?` | `Observation` | observe |
| `read` | `h?, max?` | `{text, truncated}` | observe |
| `state.get` | `name?` | `{state}` | observe |
| `sub` / `unsub` | `topics` | `{topics}` now subscribed | observe |
| `act` | `a, args?` | `{result?, rev}` | act |
| `ui.click` | `h` | `{rev}` | ui |
| `ui.type` | `h, text, clear?, enter?` | `{rev}` | ui |
| `ui.select` | `h, value` | `{rev}` | ui |
| `ui.scroll` | `h?, dx?, dy?, to?` | `{rev}` | ui |
| `ui.key` | `key, h?` | `{rev}` | ui |
| `cursor.move` | `to, ms?, wait?` | `{x, y}` | cursor |
| `cursor.set` | `visible?, label?, color?` | `{}` | cursor |
| `show.toast` | `text, kind?, ms?` | `{}` | show |
| `show.highlight` | `h, label?, ms?` | `{}` | show |
| `show.view` | `view, data?` | `{result?}` | show |
| `show.clear` | | `{}` | show |
| `nav.go` | `url` | `{}` | nav |
| `stream.open` | `kind:"pointer"` | `{ch, credit}` | cursor |
| `stream.close` | `ch` | `{}` | |

Surface behaviour:

- **act.** Unknown action: `E_BAD_ARGS`. Args are validated against the action's
  schema (`E_BAD_ARGS` with the failing path). Policy decides by the action's risk and
  overrides: `deny` is `E_DENIED`; `confirm`, or a request carrying `c:1`, shows a
  consent prompt and a refusal is `E_CONSENT`. Then the handler runs. Its result MUST
  be JSON and at most 32 KiB, else `E_TOO_LARGE`. A handler that throws yields
  `E_INTERNAL` with a generic message, unless it throws a `ReinsError`.
- **ui.click.** Resolves the handle, scrolls it into view, dispatches pointer and mouse
  events and the click. Disabled elements fail with `E_NO_TARGET`.
- **ui.type.** Focuses the element, optionally clears it, sets the value through the
  native setter and dispatches `input` and `change`. `enter` then sends Enter and
  submits the enclosing form. A private field fails with `E_DENIED` unless
  `policy.privateInput`.
- **ui.select.** Chooses an option of a `<select>` by value or label.
- **ui.scroll.** Scrolls the element or the page by `dx, dy`, to `top` or `bottom`, or
  brings `h` into `view`.
- **ui.key.** Dispatches one key from `UI_KEYS` on `h` or the focused element.
- **cursor.move.** Animates the virtual cursor to a target or, when
  `policy.coordinates`, to a point. Answers when the motion ends, or at once with
  `wait:false`. When the cursor is visible, `ui.click`, `ui.type` and `ui.select` glide
  it to their target first.
- **cursor.set.** Shows or hides the cursor, sets its label (at most 40 chars) and
  colour (`COLOR_PATTERN`).
- **show.toast / show.highlight / show.clear.** Driver-rendered overlays. Text is
  always inserted as text.
- **show.view.** Validates `data` against the view's schema and calls the app's
  renderer. This is how data reaches the screen without passing through a model.
- **nav.go.** Resolves `url` against the page. It MUST be same-origin, `http:` or
  `https:`, with a path under one of `policy.nav`. Otherwise `E_DENIED`. A navigation
  that reloads the page ends the surface session, and the agent attaches again.
- **read.** Visible text of an element or of the page, at most `max` characters
  (default 2000, cap 8000). Private and ignored subtrees are left out. Under
  `annotated` exposure only annotated regions are readable.
- **Targets.** `e12` is a handle from the tree. `#cart.checkout` is a
  `data-reins-id`. An unknown, detached or unexposed target is `E_NO_TARGET`. `ui.*`
  never accepts coordinates.
- **Ordering.** A surface runs commands that change the page one at a time, in arrival
  order. `observe`, `read` and `state.get` are answered immediately.
- **Pause.** While the user has paused control, every method outside
  `READ_ONLY_METHODS` fails with `E_PAUSED`.
- **Checks hold across waits.** A command that waited (for a cursor glide, a consent
  prompt, or the person to stop typing) checks again, right before it acts, that the
  grant is live, control is not paused and the indicator is usable. Stop or Pause
  pressed during a glide means the click never happens.
- **Private targets.** Every command that synthesises input (`ui.click`, `ui.type`,
  `ui.select`, `ui.key` on any key, `ui.scroll` aimed at an element), and a click on
  the label of a private control, fails with `E_DENIED` on a private target unless
  `policy.privateInput`.
- **Pointer stream.** `stream.open` fails with `E_DENIED` when `policy.coordinates` is
  off, at the hub and at the surface.

## 10. Observation

The UI tree is a flat list of `UiNode` in document order. `p` points at the nearest
exposed ancestor.

**What is exposed.** Under `auto`: interactive elements (buttons, links, inputs,
selects, textareas, elements with an interactive ARIA role or a `tabindex`), headings,
images with alt text, dialogs, live regions (`status`, `alert`), named landmarks and
forms, and every annotated element. Under `annotated`: only elements carrying
`data-reins-id` or `data-reins="expose"`. Under `none`: nothing.

**Never exposed.** The driver's own overlay; anything hidden (`hidden`, `inert`,
`aria-hidden="true"`, `display:none`, `visibility:hidden`); any subtree marked
`data-reins="ignore"`.

**Private.** `input[type=password]`, fields whose `autocomplete` is `cc-number`,
`cc-csc`, `cc-exp`, `cc-exp-month`, `cc-exp-year`, `one-time-code`, `current-password`
or `new-password`, and any subtree marked `data-reins="private"`. A private node
appears with state `private` and never carries `val`. Besides `private` it reports
only `disabled` and `focused`, never `checked` or `selected`. Its text is never
returned by `read`. Privacy is sticky: an element that was ever private stays private
for its lifetime, so a "show password" toggle that changes the input's type exposes
nothing.

**Hidden text.** Text of an element with `visibility: hidden` or `collapse` is left
out of `read` and out of names, while its visible descendants are still read.

**Fields.** `role` is the ARIA role, explicit or implied by the tag. `name` follows a
simplified accessible-name order: `data-reins-label`, `aria-label`, `aria-labelledby`,
`<label>`, `placeholder`, `alt`, `title`, text content. `val` is the current value of
a form control. Names are cut to 120 characters and values to 200.

**Handles** are `e` plus a base36 counter, assigned when an element is first seen and
kept for its lifetime.

**Revisions and deltas.** The surface keeps one revision counter for its tree and
remembers, per agent, the tree that agent last received. `observe` without `since`
returns a full snapshot. `observe {since}` where `since` equals the agent's last
revision returns `{base, ops}` with `set` and `del` operations. Any other `since`
returns a full snapshot. A subscribed agent gets `evt ui {rev}` when the tree changes,
at most once per 100 ms, and asks for the delta when it wants it.

**Applying a delta.** Ops apply in order. A `set` whose handle is already in the tree
replaces that node in place. A `set` with a new handle is inserted right after the
node of the preceding op when that op was a `set`, and at the front of the list
otherwise. To place a new node, a delta may therefore repeat an unchanged neighbour
as an anchor. `diffNodes` and `applyOps` implement this rule and every implementation
MUST use them, or match them exactly.

**Text rendering.** `renderTree` and `renderOps` turn observations into the compact
form a model reads, one node per line, children indented one space under `p`:

```
e1 heading "Brew Kiosk"
e2 button "Latte 4.50" #menu.latte
e3 textbox "Name" = "Dana" [focused]
 e4 checkbox "Extra shot" [checked]
```

Deltas use `+` for a new node, `~` for a replaced one and `-` for a removed handle.

**State.** An app exposes named state with a getter. `state.get` returns current
values. A subscribed agent gets `evt state {name, patch}`, an RFC 7396 merge patch
against the value that agent last received.

## 11. Cursor and the pointer stream

**One-shot motion.** `cursor.move` costs one message. The driver animates locally at
display rate along a curved path with ease-in-out timing. Without `ms` the duration
follows distance: `clamp(120 + 110 * log2(1 + d / 40), 120, 900)` milliseconds.

**Pointer stream.** For live trajectories an agent opens a channel with `stream.open`
and sends binary pointer frames (layout in `protocol.ts`). Points are viewport
fractions with a millisecond delta each. The stream is visual, like the rest of the
`cursor` scope.

*Credit.* The surface answers `stream.open` with an initial credit in points
(`PTR_INITIAL_CREDIT`). A sender MUST NOT have more unacknowledged points outstanding
than its credit. As the surface plays points back it returns credit with
`flow {ch, credit}`, batched: it sends a `flow` once at least a quarter of the window
has been consumed. The hub relays `flow` to the agent and closes a stream that
overruns its credit.

*Sender coalescing.* A sender that produces points faster than credit arrives keeps a
bounded backlog. On overflow it drops every second interior point and folds the
dropped `dt` into the next point, so the stroke keeps its shape and its total
duration. The first and last points are never dropped.

*Receiver playback.* The driver queues points and plays them on animation frames,
interpolating between points by `dt`. When the queue holds more than 120 ms of motion
it plays faster, in proportion to the lag and up to 4×, so the cursor converges on the
live position instead of falling behind.

*Drop policy.* Frames flagged `PTR_FLAG_DROPPABLE` MAY be dropped by the hub when the
surface's send buffer exceeds 256 KiB. A frame flagged `PTR_FLAG_END` is never dropped.
`seq` lets the receiver notice a gap, which it bridges with a straight segment.

*Rate.* The hub caps a stream at `policy.pointerRate` points per second and closes it
with `E_RATE` beyond that. Every forwarded frame costs at least one point of rate. A
frame with no points is dropped unless it carries `PTR_FLAG_END`. A stream whose
surface stops reading, so that more than 1 MiB is waiting to be sent, is closed.

**Command batching.** The driver runs queued commands at the start of each animation
frame and stops when the frame has used 6 ms, so a burst of commands never blocks
rendering. Cursor targets that arrive within the same frame collapse to the newest.

## 12. Policy

A `Policy` (see `protocol.ts`) is a profile plus overrides. Three profiles exist:

| | `open` | `guarded` | `kiosk` |
|---|---|---|---|
| intended for | local development | a person's own browser | unattended stations |
| attach | allow | confirm | allow, with a provisioned agent |
| safe / sensitive / dangerous | allow / confirm / confirm | allow / confirm / deny | allow / deny / deny |
| scopes | all | all | observe, act, cursor, show |
| exposure | auto | auto | annotated |
| raw coordinates | yes | yes | no |
| navigation | same origin | same origin | off |
| user controls | pause, stop | pause, stop | pause |

**Action decisions.** `decideAction` looks for an override in `policy.actions`: exact
name first, then the longest matching `prefix.*`. Without one it uses
`policy.risk[action.risk]`.

**Two enforcement points.** The hub evaluates its own policy on every request and
either refuses, forwards, or forwards with `c:1`. The surface evaluates the app's
policy and takes the stricter of its decision and `c:1`. Rate limits and grant expiry
are the hub's job. Exposure, privacy, consent and human control are the surface's.

**Consent.** A prompt names the agent, the scopes or the action, and shows the
arguments as text. It lives in a closed shadow root owned by the driver and accepts
only trusted input events, so an agent cannot approve its own request. An unanswered
prompt is a refusal after `consent.timeoutMs`. With `remember: session` an approved
action is not asked again under the same grant, unless the hub sent `c:1`. An app MAY
supply its own consent handler, for example an attendant PIN on a kiosk.

- *What is approved is what runs.* The prompt lists every argument. A long string is
  shortened on its own, with a marker saying how much is hidden. Invisible and
  direction-changing characters are shown escaped. Arguments that cannot be shown in
  full (more than 40 entries, nesting deeper than 4, or more than 6000 characters) are
  not put to the person at all: the request fails with `E_TOO_LARGE`.
- *Bounded.* One pending prompt per agent and four in total. More fail with `E_BUSY`.
- *No accidental approval.* Allow ignores clicks and keys for the first 500 ms after
  the prompt appears, and shows that it is not yet active.
- *Honest about the hub.* When the hub is unverified the prompt says so.

**Human control.** While an agent is attached the driver shows an indicator naming
it, with Pause and Stop when the policy enables them. Pause holds every command that
changes the page. Stop revokes the grant: the surface sends `evt grant {kind:"revoked"}`
and the hub ends the grant. After Stop, every later attach on that page needs the
person's approval until the page is reloaded. After any trusted pointer, key, wheel
or touch input the driver holds input-synthesising commands for `human.yieldMs` and
emits `evt user {kind:"override"}`.

The indicator has to stay visible and usable. A modal dialog or a fullscreen element
covers the rest of the page and makes it inert, so while one is open the driver moves
its overlay inside it. Whenever the overlay cannot be shown where the person can see
and use it, every method outside `READ_ONLY_METHODS`, and attach, fails with
`E_PAUSED`.

Toasts are agent-written, so each one carries a caption naming the agent that sent it.

**No code execution.** Nothing in the protocol evaluates agent-supplied code, HTML or
CSS. Agent text is inserted as text. The cursor colour is the only style value and
must match `COLOR_PATTERN`. URLs are restricted as in section 9.

## 13. Hub behaviour

- **Rate limits.** One token bucket per credential, surface and scope, sized by
  `policy.rates`, with a burst of one second, shared by all of that credential's
  sessions. Over the limit: `E_RATE`.
- **Capacity.** At most 64 surfaces, 32 agents, 4 sessions per credential and 8 open
  streams per agent by default. Beyond that: `E_BUSY`.
- **Surface events and listing.** An agent hears about a surface only if its
  credential may attach to it. Without a live grant that includes `observe`, the
  `SurfaceInfo` it gets is reduced: `url` is the origin and `title` is the app's name.
  The full URL and title go only to agents holding such a grant. `evt surface` with
  kind `added` or `gone` goes to every agent that may attach; `changed` goes only to
  agents holding a grant on that surface.
- **Audit.** The hub appends one record for each connection, attach, detach, grant
  end, every refused request, and every `act`, `ui.*`, `nav.*` and `show.view`
  request. A record has `seq`, `ts`, `kind`, agent, surface, method, action name,
  outcome, the SHA-256 of the canonical args, the duration, `prev` and `hash`.
  Arguments are logged as a digest, never in clear.
  - *Chain.* `hash = sha256(prev + "\n" + canonicalJson(record without hash))`, or an
    HMAC-SHA256 of the same input when the hub has an audit key. The unkeyed chain
    shows corruption and careless edits. Only the keyed chain shows an edit by
    someone who can write the file. Truncation shows only against the **head**
    (`{seq, hash}` of the last record), which the hub writes next to the log and
    which should be kept somewhere the log's writer cannot change. A hub refuses to
    continue a log whose chain or head does not verify.
  - *Recorded before it happens.* For a request that is audited when it succeeds, an
    `accepted` record is written before the request is forwarded, and the outcome
    record that follows refers to it with `ref`.
  - *Fail closed.* When the log cannot be written, or more than 1000 records are
    waiting, audited requests and attach fail with `E_INTERNAL`.
  - *Bounded.* At most 20 refusal records per second per connection and 20
    failed-connection records per second overall. The excess is counted and written
    as one `suppressed` record.
- **Shutdown.** The hub sends `bye {code:"OK"}` to every peer before closing.

## 14. Security requirements

The numbered rules an implementation MUST meet. `docs/SECURITY.md` has the threat
model behind them.

1. The hub listens on loopback only and validates `Host`, `Origin` and the remote
   address on every upgrade.
2. Agents authenticate with a 256-bit secret by HMAC challenge-response. The hub
   proves possession of the same secret. Every message of an authenticated session
   is sealed with a MAC bound to the handshake.
3. Secrets are never placed in URLs, never logged, and stored in files only the
   owner can read.
4. Surfaces are admitted by origin allowlist, and by key where the deployment
   requires it.
5. Every forwarded request is checked against a live grant, its scope and its rate.
6. The surface re-checks every request against the app's policy.
7. Arguments are validated against a schema before any handler runs. Undeclared
   properties are rejected.
8. No frame, argument or result can cause code, markup or style to be evaluated.
9. Private fields are never read and, by default, never written.
10. Consent and the control indicator are isolated from page scripts and styles and
    accept trusted input only.
11. A human can always see that an agent is attached. Pause and Stop work without the
    hub's cooperation.
12. Errors carry no internals. Observations are size-bounded.
13. The audit log is append-only and hash-chained, keyed where the deployment needs
    to detect edits, and the hub stops acting when it cannot record.
14. Everything a surface reports (names, values, text) is untrusted input to the
    agent and is presented to a model as data.

## 15. Reference implementation

Five packages. The public API of each is normative for this repository.

### `@reins/core` (isomorphic, no dependencies)

```ts
// everything in protocol.ts, plus:

// codec
encodeFrame(f: Frame): string
decodeFrame(text: string, maxBytes?: number): Frame            // throws ReinsError E_BAD_FRAME / E_TOO_LARGE
encodePointer(f: PointerFrame): Uint8Array                     // clamps x, y to 0..1 and dt to 0..65535
decodePointer(bytes: Uint8Array): PointerFrame                 // throws E_BAD_FRAME
binaryKind(bytes: Uint8Array): number
utf8Length(text: string): number

// schema
validate(schema: Schema | undefined, value: unknown): string | null   // null when valid, else "path: reason"
checkSchema(schema: unknown): string | null                           // is this a well-formed Schema
schemaSignature(schema: Schema | undefined): string                   // "(sku: "latte"|"mocha", qty?: int 1..9)"

// manifest
validateManifest(m: unknown): Manifest                         // throws E_BAD_ARGS / E_TOO_LARGE
canonicalJson(v: unknown): string
manifestDigest(m: Manifest): Promise<string>
renderCard(m: Manifest, ctx?: { surface?: SurfaceInfo; scopes?: Scope[]; policy?: Policy }): string

// policy
resolvePolicy(input?: PolicyInput): Policy                     // validated deep copy of a preset plus overrides
decideAction(policy: Policy, action: { name: string; risk: Risk }): Decision
stricter(a: Decision, b: Decision): Decision
capScopes(requested: Scope[], ...caps: (Scope[] | undefined)[]): Scope[]   // intersection, canonical order
methodScope(m: string): Scope | undefined
navAllowed(policy: Policy, url: string, pageUrl: string): boolean
originAllowed(origin: string, patterns: string[]): boolean

// observation
diffNodes(prev: UiNode[], next: UiNode[]): TreeOp[]
applyOps(nodes: UiNode[], ops: TreeOp[]): UiNode[]
renderTree(nodes: UiNode[]): string
renderOps(ops: TreeOp[], prev?: UiNode[]): string              // with `prev`, new (+) and replaced (~) nodes are told apart and anchors are hidden
renderObservation(o: Observation, prev?: UiNode[]): string     // header line plus tree or delta

// state deltas (RFC 7396)
mergeDiff(from: unknown, to: unknown): unknown                 // undefined when equal
mergeApply(target: unknown, patch: unknown): unknown

// flow control
class TokenBucket { constructor(ratePerSec: number, burst?: number, now?: () => number); take(n?: number): boolean }
class CreditWindow { constructor(initial?: number); readonly available: number; consume(n: number): boolean; grant(n: number): void }
class CreditGranter { constructor(window: number); consumed(n: number): number }   // returns credit to send now, or 0
class PointerCoalescer { constructor(maxBacklog?: number); push(p: PointerPoint): void; take(max: number): PointerPoint[]; readonly size: number; readonly dropped: number }
playbackRate(queuedMs: number): number                         // 1 up to 120 ms of lag, rising linearly to 4 at 600 ms

// crypto (WebCrypto)
randomToken(bytes?: number): string
b64urlEncode(bytes: Uint8Array): string
b64urlDecode(text: string): Uint8Array
sha256(data: string | Uint8Array): Promise<string>             // base64url
hmacSha256(key: string, msg: string): Promise<string>          // base64url
timingSafeEqual(a: string, b: string): boolean
peerProof(key: string, f: { role: Role; kid: string; nonce: string; cnonce: string }): Promise<string>
hubProof(key: string, f: { role: Role; kid: string; nonce: string; cnonce: string }): Promise<string>

// links
linkPair(): [Link, Link]                                       // in-memory, ordered, asynchronous delivery
wsLink(ws: WebSocketLike): Promise<Link>                       // resolves when the socket is open
portLink(port: MessagePortLike): Link

// rpc
class Peer {
  constructor(link: Link, handlers: PeerHandlers, opts?: { limits?: Partial<Limits>; now?: () => number })
  request<R = unknown>(m: string, p?: object, opts?: { timeoutMs?: number; ag?: string; c?: 1 }): Promise<R>
  event(topic: Topic, d?: unknown, extra?: { s?: string; ag?: string }): void
  sendBinary(bytes: Uint8Array): void
  flow(ch: number, credit: number): void
  ping(timeoutMs?: number): Promise<number>                    // round-trip time in ms
  bye(code?: ErrorCode | 'OK', msg?: string): void             // sends bye and closes
  readonly closed: boolean
  readonly lastSeen: number
  readonly bufferedAmount: number
}
interface PeerHandlers {
  request?(m: string, p: Record<string, unknown>, frame: ReqFrame): unknown | Promise<unknown>   // throw ReinsError to refuse
  event?(frame: EvtFrame): void
  binary?(bytes: Uint8Array): void
  flow?(frame: FlowFrame): void
  close?(code: ErrorCode | 'OK' | 'E_GONE', msg?: string): void
}
clientConnect(link: Link, hello: { role: Role; name: string; kid?: string; key?: string; surface?: SurfaceHello }, opts?: { timeoutMs?: number }): Promise<{ welcome: WelcomeFrame; link: Link; sealed: boolean }>
clientHandshake(link, hello, opts?): Promise<WelcomeFrame>     // unauthenticated sessions only; rejects when given a key

// sealed sessions
deriveSealKeys(key: string, t: { nonce; cnonce; helloText; welcomeText }, side: 'peer' | 'hub'): Promise<SealKeys>   // directional keys from the secret and the handshake
sealLink(link: Link, keys: SealKeys): Link                     // a Link that seals what it sends and opens what it receives
hubSeal(link: Link, handshake: { key; nonce; cnonce; helloText; welcomeText }, opts?): Promise<Link>   // the hub's half, with key confirmation
```

`clientConnect` runs the handshake and, when a key was used, returns the sealed link
after key confirmation. Build the `Peer` on the link it returns.

`Peer` answers `ping` itself, turns a thrown `ReinsError` into an error response and
anything else into `E_INTERNAL`, fails pending requests with `E_GONE` when the link
closes, and closes the link on a malformed frame. It runs no timers of its own: the
owner of a connection (broker, driver, agent client) sends `ping` when the link has
been idle for `heartbeatMs` and drops a peer whose `lastSeen` is older than
2.5 × `heartbeatMs`.

### `@reins/hub`

```ts
// @reins/hub/broker: isomorphic, runs in Node and in a page
interface AgentCredential { kid: string; key: string; name?: string; scopes?: Scope[]; origins?: string[]; surfaces?: string[]; maxSessions?: number }
interface BrokerConfig {
  name?: string
  agents: AgentCredential[]
  surfaces: { origins: string[]; requireKey?: boolean; keys?: Record<string, string>; pins?: Record<string, string> }
  policy?: PolicyInput
  limits?: Partial<Limits>
  audit?: AuditSink
  auditKey?: string                              // keys the audit chain with HMAC-SHA256
  maxSurfaces?: number; maxAgents?: number; maxStreams?: number
  now?: () => number
}
interface LinkMeta { origin?: string; remote?: string }
interface AuditSink { write(record: AuditRecord): void }   // throwing means the log is unavailable
class Broker {
  constructor(config: BrokerConfig)              // throws on keys shorter than 32 characters
  accept(link: Link, meta?: LinkMeta): void      // runs the hub side of the handshake, then serves the peer
  info(): HubInfo
  auditHead(): { seq: number; hash: string } | undefined
  flushAudit(): Promise<void>
  close(): void
}
memoryAudit(): AuditSink & { records: AuditRecord[] }
verifyAuditChain(records: AuditRecord[], opts?: { key?: string; head?: { seq: number; hash: string } }): Promise<{ ok: boolean; badSeq?: number }>

// @reins/hub: Node only
interface HubOptions extends BrokerConfig { host?: string; port?: number; auditFile?: string }
startHub(opts: HubOptions): Promise<{ broker: Broker; port: number; url: string; close(): Promise<void> }>
fileAudit(path: string, opts?: { key?: string; head?: { seq: number; hash: string } }): AuditSink   // verifies an existing log first, throws if it is broken
```

CLI: `reins-hub [--port 7346] [--profile open|guarded|kiosk] [--allow-origin <origin>]...
[--config hub.json] [--token-file <path>] [--surface-key <appId>=<path>]... [--require-key]
[--audit <path>] [--audit-key-file <path>]`. With no agent configured it creates one
credential (`kid` `default`) and writes the secret to the token file (default
`.reins/token`). Secret files that do not exist are created with a random key. Secret
files and the audit log are restricted to the current user, by file mode on POSIX and
by ACL on Windows. The hub prints file paths, never secrets. With `--audit` it keeps
the chain's head in `<path>.head`.

### `@reins/driver` (browser)

```ts
createDriver(options: {
  app: AppInfo
  hub?: string                       // ws URL, default ws://127.0.0.1:7346
  link?: Link                        // use this link instead of a WebSocket
  key?: string                       // surface key, when the hub requires one
  policy?: PolicyInput               // default 'guarded'
  consent?: (req: ConsentRequest) => Promise<boolean>
  indicator?: boolean                // default true
  reconnect?: boolean                // default true, with backoff 0.5 s to 10 s
  root?: Element                     // subtree to expose, default document.body
}): Driver

interface Driver {
  action<A = any>(def: ActionDef, handler: (args: A, ctx: CommandContext) => unknown | Promise<unknown>): this
  view<D = any>(def: ViewDef, render: (data: D, ctx: CommandContext) => unknown | Promise<unknown>): this
  state(name: string, get: () => unknown, description?: string): this
  notify(name?: string): void        // an exposed state changed
  connect(): Promise<void>           // resolves once the hub has welcomed the surface
  disconnect(): void
  on(event: 'status' | 'attach' | 'detach' | 'command', fn: (e: any) => void): () => void
  readonly status: 'idle' | 'connecting' | 'ready' | 'controlled' | 'paused' | 'offline'
  readonly manifest: Manifest
  readonly policy: Policy
  readonly hubVerified: boolean      // the session is sealed, or the app supplied the link
  pause(): void; resume(): void; stop(): void
}
interface CommandContext { agent: AgentInfo; scopes: Scope[] }
interface ConsentRequest { kind: 'attach' | 'action'; agent: AgentInfo; scopes?: Scope[]; action?: ActionDef; args?: unknown; reason?: string; hubVerified?: false }
```

Actions, views and state are registered before `connect()`. `createDriver` throws
when the profile is `kiosk` and the driver would dial a hub without a `key`.

### `@reins/agent` (Node and browser)

```ts
connect(options: { url?: string; link?: Link; kid?: string; key?: string; name?: string }): Promise<ReinsClient>

interface ReinsClient {
  readonly session: string
  info(): Promise<HubInfo>
  surfaces(): Promise<SurfaceInfo[]>
  attach(s: string, opts?: { scopes?: Scope[]; reason?: string }): Promise<SurfaceHandle>
  ping(): Promise<number>
  on(event: 'surface' | 'close', fn: (e: any) => void): () => void
  close(): void
}
interface SurfaceHandle {
  readonly info: SurfaceInfo; readonly manifest: Manifest; readonly grant: Grant
  card(): string                                   // the prompt card
  observe(opts?: { full?: boolean; boxes?: boolean }): Promise<Observation>   // tracks `since` itself
  observeText(opts?: { full?: boolean }): Promise<string>
  read(h?: Target, max?: number): Promise<string>
  state(name?: string): Promise<Record<string, unknown>>
  act<R = unknown>(action: string, args?: object): Promise<R>
  click(h: Target): Promise<void>
  type(h: Target, text: string, opts?: { clear?: boolean; enter?: boolean }): Promise<void>
  select(h: Target, value: string): Promise<void>
  scroll(opts: { h?: Target; dx?: number; dy?: number; to?: 'top' | 'bottom' | 'view' }): Promise<void>
  key(key: UiKey, h?: Target): Promise<void>
  cursor: { move(to: Target | Point, opts?: { ms?: number; wait?: boolean }): Promise<Point>; show(label?: string, color?: string): Promise<void>; hide(): Promise<void> }
  show: { toast(text: string, kind?: ToastKind, ms?: number): Promise<void>; highlight(h: Target, label?: string, ms?: number): Promise<void>; view(view: string, data?: unknown): Promise<unknown>; clear(): Promise<void> }
  go(url: string): Promise<void>
  pointer(): Promise<PointerStream>
  subscribe(topics: Topic[]): Promise<void>
  on(event: Topic, fn: (d: any) => void): () => void
  detach(): Promise<void>
}
interface PointerStream { push(x: number, y: number, dt?: number): void; end(): Promise<void>; readonly stats: { sent: number; dropped: number } }
```

`connect` reads the key from `options.key`, else `REINS_TOKEN`, else the file named by
`REINS_TOKEN_FILE`, else `.reins/token` (Node only). CLI: `reins surfaces | card |
observe | act <name> [json] | click <h> | type <h> <text> | move <h> | toast <text>`.

### `@reins/mcp`

A stdio MCP server over the agent SDK. Eight tools, kept small so their definitions
cost few tokens:

| tool | does |
|---|---|
| `reins_surfaces` | list surfaces |
| `reins_attach` | attach and return the prompt card |
| `reins_observe` | compact tree, or the delta since the last call |
| `reins_act` | call an app action |
| `reins_ui` | click, type, select, scroll, key |
| `reins_cursor` | move, show, hide |
| `reins_show` | toast, highlight, view, clear. `file` sends a JSON file's content to a view without the model reading it |
| `reins_batch` | run several of the above in one call |

Tool results that carry text a page or the hub supplied (observations, action
results, surface listings, relayed error messages) are marked as page data. The
scopes the server was started with are a ceiling: a tool call cannot request more.

## 16. Versioning

`challenge.v` lists what the hub speaks. The peer picks one and states it in `hello.v`.
No common version is `E_VERSION`. Within a version, receivers ignore unknown fields on
frames and unknown event topics, and refuse unknown methods with `E_UNKNOWN_METHOD`.
