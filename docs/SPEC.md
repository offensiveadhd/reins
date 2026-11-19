# Reins Protocol 0.1

Reins lets an AI agent drive a web app that is running in a browser tab: read what is
on screen, call the app's own actions, move a visible cursor, and put data in front of
the user. The app decides what an agent may do, the user can watch and stop it, and a
kiosk can lock it down to a fixed allowlist.

The wire types are in [`packages/core/src/protocol.ts`](../packages/core/src/protocol.ts).
This document describes the behaviour behind them. The words MUST, SHOULD and MAY are
normative.

Conventions: a size in bytes counts the UTF-8 bytes of text. A length in characters counts
UTF-16 code units unless code points are named. Strings that are hashed or MACed are
taken as their UTF-8 bytes. base64url is RFC 4648 section 5 without padding.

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
messages until a handler is assigned, at most 4096 messages and 16 MiB; past either bound
it drops the queue and closes.

## 4. Framing

**Text frames** are JSON objects with a `t` field: `challenge`, `hello`, `welcome`,
`req`, `res`, `evt`, `flow`, `ping`, `pong`, `bye`.

**Binary frames** start with a kind byte. The only kind in 0.1 is the pointer frame
(section 11).

Limits (`DEFAULT_LIMITS`): text frame 256 KiB (`maxText`), binary frame 16 KiB
(`maxBinary`), `heartbeatMs` 15 000, `reqTimeoutMs` 15 000, `consentTimeoutMs` 60 000. The
hub announces its limits in `welcome`. A size limit applies to a frame after its seal
(section 5) is removed. A receiver MUST close with `E_TOO_LARGE` on an oversize frame
and with `E_BAD_FRAME` on a frame that is not valid JSON, has an unknown `t`, or lacks
a required field. To close with a code is to send `bye {code}` and then close the
transport. A message too large for the transport to take at all (the hub's WebSocket
accepts the frame limit plus a seal MAC: 44 more characters of text, 32 more bytes of
binary) is closed by the transport without a `bye`, with WebSocket close code 1009.
Decoding validates shape: field presence and primitive types.

## 5. Handshake and authentication

```
hub  → peer   challenge { v:["0.1"], nonce, hub }
peer → hub    hello     { v, role, name, cnonce, auth?, surface? }
hub  → peer   welcome   { v, session, role, limits, proof? }      or   bye { code }
```

- `nonce` and `cnonce` are 32 random bytes, base64url, fresh per connection.
- `auth.proof = b64url(HMAC-SHA256(key, "reins.v1.auth\n" + role + "\n" + kid + "\n" + nonce + "\n" + cnonce))`.
  The key is the UTF-8 bytes of the shared secret and the message the UTF-8 bytes of
  the string, so a non-ASCII `kid` is hashed as UTF-8. A field that contains a line feed,
  or that is not well-formed Unicode, makes the proof fail. Secrets are 32 random bytes, base64url. A secret never appears
  in a URL or a log.
- When the peer authenticated, `welcome.proof` is the same HMAC with the context
  `reins.v1.hub`. A peer that holds a key MUST verify it and close on mismatch. This
  defeats a process squatting on the hub's port.
- The hub compares proofs in constant time, answers a failed hello with
  `bye {code:"E_AUTH"}`, and closes. A peer that sends anything but `hello` first, or
  takes longer than 5 s, is closed. Until a connection has authenticated, the hub holds
  at most 16 inbound messages and 64 KiB from it, and closes it beyond that.
- A failed proof (a missing or wrong proof, an unknown `kid`) is answered after a delay:
  200 ms, doubling with each failure in the last minute, up to 3 s. Nothing more the
  peer sends is kept; only its handshake slot is held until the delayed `E_AUTH`. A
  correct proof is never delayed and never refused because others failed. At most 16
  handshakes may be pending or waiting out a delay; further connections are closed with
  `E_BUSY`.
- Keys shorter than 32 characters are rejected when the hub is configured.

**Sealed sessions.** When a peer authenticated with a key, every message after
`welcome` is sealed in both directions. A process relaying the connection cannot inject,
alter or reorder a message or replay one, and cannot drop one unless it also withholds
everything after it in that direction: the next message fails to verify. Withholding the
last messages of a direction is not detected; neither end notices until the heartbeat
(section 6) drops the silent peer.

- Both sides derive one key per direction from the shared secret and the transcript
  of the handshake:
  `th = b64url(SHA-256(L(c) || c || L(h) || h || L(w) || w))` and
  `k = HMAC-SHA256(key, context + "\n" + nonce + "\n" + cnonce + "\n" + th)`,
  where c, h and w are the UTF-8 bytes of the `challenge`, `hello` and `welcome` frame
  texts exactly as sent, and L(x) is the byte length of x as an unsigned 32-bit
  big-endian integer. The context is `reins.v1.seal.peer` for what the peer sends and
  `reins.v1.seal.hub` for what the hub sends, and `k` is the raw 32-byte HMAC output.
  Both ends MUST derive the keys exactly this way, so that they agree only if both saw
  the same three frames.
- Each direction counts its messages from 0. The MAC of a message is
  `HMAC-SHA256(k, u64be(seq) || kind || payload)`, with kind `0x74` for text and `0x62`
  for binary; the payload of a text message is its UTF-8 bytes. The counter is never
  sent.
- A sealed text message is the base64url MAC (43 characters), `.`, then the text. A
  sealed binary message is the bytes followed by the 32 MAC bytes.
- A message that does not verify closes the connection and is not delivered.
- Text that is not well-formed Unicode (it holds a lone surrogate) MUST NOT be sealed or
  opened: a sender refuses to seal it, a receiver treats it as a message that does not
  verify, and a transcript text that is not well-formed fails the session with `E_AUTH`.
- **Key confirmation.** Right after `welcome` the peer sends a sealed `ping`. The hub
  answers with a sealed `pong` and only then registers the peer and acts on anything
  that was in `hello`. The peer treats the session as established only when that
  `pong` verifies. Either side gives up after 5 s.

**Agents** MUST authenticate. Each agent credential has a `kid`, a key, and optional
caps: allowed scopes, allowed surface origins, a session limit (4 by default). If the
connection carries an `Origin` header (the agent is a browser page), that origin MUST
be listed on the credential (else `E_ORIGIN`). The name shown to users is the
credential's `name` when the operator set one, otherwise the name the agent declared,
with control characters (`\p{Cc}`) and the bidirectional marks and overrides (U+200E,
U+200F, U+202A to U+202E, U+2066 to U+2069) removed and cut to 64 code points.

**Surfaces** are identified by origin. The hub takes the origin from the WebSocket
`Origin` header, or from the embedding code for in-page links, and MUST find it in the
configured allowlist (else `E_ORIGIN`). Entries are exact origins, `scheme://host:*` for
any port, or `*`. `hello.surface.url` MUST have that origin. A hub MAY hold surface keys
by app id (`kid` = app id). A surface whose manifest claims an app id the hub holds a key
for MUST prove that key, whether or not the hub sets `requireKey`; without a proof it is
refused with `E_AUTH` ("surface key required"). `requireKey` also refuses every surface
without a key, and kiosk deployments SHOULD set it, because a local non-browser process
can forge an `Origin` header. `SurfaceInfo.verified` is true only for a surface that
proved a key. A hub MAY pin an app id to a manifest digest and refuse a surface whose
manifest differs (`E_DENIED`). Pinning catches a modified build of the app. It does not
stop a forger, who can copy the manifest.

A surface that holds no key cannot check the hub's proof, so it cannot tell the hub
from another process listening on the same port. Such a surface treats the hub as
**unverified**: it never accepts an attach silently (the decision is at least
`confirm`), and it tells the user so in the consent prompt and in the indicator. The
kiosk profile has nobody to ask, so a kiosk surface MUST hold a key. A link the app
built itself (the in-page transport) counts as verified.

Session ids (`a1`, `s1`) are labels. Nothing is authorised by knowing one. They are
assigned in sequence (`s1`, `s2`, ...), so an id reveals how many sessions of its kind
connected before it; this is accepted.

Either side sends `bye` before closing on purpose.

## 6. Requests, responses, events

`req {id, m, p}` is answered by exactly one `res {re, ok, r}` or
`res {re, ok:false, e:{code, msg}}`. Ids count up from 1 per sender per connection.
Error messages are short and safe to show to a model. They never contain stack traces,
file paths or secrets. The codes (`ERROR_CODES`):

| code | meaning |
|---|---|
| `E_BAD_FRAME` | malformed frame, unknown frame type, a frame out of place |
| `E_VERSION` | no protocol version in common |
| `E_AUTH` | missing or wrong proof, surface key required, key confirmation failed |
| `E_ORIGIN` | the connection's origin, or `hello.surface.url`, is not allowed for the role |
| `E_TOO_LARGE` | a frame, request, manifest, result or set of consent arguments over its limit |
| `E_UNKNOWN_METHOD` | the method does not exist |
| `E_BAD_ARGS` | params fail validation |
| `E_NO_SURFACE` | no such surface id, or a surface the credential may not attach to |
| `E_NOT_ATTACHED` | no live grant for this surface |
| `E_SCOPE` | the grant lacks the method's scope, or no requested scope is permitted |
| `E_DENIED` | policy says no |
| `E_CONSENT` | the person refused, or the prompt timed out |
| `E_PAUSED` | control is paused, the indicator cannot be shown, or the person is using the page |
| `E_RATE` | a rate or admission limit, or a consent cool-off |
| `E_NO_TARGET` | the target is not a live, exposed, enabled element, or is read-only |
| `E_TIMEOUT` | the other side did not answer in time |
| `E_GONE` | the other side disconnected |
| `E_BUSY` | a capacity, a pending attach or consent prompt, or a peer that does not read |
| `E_INTERNAL` | an unexpected failure, the audit log unavailable, a result that is not JSON |

`bye` also takes `OK`. A receiver reads an unknown code in a `res` as `E_INTERNAL` and in
a `bye` as `E_GONE`.

An agent addresses a surface with `p.s`. The hub answers the methods in `HUB_METHODS`
itself: `hub.info`, `surfaces.list`, `surface.attach`, `surface.detach`, `stream.open`
and `stream.close`. Every other method is forwarded: the hub checks the grant, the scope
(`METHOD_SCOPE`) and the rate limit, strips `s`, and sends the request to the surface
with `ag` set to the agent's session id, and `c:1` when the hub policy demands a human
confirmation. The surface's answer is relayed back unchanged. An unknown method is
answered `E_UNKNOWN_METHOD` before any parameter is checked. A surface id that does not
exist, and one naming a surface the credential may not attach to, get the same answer on
every method that takes `s`: `E_NO_SURFACE`, with the same message. Params that cannot be
put in canonical JSON (section 7), because they are nested more than 100 levels deep, are
refused with `E_BAD_ARGS` and not forwarded.

A request waits `reqTimeoutMs` for its answer. Where a consent prompt may be involved
the wait is longer: the hub gives the surface `consentTimeoutMs` more (`attach`,
`act`), and an agent gives the hub one `reqTimeoutMs` more than that (`surface.attach`,
`act`), which is 2 × `reqTimeoutMs` + `consentTimeoutMs`, 90 s with the default limits.
The agent so outwaits the hub, and how a slow prompt ended is the hub's answer, not
the agent's own timer. On timeout the asker gets `E_TIMEOUT`. When a surface
disconnects, its pending requests fail with `E_GONE`.

`E_TIMEOUT` on `surface.attach` or `act` says that the surface did not answer within
the hub's wait. A prompt nobody answers ends as `E_CONSENT` after
`consent.timeoutMs`, which is normally well inside that wait. It is not when the prompt
first waited its turn behind another one (each prompt gets its full
`consent.timeoutMs` from the moment it is shown), when the app set
`consent.timeoutMs` above the hub's `consentTimeoutMs`, or when the page ran its
timers late, as a browser may make a tab in the background do. In each case nobody
approved the request. The prompt can still be on the page, though, and a request
approved there later still takes effect: an action runs. An agent SHOULD treat this
`E_TIMEOUT` as a prompt nobody answered: ask the person to bring the page to the
front, then ask again. While the earlier prompt is up the new request is answered
`E_BUSY`. Before repeating an action that is not safe to run twice, the agent SHOULD
observe whether it ran.

Events are `evt {topic, d}`. A surface addresses one agent with `ag`, or omits it to
reach every attached agent. The hub adds `s` when it relays, and relays an event only to
live grants with the scope its topic needs: `ui`, `state` and `nav` need `observe`, and
`user` goes to every live grant. A `grant` event from a surface is a revocation
(section 8) and is not relayed. `surface` events come from the hub alone; one sent by a
surface is dropped, as is an event with an unknown topic. Agents opt into `ui`, `state`,
`user` and `nav` with `sub`. `grant` and `surface` events need no subscription.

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
hub validates it and computes `digest`, the base64url SHA-256 of its canonical JSON.

**Canonical JSON** (also used by the audit log) is JSON without whitespace, with object
keys sorted by UTF-16 code units, strings and finite numbers written as ECMAScript
`JSON.stringify` writes them (the shortest form that reads back as the same number, so
`1e+21`, `0.1`, and `0` for -0), other numbers as `null`, and properties whose value is
undefined left out. For JSON input this is the serialisation of RFC 8785. A value nested
more than 100 levels deep has no canonical JSON.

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

Rendering, line by line: `# Reins surface`, then ` <s>` when the surface is known, then
`: <app.name>`, ` <app.version>` if there is one, and ` (<app.id>)`; the app description,
if any; `origin <origin>` (when the surface is known), `profile <profile>` and
`scopes <scopes>` (when the granted scopes are known, in canonical order), joined by
` | `; the fixed line shown above. Then, for each of actions, views and state that is
not empty, an empty line, the heading (`## actions`, `## views`, `## state`) and one
line per entry in manifest order. An action line is the name, its signature,
` -> <returns>` if any, ` [<decision>]` unless the decision is `allow`, and
`. <description>`. A view line is the name, its signature and `. <description>`. A state
line is `<name>: <description>`, or the name alone. Free text is put on one line first:
every run of whitespace and control characters becomes one space and the ends are
trimmed. The manifest behind the example is in `conformance/vectors/manifest.json`.

Signature syntax: the params of an object schema in declaration order inside
parentheses, `()` without params. Each is `name: type`, with `?` after the name when it
is not required. Types: enums as JSON strings joined by `|`, `str`, `int` and `num` with
` a..b` when a range is given (either end may be missing), `bool`, `[T]` for arrays,
`{name: T, ...}` for objects. The decision tag is what policy says for that action.
`allow` has no tag.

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
   `{grant, surface, manifest}`. An answer that is malformed, or grants none of the
   scopes asked for, is `E_INTERNAL` or `E_SCOPE`, and the hub sends the surface
   `detach {why:"hub"}`.

Attach is bounded, because each one may put a prompt in front of a person. The hub
forwards one attach at a time per credential and surface, across all of the
credential's sessions (`E_BUSY` for another), and allows a credential a burst of 3
attaches per surface, then one every 2 s (`E_RATE`). When an agent session disconnects
while its attach is pending, the hub sends the surface `detach {why:"agent"}`, which
withdraws the prompt. The surface asks even when its policy says `allow` if the hub is
unverified, or if the user has pressed Stop, or a revocation after refusals (section 12)
has happened, since the page loaded.

One agent holds at most one grant per surface. Attaching again replaces it. A grant
ends, and the hub tells each side, as follows:

| the grant ends because | the surface gets | the agent gets |
|---|---|---|
| the agent sends `surface.detach` | `detach {why:"agent"}` | the answer `{}` |
| the agent disconnects | `detach {why:"agent"}` | |
| the surface disconnects | | `evt surface {kind:"gone"}`, like every agent that may attach to it |
| it reaches `exp`, or `idleMs` passes without a request | `detach {why:"expired"}` | `evt grant {kind:"expired"}` |
| the surface sends `evt grant {kind:"revoked"}` (Stop, or refusals, section 12), with `ag` for one agent, without for all | | `evt grant {kind:"revoked"}` |
| a new attach by the same agent replaces it | | the new attach result |

A request without a live grant fails with `E_NOT_ATTACHED`. A request whose scope the
grant lacks fails with `E_SCOPE`.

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
  schema (`E_BAD_ARGS` with the failing path). A request without `args` carries no
  arguments: it is validated as `{}`, which is also what the handler is given, so an
  action that requires no property runs and a missing required property is reported
  by its path. Policy decides by the action's risk and
  overrides: `deny` is `E_DENIED`; `confirm`, or a request carrying `c:1`, shows a
  consent prompt and a refusal is `E_CONSENT`. Then the handler runs. Its result MUST
  be JSON and at most 32 KiB: a larger one is `E_TOO_LARGE`, a value JSON cannot hold
  (a cycle, a BigInt) is `E_INTERNAL` ("result is not JSON"), and parts that
  `JSON.stringify` drops (undefined, functions) are left out. A handler that throws
  yields `E_INTERNAL` with a generic message, unless it throws a `ReinsError`.
- **ui.click.** Resolves the handle, scrolls it into view, dispatches pointer and mouse
  events and the click. Disabled elements fail with `E_NO_TARGET`.
- **ui.type.** Focuses the element, optionally clears it, sets the value through the
  native setter and dispatches `input` and `change`. `enter` then sends Enter and
  submits the enclosing form. A private field fails with `E_DENIED` unless
  `policy.privateInput`. A target that takes no text is `E_BAD_ARGS`; a read-only
  (`readonly`, `aria-readonly="true"`) or disabled one is `E_NO_TARGET`.
- **ui.select.** Chooses an option of a `<select>` by value or label.
- **ui.scroll.** Scrolls the element or the page by `dx, dy`, to `top` or `bottom`, or
  brings `h` into `view`.
- **ui.key.** Dispatches one key from `UI_KEYS` on `h` or the focused element.
  Backspace, Delete and Space on a read-only or disabled target fail as `ui.type` does
  (`E_NO_TARGET`). Tab moves focus as the browser would among exposed elements, and
  never to a private one unless `policy.privateInput`.
- **cursor.move.** Animates the virtual cursor to a target or, when
  `policy.coordinates`, to a point. Answers when the motion ends, or at once with
  `wait:false`. When the cursor is visible, `ui.click`, `ui.type` and `ui.select` glide
  it to their target first.
- **cursor.set.** Shows or hides the cursor, sets its label and colour
  (`COLOR_PATTERN`). A label longer than 40 characters is `E_BAD_ARGS`.
- **show.toast / show.highlight / show.clear.** Driver-rendered overlays. Text is
  always inserted as text.
- **show.view.** Validates `data` against the view's schema and calls the app's
  renderer. A request without `data`, for a view whose schema is an object, is
  validated as `{}` and the renderer is given `{}`. This is how data reaches the
  screen without passing through a model.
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
  `READ_ONLY_METHODS` (`observe`, `read`, `state.get`, `sub`, `unsub`) fails with
  `E_PAUSED`.
- **Prompt up.** While a consent prompt is showing or queued, every method outside
  `READ_ONLY_METHODS`, from every agent, fails with `E_BUSY`, and pointer frames are
  dropped (their credit is returned). `attach`, `detach` and `stream.close` still work.
  The page cannot change between the person reading a prompt and answering it.
- **Checks hold across waits.** A command that waited (for a cursor glide, a consent
  prompt, or the person to stop typing) checks again, right before it acts, that the
  grant is live, control is not paused, no consent prompt is up (except for the action
  just approved) and the indicator is usable. Stop or Pause pressed during a glide means
  the click never happens.
- **Private targets.** Every command that synthesises input (`ui.click`, `ui.type`,
  `ui.select`, `ui.key` on any key, `ui.scroll` aimed at an element), and a click on
  the label of a private control, fails with `E_DENIED` on a private target unless
  `policy.privateInput`. So does a command that would change a private control it does
  not target: `ui.type` with `clear` on an editable element that contains private
  elements, a radio whose group has a private member, and a reset control whose form
  holds a private field.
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
nothing. It also survives a node swap. A text field (a `textarea`, an `input` of type
text, search, email, tel, url, password or number, or a `contenteditable` element) is
private for its lifetime when it has the same non-empty `id`, `name` or `data-reins-id`
as one of the last 32 private text fields that left the document, or when it is
inserted under the same parent as one of them within one second of its removal.

**Hidden text.** Text of an element with `visibility: hidden` or `collapse` is left
out of `read` and out of names, while its visible descendants are still read.

**Fields.** `role` is the ARIA role, explicit or implied by the tag. `name` follows a
simplified accessible-name order: `data-reins-label`, `aria-label`, `aria-labelledby`,
`<label>`, `placeholder`, `alt`, `title`, text content. A `<label>` or an
`aria-labelledby` reference counts only when it is inside the root and neither it nor an
ancestor is private, ignored, hidden or inert. A node inside a private subtree, or itself
marked `data-reins="private"`, is named only by `data-reins-label`. A field that is
private for another reason (its type, its `autocomplete`, a swap) is named by its
attributes and labels, never by `alt`, its value or its content. `val` is the current
value of a form control. Names are cut to 120 characters and values to 200, never inside
a surrogate pair.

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
otherwise. A `del` removes the node with its handle, and does nothing when there is
none; either way a new handle right after it goes to the front. To place a new node, a
delta may therefore repeat an unchanged neighbour as an anchor. A sender emits only
`set` and `del`: `diffNodes` first deletes every handle that is gone or has moved (is
not on a longest run of surviving nodes that keep their old order), then
walks the new tree in order, sending every node that changed, moved or is new, each moved
or new node right after a `set` of its predecessor (the first node of the tree right
after the deletes). `diffNodes` and `applyOps` implement this
rule and every implementation MUST use them, or match them exactly.

**Text rendering.** `renderTree` and `renderOps` turn observations into the compact
form a model reads, one node per line, children indented one space under `p`:

```
e1 heading "Brew Kiosk"
e2 button "Latte 4.50" #menu.latte
e3 textbox "Name" = "Dana" [focused]
 e4 checkbox "Extra shot" [checked]
```

A node line is the handle and the role, then ` "<name>"` when the name is not empty,
` #<id>`, ` = "<val>"`, ` [<states>]` (space-separated) and ` @x,y,w,h`, each only when
present. Names and values are JSON strings. The handle, role, id and states are printed
bare when they match `[A-Za-z0-9_][A-Za-z0-9_.:-]*`, and as JSON strings otherwise.
Delta lines are `+ <node line>` for a new node, `~ <node line>` for a replaced one and
`- <h>` for a removed handle. A handle deleted and set again in the same delta (a move)
shows only its `~` line. Rendered against the tree the delta applies to, an anchor that
changes nothing shows no line.

**State.** An app exposes named state with a getter. `state.get` returns current
values. A subscribed agent gets `evt state {name, patch}`, an RFC 7396 merge patch
against the value that agent last received. A merge patch cannot express a property
whose value is null, so such a property reads as absent, in the value last sent as in
the new one: a state that differs from the last one only in null properties, or not at
all, produces no event.

## 11. Cursor and the pointer stream

**One-shot motion.** `cursor.move` costs one message. The driver animates locally at
display rate along a curved path with ease-in-out timing. Without `ms` the duration
follows distance: `clamp(120 + 110 * log2(1 + d / 40), 120, 900)` milliseconds.

**Pointer stream.** For live trajectories an agent opens a channel with `stream.open`
and sends binary pointer frames. Points are viewport fractions with a millisecond delta
each. The stream is visual, like the rest of the `cursor` scope. The frame layout, with
every integer little-endian:

| offset | size | field |
|---|---|---|
| 0 | u8 | kind: `0x01` (`BIN_POINTER`) |
| 1 | u8 | flags: `0x01` `PTR_FLAG_DROPPABLE`, `0x02` `PTR_FLAG_END` |
| 2 | u16 | `ch`, the channel `stream.open` returned |
| 4 | u32 | `seq` of the first point; each later point adds 1 |
| 8 | u16 | `n`, the number of points |
| 10 | 6 × n | the points, each u16 `x`, u16 `y`, u16 `dt` |

A fraction f is sent as round(f × 65535) after clamping f to 0..1 (a non-finite f as 0),
rounding halves up, and read back as u / 65535. `dt` is milliseconds since the previous
point, rounded and clamped to 0..65535. A frame holds at most 2729 points (16 KiB). A
binary frame whose kind is not `0x01`, or whose length is not exactly 10 + 6 × n, is
not a pointer frame and is dropped.

*Credit.* The surface answers `stream.open` with an initial credit in points
(`PTR_INITIAL_CREDIT`, 512). A sender MUST NOT have more unacknowledged points
outstanding than its credit. As the surface plays points back it returns credit with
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
live position instead of falling behind. Pause and Stop stop the cursor where it is and
discard the queued points, returning their credit.

*Drop policy.* Frames flagged `PTR_FLAG_DROPPABLE` MAY be dropped by the hub when the
surface's send buffer exceeds 256 KiB; the hub then returns their credit to the agent.
A frame flagged `PTR_FLAG_END` is never dropped. `seq` lets the receiver notice a gap,
which it bridges with a straight segment.

*Rate.* The hub caps the points of all pointer streams one credential has open on one
surface, across all its sessions, at `policy.pointerRate` per second (a token bucket
with a burst of one second). Every forwarded frame costs at least one point of rate. A
frame with no points is dropped unless it carries `PTR_FLAG_END`. A stream that goes
beyond the rate, overruns its credit, or whose surface stops reading so that more than
1 MiB is waiting to be sent, is closed: the hub sends the surface `stream.close`, drops
later frames on the channel and relays no more credit. The agent is not told at once:
its `stream.close` for that channel answers `E_RATE`, and until it sends that the stream
counts toward its open streams. An agent that gives up on a stream, for example because
no credit arrived in time, MUST still send `stream.close` for it.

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
| a page inside a frame (`framed`) | refused | refused | refused |
| navigation | same origin | same origin | off |
| user controls | pause, stop | pause, stop | pause |
| remember approvals (`consent.remember`) | session | never | never |
| `consent.timeoutMs` | 60 s | 60 s | 30 s |
| `human.yieldMs` | 600 ms | 800 ms | 400 ms |
| grant `ttlMs` / `idleMs` | 8 h / 30 min | 2 h / 15 min | 8 h / 5 min |
| `rates` per second: observe, act, ui, cursor, show, nav | 30, 30, 60, 120, 30, 2 | 20, 20, 40, 60, 20, 1 | 20, 10, 0, 60, 10, 0 |
| `pointerRate` per second | 4000 | 2000 | 2000 |

**Action decisions.** `decideAction` looks for an override in `policy.actions`: exact
name first, then the longest matching `prefix.*`. Without one it uses
`policy.risk[action.risk]`.

**Two enforcement points.** The hub evaluates its own policy on every request and
either refuses, forwards, or forwards with `c:1`. The surface evaluates the app's
policy and takes the stricter of its decision and `c:1`. Rate limits and grant expiry
are the hub's job. Exposure, privacy, frames, consent and human control are the
surface's.

**Frames.** A page inside a frame is not in charge of what the person sees of it. The
page around the frame can cover or overlay any part of it, the consent prompt and the
indicator included, and the framed page cannot tell. A driver whose document is not the
top-level document of its tab (`window.top !== window.self`) MUST NOT connect to a hub
unless the app's policy sets `framed: true`. Its `connect()` fails with `E_DENIED`
before anything is sent to the hub or added to the page. No profile sets `framed`. An
app that sets it SHOULD also say which pages may embed it, with a
`Content-Security-Policy: frame-ancestors` header.

**Consent.** A prompt names the agent, the scopes or the action, and shows the
arguments as text. It lives in a closed shadow root owned by the driver and accepts
only trusted input events, so an agent cannot approve its own request. An unanswered
prompt is a refusal after `consent.timeoutMs`. With `remember: session` an approved
action is remembered once its handler has run, and is not asked again under the same
grant unless the hub sends `c:1`. The approval then covers that action name with any
arguments, which is why only the `open` profile remembers by default. An app MAY
supply its own consent handler, for example an attendant PIN on a kiosk; it gets the
request as data, and the display rules below are those of the driver's own prompt.

- *What is approved is what runs.* The prompt lists every argument in full and
  shortens nothing: indented JSON, two spaces per level, `"key": value` in objects.
  Every code point in `\p{C}`, in `\p{Z}` other than U+0020, in
  `\p{Default_Ignorable_Code_Point}`, and U+2800 is shown as a `\u{XXXX}` escape
  (hexadecimal, upper case), in the arguments and in every other string an agent or
  the hub wrote that the overlay shows: agent names, the attach reason, toasts and their
  captions, cursor and highlight labels. Arguments that cannot be shown in full are not
  put to the person at all: more than 40 object keys and array items in total,
  containers nested deeper than 4, a rendered listing of more than 2000 code points
  (escapes and indentation included), or a value that is not JSON. The request fails
  with `E_TOO_LARGE`. A card taller than the screen scrolls, and Allow stays inactive
  until the person has scrolled to its end.
- *Bounded.* One pending prompt per agent and four in total. More fail with `E_BUSY`.
- *Cool-off.* After a refusal or a timeout, that agent's action prompts, and attach
  prompts from any agent, are refused with `E_RATE` for 2 s, doubling with each further
  refusal or timeout up to 60 s. An approval resets it. Three explicit refusals in a row
  of one agent's action prompts revoke its grant as Stop does, and the third request
  fails with `E_CONSENT`; timeouts do not count toward the three.
- *No accidental approval.* Allow ignores clicks and keys for the first 500 ms after
  the prompt appears, and shows that it is not yet active.
- *No silent swap.* A prompt withdrawn while it is showing (its agent detached or
  disconnected) becomes a "Request withdrawn" notice with no Allow button for 1.5 s
  before any next prompt.
- *Honest about the hub.* When the hub is unverified the prompt says so.

**Human control.** While an agent is attached the driver shows an indicator naming
it, with Pause and Stop when the policy enables them. Pause holds every command that
changes the page. Stop revokes the grant: the surface sends `evt grant {kind:"revoked"}`
and the hub ends the grant. After Stop, or a revocation after refusals, every later
attach on that page needs the person's approval until the page is reloaded. Trusted
pointer, key, wheel and touch input (a pointer move only with a button down) holds
input-synthesising commands: every `ui.*` command waits until there has been no such
input for `human.yieldMs`, then runs, and fails with `E_PAUSED` if the person keeps
using the page for 5 s. The first such input after a quiet period of `human.yieldMs`
emits `evt user {kind:"override"}`.

The indicator has to stay visible and usable. A modal dialog or a fullscreen element
covers the rest of the page and makes it inert, so while one is open the driver moves
its overlay inside it. The indicator also stays above a consent prompt's backdrop, so
Pause and Stop work while a prompt is up. Whenever the overlay cannot be shown where
the person can see and use it, every method outside `READ_ONLY_METHODS`, and attach,
fails with `E_PAUSED`.

Toasts are agent-written, so each one carries a caption naming the agent that sent it.

**No code execution.** Nothing in the protocol evaluates agent-supplied code, HTML or
CSS. Agent text is inserted as text. The cursor colour is the only style value and
must match `COLOR_PATTERN`. URLs are restricted as in section 9.

## 13. Hub behaviour

- **Rate limits.** One token bucket per credential, surface and scope, sized by
  `policy.rates`, with a burst of one second, shared by all of that credential's
  sessions. `hub.info` and `surfaces.list` share one bucket per credential: 10 a
  second, burst 20. Over a limit: `E_RATE`.
- **Capacity.** At most 64 surfaces, 32 agents, 4 sessions per credential and 8 open
  streams per agent by default. Beyond that: `E_BUSY`. A peer whose send buffer at the
  hub holds more than max(8 MiB, 4 × `maxText`) after a send is not reading: it is sent
  `bye {code:"E_BUSY"}` and closed.
- **Admission.** Surface connections from an allowed origin are admitted by a token
  bucket per origin, `surfaceAdmission.rate` a second (default 2) with a burst of
  `surfaceAdmission.burst` (default 2 × the surface capacity), and by one for all
  origins together with 5 × the rate and 2 × the burst. A full hub answers `E_BUSY`
  first; an attempt without a token is `E_RATE`. Agent sessions are admitted after a
  correct proof by a bucket per credential, `agentAdmission.rate` a second (default 2),
  burst `agentAdmission.burst` (default 20), else `E_RATE`.
- **Configuration.** A hub refuses malformed configuration at start: a field of the
  wrong type, a key shorter than 32 characters, a limit that is not a positive number.
  A restriction that is present but mistyped never means "any".
- **Surface events and listing.** An agent hears about a surface only if its
  credential may attach to it. Without a live grant that includes `observe`, the
  `SurfaceInfo` it gets is reduced: `url` is the origin and `title` is the app's name.
  The full URL and title go only to agents holding such a grant. `evt surface` with
  kind `added` or `gone` goes to every agent that may attach; `changed` goes only to
  agents holding a grant on that surface. For an agent, `hub.info` counts only the
  surfaces it may attach to and only its own credential's sessions.
- **Audit.** The hub appends one record for each connection, attach, detach, grant
  end, every refused request, and every `act`, `ui.*`, `nav.*`, `show.view`,
  `show.toast`, `show.highlight`, `stream.open` and `surface.attach` request.
  `cursor.*`, `show.clear` and pointer frames are not audited. A record has `seq`
  (counting from 1), `ts`, `kind`, agent, surface, method, action name, outcome,
  `args`, the duration, `prev` and `hash`. `args` covers the request params without `s`:
  `b64url(HMAC-SHA256(auditKey, canonical JSON))` when the hub has an audit key, else
  `b64url(SHA-256(canonical JSON))`. Arguments are never logged in clear; without a key,
  a reader of the log can still test guesses of low-entropy arguments against `args`.
  - *Chain.* `hash = b64url(SHA-256(prev + "\n" + canonicalJson(record without hash)))`,
    or `b64url(HMAC-SHA256(auditKey, ...))` of the same input when the hub has an audit
    key. `prev` is the `hash` of the record before, and the empty string for the first
    record. The unkeyed chain shows corruption and careless edits. Only the keyed
    chain shows an edit by someone who can write the file. Truncation shows only against
    the **head** (`{seq, hash}` of the last record), which the hub writes next to the log
    and which should be kept somewhere the log's writer cannot change. A hub refuses to
    continue a log whose chain or head does not verify.
  - *Recorded before it happens.* For a request that is audited when it succeeds, an
    `accepted` record is written before the request is forwarded, and the outcome
    record that follows refers to it with `ref`.
  - *Fail closed.* When the log cannot be written, or more than 1000 records are
    waiting, audited requests and attach fail with `E_INTERNAL`. Requests that are not
    audited are still served.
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
   requires it or holds a key for the app id they claim.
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
    to detect edits, and the hub refuses attach and every audited request while it
    cannot record.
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
canonicalJson(v: unknown): string                              // section 7; throws E_BAD_ARGS when nested deeper than 100, cyclic or BigInt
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
mergeDiff(from: unknown, to: unknown): unknown                 // undefined when equal; a null property counts as absent on both sides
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
  constructor(link: Link, handlers: PeerHandlers, opts?: { limits?: Partial<Limits>; now?: () => number; maxBuffered?: number })   // over maxBuffered bytes waiting after a send: bye E_BUSY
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
deriveSealKeys(key: string, t: { nonce; cnonce; challengeText; helloText; welcomeText }, side: 'peer' | 'hub'): Promise<SealKeys>   // directional keys from the secret and the transcript; E_AUTH on a text that is not well-formed
sealLink(link: Link, keys: SealKeys): Link                     // a Link that seals what it sends and opens what it receives
hubSeal(link: Link, handshake: { key; nonce; cnonce; challengeText; helloText; welcomeText }, opts?): Promise<Link>   // the hub's half, with key confirmation

// the user's Reins folder: names and shapes only, no file access
HOME_DIR                                                       // ".reins"
LAUNCHER_FILE                                                  // "reins.mjs"
SESSION_ID_PATTERN                                             // 1 to 32 letters, digits, "-" or "_"
hubFileName(port: number): string                              // "hub-7346.json"
sessionFileName(port: number, id: string): string              // "session-7346-default.json"
parseHubFile(text: string): HubFile | undefined                // { v: 1, url, port, pid, started, profile, origins, tokenFile?, managed? }
parseSessionFile(text: string): SessionFile | undefined        // { v: 1, port, pid, secret, hub, name, started }
hubPort(url?: string): number | undefined                      // the port a ws URL names; the default port without a URL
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
  surfaceAdmission?: { rate?: number; burst?: number }   // per origin; defaults 2/s, 2 x maxSurfaces
  agentAdmission?: { rate?: number; burst?: number }     // per credential; defaults 2/s, 20
  now?: () => number
}
interface LinkMeta { origin?: string; remote?: string }
interface AuditSink { write(record: AuditRecord): void; readonly last?: { seq: number; hash: string } }   // throwing means the log is unavailable
class Broker {
  constructor(config: BrokerConfig)              // throws a TypeError on malformed configuration, keys shorter than 32 characters included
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
fileAudit(path: string, opts?: { key?: string; head?: { seq: number; hash: string } }): AuditSink   // one JSON record per line; verifies an existing log first, throws if it is broken

// the user's Reins folder: REINS_HOME, else .reins in the home folder
reinsHome(env?: NodeJS.ProcessEnv): string
announceHub(hub: Omit<HubFile, 'v'>, home?: string): string     // writes hub-<port>.json and returns its path
withdrawHub(port: number, pid: number, home?: string): void     // only the announcement of that process
readHubFile(port: number, home?: string): HubFile | undefined
writeLauncher(target: string, home?: string): string            // writes reins.mjs, which runs the shell tools at `target`
pidAlive(pid: number): boolean
ensureOwnerDir(dir: string): void                               // creates missing directories owner-only
writeOwnerOnlyNew(file: string, text: string): void             // a new owner-only file; refuses to replace one
```

`fileAudit` treats an existing log like a secret file first: it is refused on POSIX if
group or others have any permission on it, and restricted to the current user again on
Windows. It then reads the log in chunks and refuses it when a line is longer than
1 MiB, the last line is incomplete, or the chain or the head does not verify.

CLI: `reins-hub [--port 7346] [--profile open|guarded|kiosk] [--allow-origin <origin>]...
[--config hub.json] [--token-file <path>] [--surface-key <appId>=<path>]... [--require-key]
[--audit <path>] [--audit-key-file <path>] [--no-announce]`. With no agent configured it creates one
credential (`kid` `default`) and writes the secret to the token file (default
`.reins/token`). A malformed configuration stops it with "invalid configuration ...".
Secret files that do not exist are created with a random key: written inside a new
temporary directory next to the file that is restricted to the current user first, then
hard-linked into place (moved, on a volume without hard links); a file that appears
meanwhile is not overwritten. An existing secret file is refused on
POSIX if group or others have any permission on it, and restricted again at start on
Windows. Secret files, a new audit log and the directories the hub creates are restricted
to the current user, by file mode on POSIX and by ACL on Windows, where `icacls` is run
from `%SystemRoot%\System32`. There the hub removes inherited entries and also every
entry set on the file itself for anyone but the current user (SYSTEM and Administrators
included), then reads the ACL back and requires that only the current user's entry
remains. A failure to restrict stops the hub. The hub prints file
paths, never secrets. With `--audit` it keeps the chain's head in `<path>.head`, replaced
through a temporary file and a rename.

**The user's Reins folder.** Once it listens, the hub announces itself in the user's
Reins folder (`REINS_HOME`, else `.reins` in the home folder; created owner-only when
missing): `hub-<port>.json` holds the hub's URL, port, process id, start time, profile,
the surface origins it admits and, when the hub made the default credential, the path of
its token file. It holds no secret. The hub also writes `reins.mjs` there, a launcher that
runs the shell tools (`@reins/mcp`) of the same installation, so an agent on the machine
reaches the hub with `node "$HOME/.reins/reins.mjs" <tool>` from any folder. On an orderly
shutdown the hub removes its announcement; a reader ignores the announcement of a process
that is no longer running. A failure to write either file is a warning and does not stop
the hub. `--no-announce` writes neither.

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
`connect()` rejects with `E_DENIED`, and connects to nothing, in a page inside a frame
whose policy does not set `framed` (section 12).

### `@reins/agent` (Node and browser)

```ts
connect(options: { url?: string; link?: Link; kid?: string; key?: string; name?: string }): Promise<ReinsClient>
isHandshakeError(e: unknown): boolean            // connect threw e during the handshake: its message came from an unverified peer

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
`REINS_TOKEN_FILE`, else the token file that the running hub at `options.url` announced in
the user's Reins folder, else `.reins/token` in the working directory (Node only). The
announcement comes before the working directory because it names the hub that is listening
now. CLI: `reins surfaces | card |
observe | act <name> [json] | click <h> | type <h> <text> | move <h> | toast <text>`.
The CLI prints text from a page or the hub with every control character other than tab
and line feed escaped as `\xNN`.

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

Only `reins_attach` attaches: every other tool answers `E_NOT_ATTACHED` for a surface
that is not attached, so a tool marked read-only never raises a prompt on the page.
Tool results that carry text a page or the hub supplied (observations, action
results, surface listings, relayed error messages) are marked as page data. In
`reins_batch` the step results are lines of their own (`2 ok`, `3 error E_DENIED: ...`,
`4 skipped`), and page text follows its step on lines that start with `| `, so it cannot
pass for a step result. An error from a handshake that did not finish is one line, cut
to 200 characters and marked `[unverified hub data]`. The surface listing marks a
surface `verified` and `attached` when that is true. The scopes the server was started with are
a ceiling: a tool call cannot request more.

**Shell tools.** `reins-tools <tool> [arguments]` gives the same eight tools to an agent
that has a shell and no MCP registration; the launcher in the user's Reins folder runs it
(`node "$HOME/.reins/reins.mjs" <tool>`). A tool is named in full or without `reins_`. Its
arguments are one JSON object: one command-line argument, `@<file>`, or `-` for standard
input, where a leading byte order mark is dropped. The answer is the tool's text on
standard output and exit code 0, or the error text on standard error and exit code 1; a
command line that is not understood is exit code 2. Control characters in the text are
escaped as in the `reins` CLI.

A grant ends with the agent's connection (section 8), so the first tool call starts a
**session**: a background process that runs the adapter's tools over one hub connection
and serves the commands that follow. It listens on a free port of `127.0.0.1` and writes
`session-<hub port>-<id>.json` (owner-only) in the user's Reins folder with that port and
a random bearer secret of 32 bytes. It answers only a request that names `127.0.0.1` and
its port as `Host`, carries no `Origin` header and sends the secret. It ends on
`reins-tools stop`, or when no command has reached it for 30 minutes (`--idle-ms`); it then
closes the hub connection, which ends the grant, and removes its file. `--session <id>`
names the session (default `default`), `--name` the agent name shown to the person,
`--scopes` and `--data-dir` are those of the adapter.

`reins-tools up --allow-origin <origin>...` starts a hub in the background unless one that
admits those origins is running, with its token in the Reins folder, and returns once the
hub has announced itself. A hub that `up` started is restarted to admit a further origin;
a hub started any other way is left alone, and `up` then reports what it does not admit.
`status` reports the hub, the session and the launcher, `down` stops a hub that `up`
started, `setup` writes the launcher, and `mcp` runs the stdio adapter, so that a harness
registration can name the launcher alone.

## 16. Versioning

`challenge.v` lists what the hub speaks. The peer picks one and states it in `hello.v`.
No common version is `E_VERSION`. Within a version, receivers ignore unknown fields on
frames and unknown event topics, and refuse unknown methods with `E_UNKNOWN_METHOD`.
