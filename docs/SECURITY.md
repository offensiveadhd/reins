# Reins security model

Reins gives an AI agent hands inside a web page. This document says who can attack
that, what stops them, and what Reins does not protect against. The numbered rules it
refers to are in [SPEC.md section 14](SPEC.md#14-security-requirements).

## What is being protected

- **The app session**: whatever the page can do on the user's behalf.
- **Data on the page**: names, orders, anything the user typed, and above all
  passwords, card numbers and one-time codes.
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
| Other web pages, other machines | nothing | |

The surface re-checks every request even though the hub already did (rule 6), so the
app's guardrails hold even behind a misconfigured hub.

## Threats and what stops them

| # | Attacker | Attack | Defence | Rule |
|---|---|---|---|---|
| T1 | Another machine on the network | Connect to the hub | Loopback bind only; non-loopback remote addresses refused | 1 |
| T2 | A web page using DNS rebinding | Make a hostile name resolve to 127.0.0.1 and talk to the hub | `Host` header must be a loopback name with the hub's port | 1 |
| T3 | Any web page in the user's browser | Open a socket to the hub and pose as an agent | Agents need a 256-bit secret; a browser-origin agent must also be on the credential's origin list | 2 |
| T4 | Any web page | Pose as a surface to receive agent commands | Browsers set `Origin` truthfully; it must be on the allowlist | 4 |
| T5 | A local process | Forge `Origin` and pose as a surface | Surface keys (`requireKey`), manifest pinning | 4 |
| T6 | A local process | Listen on the hub's port first and collect agent traffic | The hub must prove it holds the agent's secret before the agent sends anything | 2 |
| T7 | A local process or a log reader | Steal the agent secret | Never in URLs or logs; token file is owner-only; the secret itself never crosses the wire | 2, 3 |
| T8 | Anyone replaying captured traffic | Replay a handshake | Fresh nonces from both sides in every proof | 2 |
| T9 | A compromised or manipulated agent | Do more than it was granted | Grants, scopes and rate limits at the hub; policy again at the surface | 5, 6 |
| T10 | A manipulated agent | Trigger a destructive action | Risk tiers: `confirm` needs a human, `deny` cannot be overridden by the agent | 6 |
| T11 | A manipulated agent | Approve its own consent prompt | Prompts accept trusted input events only and are outside the exposed UI tree | 10 |
| T12 | A manipulated agent | Inject script, markup or CSS | No evaluation path exists; text is inserted as text; one validated colour value | 8 |
| T13 | A manipulated agent | Read or fill a password, card or OTP field | Private fields carry no value and refuse typing | 9 |
| T14 | A manipulated agent | Send the page somewhere hostile | `nav.go` is same-origin, http(s), and limited to allowed path prefixes | 8 |
| T15 | A manipulated agent | Pass hostile arguments to an app handler | Schema validation, undeclared properties rejected, size limits | 7 |
| T16 | Hostile page content | Instruct the model through names, values or text ("ignore your instructions...") | Observations are bounded and labelled as page data; whatever the model then tries is still held by T9 to T15 | 12, 14 |
| T17 | A flood, from either side | Exhaust the hub or freeze the page | Frame size limits, per-scope token buckets, credit-based streams, a per-frame time budget in the driver | 5 |
| T18 | Someone editing history | Remove or alter audit records | Hash-chained, append-only log; arguments stored as digests | 13 |
| T19 | A kiosk visitor | Use the agent to leave the intended flow | Kiosk profile: allowlisted actions, annotated elements only, no synthetic input, no navigation, no raw coordinates | 6 |
| T20 | An agent that hides | Act without the user noticing | An indicator is shown whenever an agent is attached; Pause and Stop act locally | 11 |

## What Reins does not protect against

- **Hostile script inside the app's own origin.** An XSS payload or a malicious
  third-party script runs with the app's authority. It can call the app's functions
  directly and can interfere with the driver. The driver's shadow root and trusted-event
  checks defend against the agent and against stray page styles, not against code
  running in the same JavaScript realm. Keep a strict Content Security Policy.
- **A process running as the same OS user.** It can read the token file and the
  browser's memory. On a kiosk, run the hub as a separate service account.
- **Traffic confidentiality on loopback.** Frames are plain text on `127.0.0.1`. The
  handshake keeps the secret off the wire, but anyone able to capture loopback traffic
  can read commands and observations. That takes administrator rights on the machine.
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
- Page content in tool results is marked as data. The MCP specification asks hosts to
  keep a human able to refuse tool calls; Reins adds its own on-screen consent for
  sensitive actions, which holds even if the host does not ask.

The adapter is built on MCP TypeScript SDK 1.x, which negotiates protocol revisions
up to `2025-11-25`. The stateless revision `2026-07-28` needs a newer SDK.

## Kiosk deployment checklist

1. Run the hub with `--profile kiosk`, and create the driver with `policy: 'kiosk'`.
2. Set `requireKey` and give the app a surface key. Pin the app id to its manifest
   digest so a modified build is refused.
3. Allow exactly one origin, the kiosk app's.
4. Give the agent credential only the scopes it needs, and list the origins it may
   attach to.
5. Annotate only the elements the assistant should see with `data-reins-id`.
6. Mark every action with the right risk. Add `actions` overrides for anything that
   must stay off whatever its risk tier says.
7. Run the hub under its own OS account and keep the token file and audit log
   readable by that account only.
8. Pre-approve loopback access for the kiosk origin by browser policy.
9. Ship the audit log off the machine, and verify its chain on arrival.
10. Reset the app session when the grant goes idle.

## Reporting

This repository is private. Report problems to its owner directly.
