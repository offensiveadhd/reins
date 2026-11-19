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
| T5 | A local process | Forge `Origin` and pose as a surface | Surface keys: `requireKey` refuses every surface without one | 4 |
| T6 | A local process | Listen on the hub's port first and collect agent traffic | The hub must prove it holds the agent's secret before the agent sends anything | 2 |
| T7 | A local process | Relay an agent's connection to the real hub, then inject, alter, reorder or replay commands on the authenticated session | Sealed sessions: every message carries a MAC under keys bound to both nonces and to the exact `challenge`, `hello` and `welcome` texts, each behind its byte length, with a sequence number. Text that is not well-formed Unicode is never sealed or opened. Key confirmation before the hub acts on `hello`. Withholding the tail of a direction is not detected (see below) | 2 |
| T8 | A local process | Pose as the hub to a page that holds no key | The page treats the hub as unverified: no attach is ever silent, the prompt and the indicator say so, and the kiosk profile refuses to run without a key | 4, 11 |
| T9 | A local process or a log reader | Steal the agent secret | Never in URLs or logs; the secret itself never crosses the wire; a new secret file is written inside an owner-only temporary directory and linked into place; an existing one is refused (POSIX) or restricted again (Windows) when others can use it; on Windows every access entry but the current user's is removed, inherited or set on the file itself, and the ACL is read back to confirm it; failing to restrict a secret is fatal | 2, 3 |
| T10 | Anyone replaying captured traffic | Replay a handshake or a frame | Fresh nonces from both sides in every proof; sequence numbers in every sealed frame | 2 |
| T11 | Someone guessing the secret | Many handshakes | 256-bit secrets, short keys rejected at configuration, failed proofs delayed and nothing more kept from that peer, 16 handshakes at a time, 16 messages and 64 KiB held per connection before authentication | 2 |
| T12 | A compromised or manipulated agent | Do more than it was granted | Grants, scopes and rate limits at the hub, per credential; policy again at the surface | 5, 6 |
| T13 | A manipulated agent | Trigger a destructive action | Risk tiers: `confirm` needs a human, `deny` cannot be overridden by the agent | 6 |
| T14 | A manipulated agent | Get a harmful request approved by hiding it: a filler argument first, the payload out of sight, look-alike or invisible characters | The prompt shows every argument in full, escapes every invisible, blank or look-alike code point (also in agent names, reasons, toasts and labels), refuses to ask about what does not fit on a card, and keeps Allow inactive until a tall card was scrolled to its end | 10 |
| T15 | A manipulated agent | Approve its own consent prompt, or raise it under a click already in progress | Prompts accept trusted input only, are outside the exposed tree, and arm Allow after 500 ms; the indicator stays above the prompt's backdrop | 10, 11 |
| T16 | A manipulated agent | Bury the user in prompts | One attach in flight per credential and surface, attach rate limit per credential, one pending prompt per agent and four in total, a cool-off after each refusal (T31) | 5, 10 |
| T17 | A manipulated agent | Inject script, markup or CSS | No evaluation path exists; text is inserted as text; one validated colour value | 8 |
| T18 | A manipulated agent | Read or change a password, card or OTP field, including after the page reveals it or swaps the node | Private fields carry no value and no checked state; they refuse every kind of synthetic input, also input that would change them without targeting them (clearing an editable that holds one, a radio of their group, a form reset); Tab never lands on them; they stay private for their lifetime and across a node swap; their text never names another node | 9 |
| T19 | A manipulated agent | Send the page somewhere hostile | `nav.go` is same-origin, http(s), and limited to allowed path prefixes | 8 |
| T20 | A manipulated agent | Pass hostile arguments to an app handler | Schema validation, undeclared properties rejected, size limits | 7 |
| T21 | A manipulated agent | Keep acting after Stop or Pause, or behind a dialog that hides the indicator | Commands re-check right before they act; Pause and Stop halt the cursor and drop queued pointer points; the overlay moves into modal dialogs and fullscreen elements; while it cannot be shown, commands hold; after Stop, attach needs approval again | 11 |
| T22 | An agent the user never approved | Learn where the user is, or which surfaces exist, from listings, events and errors | Without an `observe` grant an agent sees a surface's origin and app name only, and only for surfaces its credential may attach to; any other surface id answers exactly like a missing one; `hub.info` counts only what the agent may see; `ui`, `state` and `nav` events reach only grants with `observe` | 5 |
| T23 | Hostile page content | Instruct the model through names, values, text or error messages | Observations are bounded and marked as page data, including listings and relayed errors; whatever the model then tries is still held by T12 to T21 | 12, 14 |
| T24 | A flood, from either side | Exhaust the hub or freeze the page | Frame size limits; bounded inbound queues; per-credential token buckets, `hub.info` and `surfaces.list` included; admission rates for surfaces and agents; session caps; a peer that does not read is closed; credit-based streams that charge every frame against one point budget per credential and surface; a per-frame time budget in the driver; bounded audit records | 5 |
| T25 | Someone editing history | Alter, remove or cut audit records, or act while nothing is recorded | Hash chain, keyed with an HMAC where configured; argument digests keyed the same way; a head that reveals truncation, replaced atomically; acceptance recorded before a request is forwarded; attach and audited requests refused when the log cannot be written | 13 |
| T26 | A kiosk visitor | Use the agent to leave the intended flow | Kiosk profile: allowlisted actions, annotated elements only, no synthetic input, no navigation, no raw coordinates and no pointer stream | 6 |
| T27 | A local process without the surface key | Connect as a surface claiming the app id of a keyed app, to receive the commands meant for it | The hub demands the key for every app id it holds one for, with or without `requireKey`; `SurfaceInfo.verified` tells agents which surfaces proved a key | 4 |
| T28 | Hostile page content | Forge the adapter's own status lines (`2 ok`, `3 skipped`) inside a `reins_batch` result, so the model believes steps ran that did not | Page text sits on lines of its own behind `\| `, apart from the step results | 14 |
| T29 | Whatever listens on the hub's port | Put text in front of the model through a handshake that never completes | An error from an unfinished handshake is one clipped line marked `[unverified hub data]` | 2, 14 |
| T30 | A user who can write to the hub's working directory | Plant an `icacls.exe` for the hub to run with its rights | `icacls` is run by absolute path from `%SystemRoot%\System32`, without a shell | 3 |
| T31 | A manipulated agent | Re-raise a refused prompt until the person gives in, or change the page while a prompt is up so that what they approve is not what they see | A cool-off of 2 s doubling to 60 s after each refusal or timeout, per agent for actions and surface-wide for attach; three refusals in a row revoke the grant; while a prompt is showing or queued only read-only methods are served, from every agent; a withdrawn prompt becomes a "Request withdrawn" notice; a remembered approval counts only once its handler ran | 10, 11 |
| T32 | An agent session that disconnects | Leave an attach prompt standing for an agent that is gone | The hub sends the surface `detach {why:"agent"}`, which withdraws the prompt | 11 |
| T33 | Hostile page content | Drive the operator's terminal with escape sequences printed by the agent CLI | Control characters in page text are printed escaped | 14 |
| T34 | A web page using DNS rebinding | Read the demo page, and the surface key it serves, from a hostile name | The demo server refuses a `Host` that is not a loopback name with its port | 1 |
| T35 | A web page that embeds the app in a frame | Cover or overlay the consent prompt and the indicator with its own content, or place the frame under a click the person is about to make, so that a request is approved, or an agent stays attached, without the person seeing it | The driver does not connect inside a frame: `connect()` fails with `E_DENIED` before anything is sent to the hub or shown, unless the app's policy sets `framed` | 10, 11 |
| T36 | A web page, or a local process of another user, that finds a shell session's port | Use the grant the person approved for the agent | The session listens on loopback, on a port of its own, and answers only a caller that sends its bearer secret, compared in constant time; the secret is in a file only the user's account can read; a request that carries `Origin`, or names another host, is refused even with the secret | 1, 3 |
| T37 | A web page | Learn where the hub's files are, or reach the token, through what the hub leaves in the user's Reins folder | The announcement and the launcher are files, not something the hub serves: the hub still answers plain HTTP with a bare status, and a page learns nothing a prompt did not tell it. The announcement names the token file and never holds the token | 3 |

## What Reins does not protect against

- **Hostile script inside the app's own origin.** An XSS payload or a malicious
  third-party script runs with the app's authority. It can call the app's functions
  directly and can interfere with the driver. The driver's shadow root and trusted-event
  checks defend against the agent and against stray page styles, not against code
  running in the same JavaScript realm. Keep a strict Content Security Policy.
- **A process running as the same OS user.** It can read the token file, the file of a
  running shell session and the browser's memory, and it can replace the launcher that
  agents run. On a kiosk, run the hub as a separate service account, and start it with
  `--no-announce`: nobody there needs the launcher.
- **A Reins folder that someone else can write.** The hub creates `~/.reins` for the
  current user alone, but it does not take a folder back that already exists with wider
  permissions. Whoever can write there can replace the launcher, which agents run with
  the user's rights, or point agents at another token file.
- **A surface key that the attacker can read.** A key served to a web page is readable
  by anyone who can fetch that page. It only authenticates the hub to the page, and
  the page to the hub, where the page's source is out of the attacker's reach: a
  packaged kiosk app, not a page any local process can download. The demo serves its
  key over loopback for convenience and says so.
- **A page that chose to run inside a frame.** With `policy.framed` the driver connects
  in a framed page, and it cannot see what the embedding page draws over the prompt or
  the indicator (T35). Set it only for a page whose embedders you control, and enforce
  that with a `Content-Security-Policy: frame-ancestors` header. A page that is never
  meant to be framed should send `frame-ancestors 'none'` in any case, as the demo does.
- **A page with no key, in front of a fake hub.** The page cannot tell. Reins makes
  the situation visible and never silent (T8), but the person still has to refuse
  the prompt.
- **Traffic confidentiality on loopback.** Frames are plain text on `127.0.0.1`.
  Sealing protects their integrity, not their secrecy: anyone able to capture
  loopback traffic or relay a connection can read commands and observations, and can
  cut the connection.
- **A relay that withholds the tail of one direction.** Injection, alteration,
  reordering, replay, and a drop followed by a later message are detected. Silently
  withholding the last messages of a direction is not: neither end notices until the
  heartbeat drops the silent peer (2.5 × `heartbeatMs`, 37.5 s by default), and a
  request waiting for an answer fails with `E_TIMEOUT` first.
- **Local denial of service.** A local process can hold the hub's 16 handshake slots
  or its port, or use up a surface origin's admission rate. Legitimate peers are then
  refused, never impersonated.
- **An audit log without a key or without an external head.** An unkeyed chain can be
  rewritten by anyone who can write the file. Truncation shows only against a head
  stored where that person cannot change it. Without a key, `args` is a plain SHA-256,
  so a reader of the log can confirm a guess of a low-entropy argument (a PIN, a
  quantity).
- **Activity that is not audited.** `cursor.*`, `show.clear` and pointer frames are not
  recorded, and so still flow while the log cannot be written. They are visual and
  change nothing in the app.
- **Remembered approvals.** With `remember: session` one approval covers the action
  name with any arguments for the rest of the grant. Only the `open` profile remembers
  by default.
- **Surface ids reveal a count.** Ids are sequential (`s1`, `s2`, ...), so an agent
  learns how many surfaces connected before the ones it sees. This is accepted.
- **Inherited permissions on Windows.** The hub restricts the files and directories it
  creates, but a parent directory that grants another user the right to change
  permissions, through inheritance, lets that user take the files back. Keep the hub's
  files under a directory only its account controls.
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
  `allow="loopback-network"` from its embedder, and the driver connects inside a frame
  only with `policy.framed` (T35). Public pages on plain `http:` are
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
- The shell tools give the same eight tools to an agent that has a shell and no
  registration. A grant ends with the agent's connection, so one process holds the
  connection between commands and listens on loopback for them (T36). It ends when
  asked, or after 30 minutes without a call, and the hub then ends the grant and tells
  the page.
- The hub, which does listen, binds loopback only, validates `Origin` and `Host`, and
  authenticates every connection.
- Session and surface ids are labels. Holding one authorises nothing.
- Tools carry annotations (`readOnlyHint`, `destructiveHint`, `openWorldHint`) so a
  host can ask its user before a call that changes the page.
- Only `reins_attach` attaches, so a tool marked read-only never raises a prompt on
  the page or obtains scopes.
- Text from a page or the hub in tool results is marked as data. In batch results it
  sits on lines of its own behind `| `; an error from an unfinished handshake is marked
  `[unverified hub data]`. The MCP
  specification asks hosts to keep a human able to refuse tool calls; Reins adds its
  own on-screen consent for sensitive actions, which holds even if the host does not
  ask.
- The scopes the adapter is started with are a ceiling. A model cannot ask for more
  in a tool call.

The adapter is built on MCP TypeScript SDK 1.x, which negotiates protocol revisions
up to `2025-11-25`. The stateless revision `2026-07-28` needs a newer SDK.

## Kiosk deployment checklist

1. Run the hub with `--profile kiosk`, and create the driver with `policy: 'kiosk'`.
2. Give the app a surface key (`--surface-key <appId>=<file>`); the hub then demands it
   from any surface claiming that app id. Start the hub with `--require-key` as well,
   so that every surface without a key is refused. Ship the key inside the packaged
   app, not from a URL other processes can fetch. Check that the app is listed as
   `verified`.
3. Allow exactly one origin, the kiosk app's.
4. Give the agent credential a name, only the scopes it needs, and the origins it may
   attach to.
5. Annotate only the elements the assistant should see with `data-reins-id`.
6. Mark every action with the right risk. Add `actions` overrides for anything that
   must stay off whatever its risk tier says.
7. Run the hub under its own OS account, from a working directory and under parent
   directories that only that account controls. The hub restricts the token, key and
   audit files, and the directories it creates, to that account, and stops if it
   cannot. It refuses an existing secret file or audit log that others can use (POSIX) or
   restricts it again (Windows).
8. Pre-approve loopback access for the kiosk origin by browser policy.
9. Key the audit log (`--audit-key-file`), ship the log and its head off the machine,
   and verify the chain against the head on arrival.
10. Reset the app session whenever the assistant detaches.

## Review

Version 0.1 had two adversarial reviews, by reviewers that did not write the code.

The first reported twenty findings, most with a proof against the running code.

The second was run on the fixes by four independent reviewers, one each for sealing
and the handshake; the driver; hub authorisation and limits; and the audit log, secret
files, the MCP adapter and the demo. They reported 35 findings, none high and six
medium, each with a proof against the running code.

Every finding of both reviews was fixed, except the limits listed under "What Reins
does not protect against". The fixes have regression tests; those of the second review
are named `R2-` and live mostly in `security.test.ts` in `packages/driver/test` and
`packages/hub/test`, in `seal.test.ts`, `link.test.ts` and `rpc.test.ts` in
`packages/core/test`, in `packages/mcp/test/mcp.test.ts`, in `packages/agent/test` and in
`examples/kiosk/test`. A few smaller gaps that turned up afterwards, while these
documents were brought in line with the code and when the tests first ran on hosted
Windows and Linux machines, were closed the same way.

## Reporting

Report a suspected vulnerability privately to the maintainers of this repository, not
in a public issue. Include what you did, what happened and what you expected.
