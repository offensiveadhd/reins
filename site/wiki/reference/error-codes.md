---
title: Error codes
description: The complete list of error codes in protocol 0.2, what each means, where the specification uses it, and what E_WAITING carries.
order: 30
---

## The codes

A request that fails is answered `res {re, ok:false, e:{code, msg}}`. Error messages are short and safe to show to a model. They never contain stack traces, file paths or secrets.

There are {{fact name="errorCodes"}} codes, and the list is closed:

<!-- @table file="docs/SPEC.md" under="6. Requests, responses, events" n="1" has="E_BAD_FRAME" -->

`bye` also takes `OK`. A receiver reads an unknown code in a `res` as `E_INTERNAL` and in a `bye` as `E_GONE`.

An error may carry `data`, a JSON value that goes with its code. `E_WAITING` (0.2) is the one code that does: `data` is `{tk, ms}`, the ticket of a request that waits for the person's answer and how long it stays in their list. Nothing ran. The agent repeats the request with the ticket once the person has allowed it; a 0.2 hub sends `E_WAITING` to an agent on protocol 0.1 as `E_CONSENT`, without its `data`. See [Requests that wait](../concepts/waiting-requests.md).

## Where each is used

From the conformance vectors, with the section of the specification first:

<!-- @errors -->

## Reading them

A few distinctions save time:

- **`E_DENIED` or `E_CONSENT`.** Policy said no, or a person did: on a prompt, or by blocking the action in the panel. `E_DENIED` will not change if you ask again. `E_CONSENT` might, later, and asking again at once after a refused prompt is answered `E_RATE`.
- **`E_RATE` or `E_BUSY`.** Too fast, or no room. Both pass. `E_BUSY` is also the answer while a consent prompt is up, to chat as to everything else, and when a permission, or the [preview](../guides/safeguards.md#say-what-a-call-would-change) of an action the person approved, changed while the request waited: send it again.
- **`E_NO_SURFACE` or `E_NOT_ATTACHED`.** The surface is not there for you, or it is and you hold no grant on it.
- **`E_SCOPE` or `E_DENIED`.** Your grant does not cover this kind of thing, or the person switched that scope off, or it does and this particular thing is refused.
- **`E_PAUSED`.** Not a refusal of the request: the person holds the reins right now.

[Troubleshooting](../guides/troubleshooting.md) says, for every code, what usually causes it and what to do.

## In the SDK

Every refusal rejects with a `ReinsError`:

```js
import { ReinsError } from '@offensiveadhd/reins';

try {
  await handle.act('order.submit');
} catch (err) {
  if (err instanceof ReinsError) console.log(err.code, err.message);
}
```

An action handler in the app refuses the same way: `throw new ReinsError('E_BAD_ARGS', 'that drink is not in the order')`. Anything else a handler throws reaches the agent as `E_INTERNAL` with a generic message.

## In tool results

The MCP adapter and the shell tools print an error as `error <code>: <message>`. When the message was relayed from a page it is marked `[page data]`, and when it came from a handshake that did not finish, `[unverified hub data]`.

## For implementers

The list is in the test vectors: [`errors.json`](/conformance/vectors/errors.json).
