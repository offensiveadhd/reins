# Reins protocol conformance suite

This folder checks an implementation of Reins against `docs/SPEC.md` (protocol 0.1).
The existing tests under `packages/*/test` exercise the reference implementation's own
code paths; the tests here are written from the specification instead. Each test name
starts with the id of the requirement it checks, and `requirements.json` maps every
requirement to its spec section and its tests.

## What is here

| path | contents |
|---|---|
| `vectors/*.json` | Language-neutral test vectors: fixed inputs and expected outputs. |
| `tools/make-vectors.mjs` | Generates the vectors from the formulas in SPEC.md with `node:crypto` only. It imports nothing from `@reins/*`. |
| `vectors.test.ts` | Checks that `@reins/core` (and `verifyAuditChain` in `@reins/hub`) reproduce the vectors. |
| `hub-transport.test.ts`, `hub-handshake.test.ts`, `hub-session.test.ts` | Black-box hub tests. A hub is started in-process on port 0; agents and surfaces are raw `ws` sockets that build every frame, proof and seal MAC by hand (`lib/wire.ts`). |
| `surface.test.ts` | The reference driver in happy-dom, driven by a hub played with hand-built frames over an in-memory link (`lib/surface-hub.ts`). |
| `security-hub.test.ts`, `security-surface.test.ts` | One or more tests per rule of SPEC section 14, named `S14.N ...`. Rule 14 also has a test in `mcp.test.ts`. |
| `mcp.test.ts` | The MCP adapter, spoken to with raw JSON-RPC over the SDK's in-memory transport. |
| `requirements.json` | `{ id, section, text, quotes?, tests }` per requirement. `quotes` are exact substrings of the MUST / MUST NOT / SHALL sentences an entry covers. |
| `requirements.test.ts` | Fails if a normative sentence or a section 14 rule has no entry, if a quote no longer occurs in the spec, or if an entry names a test that does not exist. |
| `lib/` | Helpers: the raw wire client, hub and surface harnesses, an independent canonical-JSON function, and the spec and test-name extractors used by the meta-test. |

## Running

```
npm run test:conformance
```

This runs `vitest run conformance`. No build step is needed: `vitest.config.ts` maps the
`@reins/*` imports to the package sources. Every hub listens on port 0 and every temporary
file goes under the OS temp directory, so the suite can run next to a hub on port 7346.
A full run takes about half a minute; three tests wait out the hub's 5 s timers on purpose
(HS-9, HS-17) or create 64 connections (CAP-2).

To regenerate the vectors after a spec change:

```
node conformance/tools/make-vectors.mjs          # write vectors/*.json
node conformance/tools/make-vectors.mjs --check  # exit 1 if a file would change
```

`node conformance/lib/spec-text.mjs` prints the normative sentences and section 14 rules
the meta-test reads from SPEC.md; `node conformance/lib/test-names.mjs` prints the test
titles it knows.

## Using the vectors from another implementation

Each file in `vectors/` is self-describing: `spec` names the section, `formula` or
`layout` restates the rule, and `note` explains the cases. Every detail the vectors depend
on is now written in SPEC.md; no vector relies on the reference implementation for a rule
the spec leaves open. Byte strings are hex, base64url values are unpadded (RFC 4648
section 5).

| file | how to use it |
|---|---|
| `auth.json` | For each case compute `HMAC-SHA256(key, peerInput)` and `HMAC-SHA256(key, hubInput)` over UTF-8 bytes, base64url; compare with `peerProof` and `hubProof`. The third case has a non-ASCII kid. |
| `seal.json` | Derive `th`, `kPeer` and `kHub` from `key`, `nonce`, `cnonce`, `challengeText`, `helloText`, `welcomeText`; seal the `peerToHub` messages in order from sequence 0 and compare with `wire` / `wireHex`; do the same with `hubToPeer`; open the wire messages and expect the payloads. `macOnly` gives MACs at large sequence numbers. `illFormed` must never be sealed or opened. |
| `pointer.json` | Encode `frame` and compare with `hex`; decode `hex` and compare with `frame`; `clamp` and `rounding` cases check the encoding of fractions and `dt`; `invalid` must be refused. |
| `merge-patch.json` | `apply`: RFC 7396 appendix A. `diff`: any patch P with apply(from, P) == to passes. `equal`: no patch at all; some cases differ only in null properties, which read as absent. |
| `ui-delta.json` | `apply`: apply `ops` to `nodes`, expect `expect`. `diff`: your diff, applied to `prev`, must give `next`, with every `del` first. `render`: the compact tree text and single node lines. `renderDelta`: delta text rendered against `prev`. |
| `methods.json` | Method to scope table, `HUB_METHODS`, `READ_ONLY_METHODS`, scope intersection. |
| `policy.json` | Profile table with its defaults, override precedence, strictness order. |
| `manifest.json` | Canonical JSON (with `canonicalCases` for key order and numbers) and digest of a manifest, and the prompt card of SPEC section 7. |
| `audit.json` | An unkeyed and a keyed audit chain to verify; `args` is SHA-256, or HMAC under the key, of `argsCanonical`. |
| `errors.json`, `limits.json` | The complete error code list of SPEC section 6, and numeric limits the spec states. |

The hub tests in `hub-*.test.ts` are black-box at the wire level: to run them against
another hub, replace `startTestHub` in `lib/hub.ts` with code that starts that hub on a
free port with the same configuration (credentials, allowed origins, policy, limits) and
exposes its audit records. Tests that configure the hub through `BrokerConfig` options or
read `memoryAudit` records depend on the reference configuration shape.

## Coverage limits

These requirements are not checked, or only partly:

- TR-2 (refuse a non-loopback remote address): needs a second network interface; the test
  only shows loopback clients are served.
- S14.3, owner-only files: checked by POSIX mode only; on Windows the ACL is not inspected
  (the test is skipped there). The token file written by the CLI is not covered.
- Section 5: the inbound bound before authentication (16 messages, 64 KiB) and dropping
  what a peer sends after a failed proof race the hub's asynchronous proof check, so
  they are not tested at the wire; the link bound (4096 messages, 16 MiB) is not covered.
- Section 11 drop policy (droppable frames above 256 KiB of surface backlog, stall at
  1 MiB), receiver playback, coalescing on the sender, and Pause and Stop discarding
  queued points: need control of socket buffers or animation frames; only
  `playbackRate` and the credit batching are checked.
- Section 9 ordering, command batching per animation frame (6 ms), cursor glide timing,
  and "checks hold across waits": timing-dependent, not covered.
- Section 12: the 500 ms arming of Allow, Allow waiting for a tall card to be scrolled,
  the escaping of invisible code points on the card, the "Request withdrawn" notice, the
  indicator above the prompt's backdrop or inside a modal dialog or fullscreen element,
  and `human.yieldMs` after real input (happy-dom input is never trusted): not covered
  beyond what S14.10 and S14.11 check.
- Section 13: fail-closed on more than 1000 queued records, `lost` summaries, a peer
  closed for not reading, refusing to continue a log whose chain or head does not
  verify (`fileAudit`), and the 32-agent cap.
- Section 15: CLI behaviour (token files, secret-file checks, flags, escaping of page
  text), the `[unverified hub data]` marking of the MCP adapter, and the agent SDK beyond
  its pointer credit are not covered.

Tests marked `it.fails` are places where the implementation does not do what the spec
says; each carries a `// SPEC MISMATCH:` comment.

## Requirements

| id | section | what is checked | tests |
|---|---|---|---|
| TR-1 | 3 | The hub binds loopback addresses only and refuses any other bind address. | TR-1 |
| TR-2 | 3 | The hub rejects a socket whose remote address is not loopback. | TR-2 |
| TR-3 | 3 | The hub rejects a Host header other than 127.0.0.1, localhost or [::1] with its port. | S14.1 |
| TR-4 | 3 | The hub requires the reins.v1 subprotocol. | TR-4 |
| TR-5 | 3 | The hub disables per-message compression. | TR-5 |
| TR-6 | 3 | The hub answers plain HTTP with a bare status and no body. | TR-6 |
| FR-1 | 4 | A receiver closes with E_TOO_LARGE on an oversize frame and with E_BAD_FRAME on invalid JSON, an unknown t or a missing field; closing with a code is bye {code} then close, and a message the transport cannot take is closed with WebSocket code 1009. | FR-1, FR-2, FR-3, FR-4, FR-5, FR-6, HS-8 |
| FR-2 | 4 | The hub announces its limits in welcome; defaults are 256 KiB text, 16 KiB binary, heartbeatMs 15000, reqTimeoutMs 15000, consentTimeoutMs 60000. | FR-4, VEC-LIMITS |
| HS-1 | 5 | The hub sends challenge {v, nonce, hub} first; nonces are 32 fresh random bytes, base64url. | HS-1 |
| HS-2 | 5 | Proofs are base64url HMAC-SHA256 over the UTF-8 bytes of the context, role, kid, nonce and cnonce joined by line feeds, keyed by the UTF-8 bytes of the secret, with the contexts reins.v1.auth and reins.v1.hub. | HS-2, VEC-AUTH |
| HS-3 | 5 | A failed hello is answered with bye E_AUTH and closed. | HS-3 |
| HS-4 | 5 | Agents must authenticate. | HS-4, S14.2 |
| HS-5 | 5 | A failed proof is answered after 200 ms, doubling per failure in the last minute, up to 3 s; a correct proof is never refused because others failed. | HS-5, HS-6 |
| HS-6 | 5 | At most 16 handshakes are pending; further connections get E_BUSY. | HS-7 |
| HS-7 | 5 | A peer that sends anything but hello first, or takes longer than 5 s, is closed. | HS-8, HS-9 |
| HS-8 | 5 | Keys shorter than 32 characters are rejected. | HS-10 |
| HS-9 | 5 | A peer that holds a key verifies welcome.proof and closes on mismatch. | HS-11 |
| HS-10 | 5 | Every message after welcome of a keyed session is sealed with directional keys bound to the challenge, hello and welcome texts. | HS-12, VEC-SEAL, S14.2 |
| HS-11 | 5 | A sealed message that does not verify (altered, replayed, reordered, clear text) closes the connection and is not delivered. | HS-13, HS-14, HS-15, VEC-SEAL |
| HS-12 | 5 | Key confirmation: sealed ping, sealed pong; the hub registers the peer only after it; 5 s limit. | HS-12, HS-16, HS-17 |
| HS-13 | 5 | An agent connecting with an Origin header is admitted only if the credential lists that origin, else E_ORIGIN. | HS-18 |
| HS-14 | 5 | The display name is the credential name, else the declared name without control characters, cut to 64. | HS-19 |
| HS-15 | 5 | A surface origin must be in the allowlist (exact, scheme://host:*, or *), else E_ORIGIN. | HS-20 |
| HS-16 | 5 | hello.surface.url has the connection origin. | HS-21 |
| HS-17 | 5 | requireKey refuses every surface without a key; a hub may pin an app id to a manifest digest (E_DENIED). | HS-22, HS-23 |
| HS-18 | 5 | A kiosk surface holds a key. | SF-ATT-5 |
| HS-19 | 5 | A surface without a key treats the hub as unverified and never attaches silently. | SF-ATT-3 |
| HS-20 | 5 | Session ids are labels; nothing is authorised by knowing one. | GR-14 |
| HS-21 | 5 | Either side sends bye before closing on purpose. | HS-25, RQ-10, SH-1 |
| HS-22 | 5 | Seal keys: th = b64url(SHA-256(L(c) \|\| c \|\| L(h) \|\| h \|\| L(w) \|\| w)) over the UTF-8 challenge, hello and welcome texts with u32 BE byte lengths; k = raw HMAC-SHA256(key, context + "\n" + nonce + "\n" + cnonce + "\n" + th); text payloads MACed as UTF-8. | VEC-SEAL, HS-12 |
| HS-23 | 5 | Text that is not well-formed Unicode is never sealed or opened; such a transcript text fails with E_AUTH. | VEC-SEAL |
| HS-24 | 5 | A surface claiming an app id the hub holds a key for must prove it, with or without requireKey (E_AUTH); SurfaceInfo.verified is true only for a surface that proved a key. | HS-26 |
| RQ-1 | 6 | A forwarded request reaches the surface without s, with ag, and c:1 when the hub policy demands confirmation; the answer is relayed unchanged. | RQ-3, RQ-4, RQ-5 |
| RQ-2 | 6 | Timeouts give E_TIMEOUT (act also waits consentTimeoutMs); a surface disconnect fails pending requests with E_GONE. | RQ-6, RQ-7 |
| RQ-3 | 6 | Events: ag targets one agent, otherwise every attached agent; the hub adds s; grant and surface events need no subscription. | RQ-8, RQ-9 |
| RQ-4 | 6 | ping {ts} is answered with pong {ts}; a peer silent for 2.5 x heartbeatMs is dropped. | RQ-1, RQ-2 |
| RQ-5 | 6 | The hub relays ui, state and nav events only to live grants with observe, user events to every live grant; grant events from a surface are revocations and surface events from a surface are dropped. | RQ-11 |
| RQ-6 | 6 | An unknown method is E_UNKNOWN_METHOD before any parameter check; a hidden surface answers exactly like a missing one (E_NO_SURFACE); params that cannot be canonicalised are E_BAD_ARGS and not forwarded. | VER-4, GR-18, RQ-12 |
| MAN-1 | 7 | A surface describes itself in hello.surface.manifest; the hub computes digest = b64url SHA-256 of canonical JSON (keys sorted by UTF-16 code units, no whitespace, ECMAScript number and string forms). | SF-MAN-1, HS-24, VEC-CARD |
| MAN-2 | 7 | A manifest is at most 64 KiB, 256 actions, 64 views; names match NAME_PATTERN. | VEC-CARD |
| MAN-3 | 7 | The prompt card is rendered by the section 7 rules and is the same wherever it is produced. | VEC-CARD |
| GR-1 | 8 | Attach scopes are intersected with the credential cap and the hub policy; empty is E_SCOPE; hub attach deny is E_DENIED. | GR-1, GR-2, VEC-SCOPE |
| GR-2 | 8 | The surface decides attach by its policy and answers {scopes, ttlMs}; a refusal is E_CONSENT or E_DENIED. | GR-3, SF-ATT-1, SF-ATT-2 |
| GR-3 | 8 | The grant expires at min(hub ttl, surface ttl) and the result is {grant, surface, manifest}. | GR-4 |
| GR-4 | 8 | One attach in flight per credential and surface across its sessions (E_BUSY); a burst of 3 attaches then one every 2 s (E_RATE); a disconnect withdraws a pending attach with detach {why:"agent"}. | GR-7, GR-8, GR-17 |
| GR-5 | 8 | The surface asks even under allow if the hub is unverified or after Stop. | SF-ATT-3, SF-ATT-4 |
| GR-6 | 8 | One grant per agent and surface; attaching again replaces it. | GR-9 |
| GR-7 | 8 | A grant ends on detach, disconnect, expiry, idleMs or revocation, and each side is told as the section 8 table says. | GR-5, GR-6, GR-10, GR-11, GR-12, SF-CTL-2 |
| GR-8 | 8 | Without a live grant: E_NOT_ATTACHED; outside the grant scopes: E_SCOPE. | GR-13, SF-SCOPE-1 |
| M-1 | 9 | Each method needs the scope in the section 9 table. | VEC-SCOPE |
| M-2 | 9 | act: unknown action and schema failures are E_BAD_ARGS; a request without args is validated as {}; deny is E_DENIED; confirm or c:1 prompts, a refusal is E_CONSENT. | SF-ACT-1, SF-ACT-2, SF-ACT-3, SF-ACT-9 |
| M-3 | 9 | An act result is JSON of at most 32 KiB, else E_TOO_LARGE; a value JSON cannot hold is E_INTERNAL; a throwing handler yields a generic E_INTERNAL unless it throws a ReinsError. | SF-ACT-4, SF-ACT-5, SF-ACT-7 |
| M-4 | 9 | ui.click, ui.type, ui.select and ui.key behave as described; disabled, unknown, unexposed or read-only targets are E_NO_TARGET; Tab never focuses a private field; ui.* never takes coordinates. | SF-UI-1, SF-UI-2, SF-UI-3, SF-UI-4, SF-UI-5, SF-UI-6 |
| M-5 | 9 | cursor.set label at most 40 characters, colour matches COLOR_PATTERN; raw coordinates and stream.open need policy.coordinates. | SF-CUR-1, SF-CUR-2, ST-6 |
| M-6 | 9 | show.view validates data against the view schema before rendering; a request without data is validated as {} when the schema is an object. | SF-SHOW-1, SF-SHOW-2 |
| M-7 | 9 | nav.go is same-origin http(s) under a policy.nav prefix, else E_DENIED. | SF-NAV-1, VEC-POLICY |
| M-8 | 9 | read returns visible text, at most max characters (default 2000, cap 8000), without private or ignored subtrees. | SF-OBS-10, SF-OBS-11 |
| M-9 | 9 | While paused every method outside READ_ONLY_METHODS fails with E_PAUSED. | SF-CTL-1, VEC-SCOPE |
| M-10 | 9 | Input-synthesising commands on a private target, or that would change a private control they do not target, fail with E_DENIED unless policy.privateInput. | S14.9 |
| M-11 | 9 | While a consent prompt is showing or queued, every method outside READ_ONLY_METHODS from every agent fails with E_BUSY; read-only methods and detach still work. | SF-CON-5 |
| OBS-1 | 10 | observe returns a full snapshot, or {base, ops} when since is the agent's last revision; handles are e + base36 and stable. | SF-OBS-1, SF-OBS-2, SF-OBS-3 |
| OBS-2 | 10 | Exposure under auto, annotated and none; hidden and ignored subtrees are never exposed. | SF-OBS-4, SF-OBS-5, SF-OBS-6 |
| OBS-3 | 10 | Private fields: state private, no val, only disabled/focused besides; privacy is sticky, also across a node swap; private text never names another node. | SF-OBS-7, SF-OBS-8, S14.9 |
| OBS-4 | 10 | Names follow the simplified accessible-name order; names cut to 120, values to 200. | SF-OBS-9 |
| OBS-5 | 10 | Deltas apply in order with the set/del placement rule (del of an absent handle does nothing); a sender emits only set and del, deletes first; diffNodes and applyOps implement it. | VEC-DELTA |
| OBS-6 | 10 | Compact text rendering: node lines as section 10 gives them, children indented; + ~ - for deltas, a move as one ~ line. | VEC-DELTA |
| OBS-7 | 10 | Subscribed agents get evt ui {rev}; state events carry an RFC 7396 merge patch; a null property reads as absent, so a state that changed only in null properties produces no event. | SF-OBS-12, SF-OBS-13, SF-OBS-14, VEC-MERGE |
| PTR-1 | 11 | Binary pointer frame layout of the section 11 table; fractions sent as round(f x 65535), halves up. | VEC-PTR |
| PTR-2 | 11 | stream.open answers with initial credit; a sender never has more points outstanding than its credit; flow returns credit. | ST-1, ST-2, ST-7, VEC-LIMITS |
| PTR-3 | 11 | The hub closes a stream that overruns its credit or the pointer rate, which is one budget per credential and surface across its sessions; the agent learns it from stream.close (E_RATE); empty frames without END are dropped. | ST-3, ST-4, ST-5, ST-8 |
| PTR-5 | 11 | An agent that gives up on a pointer stream still sends stream.close for it. | ST-9 |
| PTR-4 | 11 | Playback speeds up with lag up to 4x. | VEC-LIMITS |
| POL-1 | 12 | The three profiles match the section 12 table, defaults included. | VEC-POLICY |
| POL-2 | 12 | decideAction: exact override, then longest prefix, then risk tier; the stricter decision wins. | VEC-POLICY, S14.6 |
| POL-3 | 12 | Consent prompts: one per agent, four in total (E_BUSY); unanswered is a refusal; arguments over 40 entries, depth 4 or 2000 code points are E_TOO_LARGE; remember: session covers the action name with any arguments. | SF-CON-1, SF-CON-2, SF-CON-3, SF-CON-4, SF-ACT-6, SF-CON-7, SF-ACT-8 |
| POL-4 | 12 | Human control: indicator, Pause, Stop revokes the grant with evt grant revoked. | SF-CTL-1, SF-CTL-2, S14.11 |
| POL-5 | 12 | Cool-off: after a refusal or timeout the same agent is refused with E_RATE, 2 s doubling to 60 s; three refusals in a row revoke the grant; later attaches need approval. | SF-CON-6 |
| POL-6 | 12 | A driver in a page inside a frame does not connect to a hub: connect() fails with E_DENIED before anything is sent or shown, unless policy.framed; no profile sets it. | SF-FRAME-1, SF-FRAME-2, VEC-POLICY |
| HUB-1 | 13 | One token bucket per credential, surface and scope, shared by its sessions; hub.info and surfaces.list share a bucket per credential (10/s, burst 20); over a limit E_RATE. | RL-1, RL-2, RL-3 |
| HUB-2 | 13 | Capacity: 64 surfaces, 32 agents, 4 sessions per credential, 8 streams per agent; beyond that E_BUSY. | CAP-1, CAP-2, CAP-3 |
| HUB-3 | 13 | Without a live observe grant the SurfaceInfo is reduced; changed events go only to grant holders; hub.info counts only what the agent may see. | GR-15, GR-16, GR-19 |
| HUB-4 | 13 | Audit: records for connections, attach, detach, grant end, refusals and audited requests (act, ui.*, nav.*, show.view, show.toast, show.highlight, stream.open, surface.attach); accepted before forwarding; args as a digest, an HMAC under the audit key. | AU-1, AU-2, AU-3, AU-6 |
| HUB-5 | 13 | Audit chain: hash over prev and canonical record, HMAC when keyed; verification fails on edits and truncation. | AU-4, VEC-AUDIT |
| HUB-6 | 13 | Audit refusals are bounded to 20 per second per connection, the excess summarised. | AU-5 |
| HUB-7 | 13 | On shutdown the hub sends bye OK to every peer. | SH-1 |
| HUB-8 | 13 | Admission: surfaces per origin and overall, agents per credential (E_RATE); a full hub answers E_BUSY first. | CAP-4 |
| HUB-9 | 13 | Malformed configuration is refused; a present but mistyped restriction never means any. | CFG-1 |
| MCP-1 | 15 | The MCP server negotiates a protocol version in initialize. | MCP-1, MCP-2 |
| MCP-2 | 15 | Eight tools with valid input schemas and annotations. | MCP-3 |
| MCP-3 | 15 | The scopes the server was started with are a ceiling. | MCP-4 |
| MCP-4 | 15 | Only reins_attach attaches; every other tool answers E_NOT_ATTACHED on a surface that is not attached. | MCP-5 |
| MCP-5 | 15 | In reins_batch page text sits on lines behind "\| ", apart from the step results. | MCP-6 |
| VER-1 | 16 | No common version is E_VERSION. | VER-1 |
| VER-2 | 16 | Receivers ignore unknown fields and unknown event topics. | VER-2, VER-5 |
| VER-3 | 16 | Unknown methods are refused with E_UNKNOWN_METHOD. | VER-3, VER-4, SF-SCOPE-1 |
| ERR-1 | 4-16 | The error codes are exactly those of the section 6 table. | VEC-ERR |
| S14-1 | 14 | The hub listens on loopback only and validates Host, Origin and the remote address on every upgrade. | S14.1 |
| S14-2 | 14 | Agents authenticate with a 256-bit secret by HMAC challenge-response; the hub proves the secret; every message is sealed with a MAC bound to the handshake. | S14.2 |
| S14-3 | 14 | Secrets are never in URLs or logs and are stored in owner-only files. | S14.3 |
| S14-4 | 14 | Surfaces are admitted by origin allowlist, and by key where the deployment requires it or holds a key for the app id they claim. | S14.4, HS-26 |
| S14-5 | 14 | Every forwarded request is checked against a live grant, its scope and its rate. | S14.5 |
| S14-6 | 14 | The surface re-checks every request against the app policy. | S14.6 |
| S14-7 | 14 | Arguments are validated against a schema before any handler runs; undeclared properties are rejected. | S14.7 |
| S14-8 | 14 | No frame, argument or result can cause code, markup or style to be evaluated. | S14.8 |
| S14-9 | 14 | Private fields are never read and, by default, never written. | S14.9 |
| S14-10 | 14 | Consent and the indicator are isolated from page scripts and styles and accept trusted input only. | S14.10 |
| S14-11 | 14 | A human can always see that an agent is attached; Pause and Stop work without the hub. | S14.11 |
| S14-12 | 14 | Errors carry no internals; observations are size-bounded. | S14.12 |
| S14-13 | 14 | The audit log is append-only and hash-chained, keyed where needed, and the hub refuses attach and every audited request while it cannot record. | S14.13, AU-6 |
| S14-14 | 14 | Everything a surface reports is untrusted input presented to a model as data. | S14.14 |

The tests column lists test-name prefixes; `requirements.json` has the full names.
