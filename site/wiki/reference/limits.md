---
title: Limits
description: Every size, time and count the protocol fixes, in one place. Frame sizes, timeouts, capacities, rates and the bounds on prompts and observations.
order: 50
---

## The announced limits

The hub announces these in `welcome`, and they can be configured:

| Limit | Default | Meaning |
|---|---|---|
| `maxText` | 262 144 (256 KiB) | The UTF-8 bytes of one text frame |
| `maxBinary` | 16 384 (16 KiB) | The bytes of one binary frame |
| `heartbeatMs` | 15 000 | Idle time after which a side sends `ping`. A peer silent for 2.5 times this is dropped. |
| `reqTimeoutMs` | 15 000 | How long a request waits for its `res` |
| `consentTimeoutMs` | 60 000 | Extra time the hub allows a request that waits on a consent prompt |

A size in bytes counts the UTF-8 bytes of text. A length in characters counts UTF-16 code units unless code points are named. A size limit applies to a frame after its seal is removed.

## By topic

**Connecting.** Default port 7346. Nonces and secrets are 32 random bytes. Keys shorter than 32 characters are rejected. A peer has 5 s to send `hello`, and 5 s for key confirmation. A failed proof is answered after 200 ms, doubling up to 3 s, counting failures in the last minute. At most 16 handshakes pending. Before authentication the hub holds at most 16 messages and 64 KiB from a connection.

**Links.** A link queues at most 4096 inbound messages and 16 MiB. A peer whose send buffer at the hub holds more than max(8 MiB, 4 × `maxText`) is closed.

**Manifest.** At most 64 KiB, 256 actions and 64 views. Names are at most 64 characters. Canonical JSON nests at most 100 levels deep. While connected, a surface can send 2 `manifest.update` requests a second after a burst of 20, bring 64 action names a minute that it never had before, and have at most 1024 names in all, removed ones included (0.2). The MCP adapter's reply lists at most 40 added actions and 6000 characters of them, 1000 for one, and 2000 characters of removed names.

**Results and observations.** An action result is at most 32 KiB. Names are cut to 120 characters and values to 200. `read` returns 2000 characters by default and 8000 at most. What changed on the page, in the reply of the MCP adapter to an action, is at most 1200 characters; a value one step of `reins_batch` takes from another is at most 4000 characters of JSON. A cursor label is at most 40 characters, an agent's display name 64 code points. `evt ui` is sent at most once per 100 ms.

**Consent.** One pending prompt per agent, four in total. Arguments on a card: at most 40 keys and items in total, nesting of 4, 2000 code points. Allow arms after 500 ms. A key answers a prompt no sooner than 500 ms after the prompt appeared or moved, after the focus landed on the button and after any other key, and no sooner than 3 s after the last key that types. At most two combining marks in a row are shown as they are. A cool-off of 2 s doubling to 60 s after a refusal; three refusals in a row revoke the grant. A withdrawn prompt shows its notice for 1.5 s. A `ui.*` command gives up after the person has kept using the page for 5 s.

**Requests that wait (0.2).** A request waits `consent.waitMs`, 10 minutes under `open` and `guarded`, from when it joined the list. The list holds 3 requests of one agent and 12 in all. A ticket is 1 to 32 characters of `[A-Za-z0-9_-]` with at least 96 bits from a CSPRNG (the reference driver: 22 characters); the hub keeps at most 3 tickets of one session on one surface and 16 in all, each for `ms` plus `reqTimeoutMs`, and answers `E_BUSY` over that. An attach prompt offers at most 8 actions (`human.offer`). A rule `allow` for a time lasts `human.allowMs`, 15 minutes, and a rule's `ms` on the wire is at most a day. `human.burst`: 60 unasked runs of one action in 10 minutes under `open`, 20 under `guarded`. The notice after a refusal stays 8 s. The SDK waits for the person's answer up to ten minutes by default; a tool's `wait` is at most 150 s.

**Safeguards (0.2).** A preview has a summary of at most 200 code points and at most 8 changes, with labels of 60 and values of 120. A preview function and an undo function have 10 s each. `human.undoMs` is at most 600 000, and at most 8 calls of a page can be undone at a time. Of content others wrote the driver keeps 65 536 characters for a grant, from at most 32 marked parts of one answer and 8192 characters of each. The latest 16 canaries of a page count. The notice of a tripwire stays 60 s. See [Safeguards](../guides/safeguards.md).

**Passes.** A pass has to be used within 10 minutes of being made. The site of its first use can go on using it for 12 hours. See [Any tab](../guides/any-tab.md#pasted-code).

**Grants.** A burst of 3 attaches per credential and surface, then one every 2 s. A surface holds at most 32 grants. Lifetimes come from the policy: see [Policy fields](policy-fields.md).

**What the person sets.** A confirm step arms after 500 ms. More than 20 changes of what the person set within one second end the grant. The activity list holds the last 50 commands.

**Chat.** A message is 1 to 4000 characters after trimming, a status note at most 80. A status reads `idle` again after 2 minutes. The room keeps the last 200 messages. `chat.read` returns 20 messages by default, 50 at most, 128 KiB at most. The hub relays the person's messages to one agent at 5 a second after a burst of 10. `reins_chat wait` lasts 90 s by default and 150 s at most; the adapter keeps 100 unread messages and hands over 20 at a time. `chat-serve` gives one run 120 s by default and reads 64 KiB of its output.

**Pointer streams.** An initial credit of 512 points. At most 2729 points in a frame. Credit comes back once a quarter of the window is consumed. Droppable frames may be dropped above 256 KiB of surface backlog, and a stream is closed above 1 MiB. Playback speeds up above 120 ms of lag, to 4 times at 600 ms. A glide takes between 120 and 900 ms.

**The hub.** 64 surfaces, 32 agents, 4 sessions per credential, 8 streams per agent. `hub.info` and `surfaces.list`: 10 a second, burst 20. Surface admission: 2 a second per origin. Agent admission: 2 a second per credential, burst 20.

**The audit log.** At most 1000 records waiting before the hub fails closed. At most 20 refusal records per second per connection.

**The page.** Commands start within a budget of 6 ms, after which the driver yields to the next animation frame, or for one task in a hidden tab.

**Shell sessions.** A session ends after 30 minutes without a call.

## Every number, from the test vectors

The conformance suite keeps every number the specification states in one file, `conformance/vectors/limits.json`, and checks the reference implementation against it. This table is that file, flattened:

<!-- @limits -->

Times are in milliseconds and sizes in bytes unless the name says otherwise. See the [vector page for limits.json](/conformance/vectors/limits.json) for its notes.

## Further reading

- [Rate limits and capacity](../concepts/rate-limits-and-capacity.md)
- [Specification, section 4](/docs/SPEC.md#4-framing) and [section 13](/docs/SPEC.md#13-hub-behaviour)
