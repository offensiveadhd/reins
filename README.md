# Reins

Reins is a protocol, and a reference implementation, for letting an AI agent drive a
web app that is running in a browser tab. The agent reads the screen as a compact
tree, calls the app's own actions, moves a visible cursor and puts data in front of
the user. The app decides what an agent may do, the user watches and can stop it, and
a kiosk can lock it down to a fixed allowlist.

```
  agent harness                 hub (loopback)                  browser tab
 ┌──────────────┐   reins.v1   ┌──────────────┐   reins.v1   ┌────────────────┐
 │ agent SDK    │◄────────────►│ broker       │◄────────────►│ driver         │
 │ or MCP tools │  ws / port   │ auth, grants │  ws / port   │ app actions,   │
 └──────────────┘              │ policy, audit│              │ UI tree, cursor│
                               └──────────────┘              └────────────────┘
```

- **Live.** One message moves the cursor smoothly at display rate. A binary pointer
  stream with credit-based flow control carries live trajectories.
- **Cheap in tokens.** A model learns an app from a prompt card of about a thousand
  characters, reads the screen as a tree of similar size, and afterwards gets deltas.
  Bulk data goes to the screen without passing through the model.
- **Guarded.** Actions carry a risk tier. Policy answers allow, confirm or deny.
  Sensitive actions need the person's approval on screen, private fields are never
  read, and nothing in the protocol evaluates agent-supplied code. Authenticated
  sessions are sealed frame by frame.
- **Kiosk ready.** A profile for unattended stations: allowlisted actions, annotated
  elements only, no synthetic input, no navigation, hash-chained audit log.

The protocol is specified in [docs/SPEC.md](docs/SPEC.md). The threat model is in
[docs/SECURITY.md](docs/SECURITY.md).

## Try the demo

Requires Node 22 or newer.

```bash
npm install
npm run build
```

In three terminals:

```bash
npm run demo:hub
```

```bash
npm run demo
```

```bash
npm run demo:agent
```

Open <http://127.0.0.1:5173> before starting the agent. The page asks you to approve
the agent, then you can watch it order a coffee: it moves its cursor, clicks, calls
app actions, shows a chart from a file, circles the total with the live pointer
stream, and stops at the consent prompt before placing the order. Open
<http://127.0.0.1:5173/?profile=kiosk> to see the same script under the kiosk policy,
where synthetic clicks and placing the order are refused outright.

`npm run demo:hub` starts the hub with the open profile, a surface key for the demo
app, and a keyed audit log under `.reins/`. `npm test` runs every package's tests.

What the run looks like:

| | |
|---|---|
| ![The page asks before the agent may attach](docs/demo/1-attach-consent.jpg) | ![The agent's cursor, a toast and a highlight](docs/demo/2-cursor-toast-highlight.jpg) |
| The page asks before an agent may attach. | The agent's cursor, a captioned toast, a highlight. |
| ![Order filled in, chart shown, pointer stream circling the total](docs/demo/3-order-chart-pointer-stream.jpg) | ![The page asks before a sensitive action](docs/demo/4-action-consent.jpg) |
| Order filled in, chart sent from a file, the live pointer stream circling the total. | A sensitive action waits for the person. |

The indicator stays reachable when the app opens a modal dialog:

![Indicator with Pause and Stop above a modal dialog](docs/demo/5-indicator-over-modal-dialog.jpg)

## Make an app drivable

```js
import { createDriver, ReinsError } from '@reins/driver';

const driver = createDriver({
  app: { id: 'brew-kiosk', name: 'Brew Kiosk', version: '1.0.0' },
  policy: 'guarded', // or 'open', 'kiosk', or a profile with overrides
});

driver
  .action(
    {
      name: 'cart.add',
      description: 'Add a drink to the order.',
      risk: 'safe',
      params: {
        type: 'object',
        properties: { sku: { type: 'string', enum: ['latte', 'mocha'] }, qty: { type: 'integer', minimum: 1, maximum: 9 } },
        required: ['sku'],
      },
    },
    ({ sku, qty = 1 }) => cart.add(sku, qty),
  )
  .action({ name: 'order.submit', description: 'Place the order.', risk: 'sensitive' }, () => cart.submit())
  .view({ name: 'chart', description: 'Bar chart panel.' }, (data) => renderChart(data))
  .state('cart', () => cart.summary());

await driver.connect();
```

Pass `key` when the hub has a surface key for the app. With a key the page and the hub
prove themselves to each other and the session is sealed. Without one the driver
treats the hub as unverified: it always asks the person before an agent attaches, and
the kiosk profile refuses to start.

Mark the elements an agent should see by name with `data-reins-id="cart.checkout"`.
Use `data-reins="ignore"` to hide a subtree and `data-reins="private"` for anything an
agent must never read. Password, card and one-time-code fields are private
automatically.

## Drive it from an agent

```js
import { connect } from '@reins/agent';

const client = await connect({ name: 'Barista AI' });
const [surface] = await client.surfaces();
const kiosk = await client.attach(surface.s, { scopes: ['observe', 'act', 'cursor', 'show'] });

console.log(kiosk.card());              // the prompt card for a model
console.log(await kiosk.observeText()); // the screen, compact
await kiosk.cursor.move('#menu.latte');
await kiosk.act('cart.add', { sku: 'latte', qty: 2 });
console.log(await kiosk.observeText()); // only what changed
```

The same from a shell, in this repository: `npm run reins -- surfaces`,
`npm run reins -- card`, `npm run reins -- observe`,
`npm run reins -- act cart.add '{"sku":"latte"}'`.

## Use it from an MCP harness

The adapter is a stdio MCP server with eight tools (`reins_surfaces`, `reins_attach`,
`reins_observe`, `reins_act`, `reins_ui`, `reins_cursor`, `reins_show`, `reins_batch`).
With Claude Code, from this repository:

```bash
claude mcp add reins -- node packages/mcp/dist/cli.js --token-file .reins/token
```

Add `--data-dir <folder>` to let `reins_show` send JSON files from that folder to an
app view without the model reading them.

## Without a network

The broker is transport-agnostic, so an assistant that runs inside the browser can
reach a page over in-memory links instead of a socket:

```js
import { Broker } from '@reins/hub/broker';
import { linkPair, randomToken } from '@reins/core';

const key = randomToken();
const broker = new Broker({
  agents: [{ kid: 'local', key, origins: [location.origin] }],
  surfaces: { origins: [location.origin] },
  policy: 'guarded',
});

const [pageEnd, hubEnd1] = linkPair();
broker.accept(hubEnd1, { origin: location.origin });
await createDriver({ app, link: pageEnd }).connect();

const [agentEnd, hubEnd2] = linkPair();
broker.accept(hubEnd2, { origin: location.origin });
const client = await connect({ link: agentEnd, kid: 'local', key });
```

## Policy profiles

| | `open` | `guarded` | `kiosk` |
|---|---|---|---|
| intended for | local development | a person's own browser | unattended stations |
| attach | allowed | the user approves | allowed for a provisioned agent |
| safe / sensitive / dangerous actions | allow / confirm / confirm | allow / confirm / deny | allow / deny / deny |
| scopes | all | all | observe, act, cursor, show |
| what the tree exposes | interactive elements | interactive elements | annotated elements only |
| navigation | same origin | same origin | off |
| user controls | pause, stop | pause, stop | pause |

The hub has a policy of its own. A request has to pass both.

## Packages

| Package | What it is |
|---|---|
| [`@reins/core`](packages/core) | Wire types, codec, schema validation, policy engine, flow control, crypto, RPC. Runs anywhere, no dependencies. |
| [`@reins/hub`](packages/hub) | The broker, its loopback WebSocket server and the `reins-hub` command. |
| [`@reins/driver`](packages/driver) | The in-page runtime: UI tree, command execution, cursor, consent prompt, indicator. |
| [`@reins/agent`](packages/agent) | The agent SDK and the `reins` command. Runs in Node and in the browser. |
| [`@reins/mcp`](packages/mcp) | The MCP adapter and the `reins-mcp` command. |
| [`examples/kiosk`](examples/kiosk) | Brew Kiosk, the demo app, and a scripted agent. |

## Status

Version 0.1. The demo has been run end to end in Chromium, served from loopback. Other
browsers, and pages served from a public origin, have not been tested: see the browser
notes in [docs/SECURITY.md](docs/SECURITY.md#browser-access-to-loopback).
