# Reins security model

Reins gives an AI agent hands inside a web page. This document says who can attack
that, what stops them, and what Reins does not protect against. The numbered rules it
refers to are in [SPEC.md section 14](SPEC.md#14-security-requirements).

## What is being protected

- **The app session**: whatever the page can do on the user's behalf.
- **Data on the page**: names, orders, anything the user typed, and above all
  passwords, card numbers and one-time codes. Also where the user is: the page's URL
  and title.
- **The user's say**: nothing sensitive happens without the approval the policy
  demands, and the user can always see and stop the agent.
- **Agent secrets** and the **audit log**.

## Who is trusted with what

| Party | Trusted to | Not trusted to |
|---|---|---|
| App (the page that embeds the driver) | define actions, risk and policy | |
| Hub | authenticate, route, enforce hub policy, keep the audit log | |
| Agent | act within its grant | exceed scopes, skip consent, see private fields |
| Page content (text, names, values) | nothing | it is data, and may be written by an attacker |
| Other web pages, other machines, other local processes | nothing | |

The surface re-checks every request even though the hub already did (rule 6), so the
app's guardrails hold even behind a misconfigured hub.

## Threats and what stops them

| # | Attacker | Attack | Defence | Rule |
|---|---|---|---|---|
| T1 | Another machine on the network | Connect to the hub | Loopback bind only; non-loopback remote addresses refused | 1 |
| T2 | A web page using DNS rebinding | Make a hostile name resolve to 127.0.0.1 and talk to the hub | `Host` header must be a loopback name with the hub's port | 1 |
| T3 | Any web page in the user's browser | Open a socket to the hub and pose as an agent | Agents need a 256-bit secret; a browser-origin agent must also be on the credential's origin list | 2 |
| T4 | Any web page | Pose as a surface to receive agent commands | Browsers set `Origin` truthfully; it must be on the allowlist | 4 |
| T5 | A local process | Forge `Origin` and pose as a surface | Surface keys (`requireKey`) | 4 |
| T6 | A local process | Listen on the hub's port first and collect agent traffic | The hub must prove it holds the agent's secret before the agent sends anything | 2 |
| T7 | A local process | Relay an agent's connection to the real hub, then inject or alter commands on the authenticated session | Sealed sessions: every message carries a MAC under keys bound to both nonces and to the exact handshake text, with a sequence number. Key confirmation before the hub acts on `hello` | 2 |
| T8 | A local process | Pose as the hub to a page that holds no key | The page treats the hub as unverified: no attach is ever silent, the prompt and the indicator say so, and the kiosk profile refuses to run without a key | 4, 11 |
| T9 | A local process or a log reader | Steal the agent secret | Never in URLs or logs; secret files are owner-only; the secret itself never crosses the wire | 2, 3 |
| T10 | Anyone replaying captured traffic | Replay a handshake or a frame | Fresh nonces from both sides in every proof; sequence numbers in every sealed frame | 2 |
| T11 | Someone guessing the secret | Many handshakes | 256-bit secrets, short keys rejected at configuration, failed proofs delayed, 16 handshakes at a time | 2 |
| T12 | A compromised or manipulated agent | Do more than it was granted | Grants, scopes and rate limits at the hub, per credential; policy again at the surface | 5, 6 |
| T13 | A manipulated agent | Trigger a destructive action | Risk tiers: `confirm` needs a human, `deny` cannot be overridden by the agent | 6 |
| T14 | A manipulated agent | Get a harmful request approved by hiding it: a filler argument first, the payload out of sight | The prompt shows every argument, marks whatever it shortens, escapes invisible characters, and refuses to ask about what it cannot show in full | 10 |
| T15 | A manipulated agent | Approve its own consent prompt, or raise it under a click already in progress | Prompts accept trusted input only, are outside the exposed tree, and arm Allow after 500 ms | 10 |
| T16 | A manipulated agent | Bury the user in prompts | One attach in flight per agent and surface, attach rate limit per credential, one pending prompt per agent, four in total | 5 |
| T17 | A manipulated agent | Inject script, markup or CSS | No evaluation path exists; text is inserted as text; one validated colour value | 8 |
| T18 | A manipulated agent | Read or change a password, card or OTP field, including after the page reveals it | Private fields carry no value and no checked state, refuse every kind of synthetic input, and stay private for their lifetime | 9 |
| T19 | A manipulated agent | Send the page somewhere hostile | `nav.go` is same-origin, http(s), and limited to allowed path prefixes | 8 |
| T20 | A manipulated agent | Pass hostile arguments to an app handler | Schema validation, undeclared properties rejected, size limits | 7 |
| T21 | A manipulated agent | Keep acting after Stop or Pause, or behind a dialog that hides the indicator | Commands re-check right before they act; the overlay moves into modal dialogs and fullscreen elements; while it cannot be shown, commands hold; after Stop, attach needs approval again | 11 |
| T22 | An agent the user never approved | Learn where the user is from surface listings and events | Without an `observe` grant an agent sees a surface's origin and app name only, and only for surfaces its credential may attach to | 5 |
| T23 | Hostile page content | Instruct the model through names, values, text or error messages | Observations are bounded and marked as page data, including listings and relayed errors; whatever the model then tries is still held by T12 to T21 | 12, 14 |
| T24 | A flood, from either side | Exhaust the hub or freeze the page | Frame size limits, per-credential token buckets and session caps, credit-based streams that charge every frame, a per-frame time budget in the driver, bounded audit records | 5 |
| T25 | Someone editing history | Alter, remove or cut audit records, or act while nothing is recorded | Hash chain, keyed with an HMAC where configured; a head that reveals truncation; acceptance recorded before a request is forwarded; requests refused when the log cannot be written | 13 |
| T26 | A kiosk visitor | Use the agent to leave the intended flow | Kiosk profile: allowlisted actions, annotated elements only, no synthetic input, no navigation, no raw coordinates and no pointer stream | 6 |

## What Reins does not protect against

- **Hostile script inside the app's own origin.** An XSS payload or a malicious
  third-party script runs with the app's authority. It can call the app's functions
  directly and can interfere with the driver. The driver's shadow root and trusted-event
  checks defend against the agent and against stray page styles, not against code
  running in the same JavaScript realm. Keep a strict Content Security Policy.
- **A process running as the same OS user.** It can read the token file and the
  browser's memory. On a kiosk, run the hub as a separate service account.
- **A surface key that the attacker can read.** A key served to a web page is readable
  by anyone who can fetch that page. It only authenticates the hub to the page, and
  the page to the hub, where the page's source is out of the attacker's reach: a
  packaged kiosk app, not a page any local process can download. The demo serves its
  key over loopback for convenience and says so.
- **A page with no key, in front of a fake hub.** The page cannot tell. Reins makes
  the situation visible and never silent (T8), but the person still has to refuse
  the prompt.
- **Traffic confidentiality on loopback.** Frames are plain text on `127.0.0.1`.
  Sealing protects their integrity, not their secrecy: anyone able to capture
  loopback traffic or relay a connection can read commands and observations, and can
  cut the connection.
- **Local denial of service.** A local process can hold the hub's 16 handshake slots
  or its port. Legitimate peers are then refused, never impersonated.
- **An audit log without a key or without an external head.** An unkeyed chain can be
  rewritten by anyone who can write the file. Truncation shows only against a head
  stored where that person cannot change it.
- **A model that is talked into a bad but permitted action.** Policy bounds what an
  agent can do. It cannot judge whether a permitted action was wise. Mark anything
  costly as `sensitive` or `dangerous`.
- **Browser extensions** with access to the page.

## Browser access to loopback

A tab reaches the hub at `ws://127.0.0.1:7346`. What the browser allows depends on
where the page was loaded from. These notes were checked in November 2026 and browser
behaviour here is still changing, so test your target browser.

- **Page served from loopback** (`http://localhost:...`): no permission needed.
- **Page served from a public `https:` origin, Chrome and Edge**: `ws://` to an IP
  literal or `localhost` is exempt from mixed-content blocking, but Local Network
  Access applies. The user is asked to allow the site to reach apps on the device
  (permission `loopback-network`). Chrome announced WebSocket coverage for version
  147; expect the prompt. A cross-origin iframe also needs
  `allow="loopback-network"` from its embedder. Public pages on plain `http:` are
  refused without a prompt.
- **Firefox**: loopback counts as a secure origin for mixed content. WebSocket
  behaviour was not verified.
- **Safari**: has historically blocked `ws://127.0.0.1` from `https:` pages. Treat it
  as unsupported unless you have tested it. Serve the app from loopback, or use the
  in-page port transport.
- **Managed devices and kiosks**: Edge documents the policies
  `LoopbackNetworkAllowedForUrls` and `LoopbackNetworkBlockedForUrls`, and the older
  `LocalNetworkAccessAllowedForUrls`. Chrome is reported to use the same names. Use
  them to pre-approve the kiosk app's origin so no prompt appears.

The driver reports a blocked or refused connection as `offline` and keeps retrying
with backoff. It never treats a failed connection as permission to skip policy.

## Relation to the Model Context Protocol

The MCP adapter follows the MCP security guidance for local servers:

- It speaks **stdio**, the transport the guidance recommends for local servers, so it
  opens no listening socket of its own.
- The hub, which does listen, binds loopback only, validates `Origin` and `Host`, and
  authenticates every connection.
- Session and surface ids are labels. Holding one authorises nothing.
- Tools carry annotations (`readOnlyHint`, `destructiveHint`, `openWorldHint`) so a
  host can ask its user before a call that changes the page.
- Text from a page or the hub in tool results is marked as data. The MCP
  specification asks hosts to keep a human able to refuse tool calls; Reins adds its
  own on-screen consent for sensitive actions, which holds even if the host does not
  ask.
- The scopes the adapter is started with are a ceiling. A model cannot ask for more
  in a tool call.

The adapter is built on MCP TypeScript SDK 1.x, which negotiates protocol revisions
up to `2025-11-25`. The stateless revision `2026-07-28` needs a newer SDK.

## Kiosk deployment checklist

1. Run the hub with `--profile kiosk`, and create the driver with `policy: 'kiosk'`.
2. Give the app a surface key (`--surface-key <appId>=<file>`) and start the hub with
   `--require-key`. Ship the key inside the packaged app, not from a URL other
   processes can fetch.
3. Allow exactly one origin, the kiosk app's.
4. Give the agent credential a name, only the scopes it needs, and the origins it may
   attach to.
5. Annotate only the elements the assistant should see with `data-reins-id`.
6. Mark every action with the right risk. Add `actions` overrides for anything that
   must stay off whatever its risk tier says.
7. Run the hub under its own OS account. The hub restricts the token, key and audit
   files to that account when it creates them; check files that existed before.
8. Pre-approve loopback access for the kiosk origin by browser policy.
9. Key the audit log (`--audit-key-file`), ship the log and its head off the machine,
   and verify the chain against the head on arrival.
10. Reset the app session whenever the assistant detaches.

## Review

Version 0.1 was reviewed adversarially by a reviewer that did not write it. The
review reported twenty findings, most with a proof against the running code. Each
was fixed and has a regression test: see `security.test.ts` in
`packages/driver/test` and `packages/hub/test`, and `seal.test.ts` in
`packages/core/test`. The limits that remain are the ones listed under "What Reins
does not protect against".

## Reporting

This repository is private. Report problems to its owner directly.
