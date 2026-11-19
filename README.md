<p align="center">
  <img src="docs/media/hero.svg" width="100%" alt="Reins. Let an AI agent drive your web app. You hold the reins.">
</p>

<p align="center">
  <a href="https://github.com/offensiveadhd/reins/actions/workflows/ci.yml"><img src="https://github.com/offensiveadhd/reins/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <img src="https://img.shields.io/badge/protocol-0.1-blue" alt="Protocol 0.1">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-green" alt="License: Apache-2.0"></a>
</p>

<p align="center">
  <a href="#see-it-run">See it run</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#install">Install</a> ·
  <a href="#make-an-app-drivable">Make an app drivable</a> ·
  <a href="#drive-it-from-an-agent">Drive it from an agent</a> ·
  <a href="#try-the-demo">Try the demo</a> ·
  <a href="docs/SPEC.md">Spec</a> ·
  <a href="docs/SECURITY.md">Security</a>
</p>

Reins is a protocol, and a reference implementation, for letting an AI agent drive a
web app that is running in a browser tab. The agent reads the screen as a compact
tree, calls the app's own actions, moves a visible cursor and puts data in front of
the person. The app decides what an agent may do, the person watches and can stop it,
and a kiosk can lock it down to a fixed allowlist.

## See it run

<p align="center">
  <a href="docs/media/reins-demo.mp4"><img src="docs/media/reins-demo.gif" width="800" alt="A 30-second film of the Brew Kiosk demo. The page asks before the agent Barista AI may attach, and the person allows it. The agent adds a latte and two mochas and types a name. The person presses Pause, and the agent's next two commands come back refused. Placing the order waits for the person, who allows it, and the order is placed. The person presses Stop, and the agent's access is gone."></a>
</p>

One real session of the Brew Kiosk demo in this repository, recorded in Chromium. The
agent works through the hub, and Allow, Pause, Resume and Stop are real clicks. Select
the picture for the [full-size video](docs/media/reins-demo.mp4) (1080p, no sound). To
run it yourself, see [Try the demo](#try-the-demo). How the film was made is in
[docs/media/film](docs/media/film).

<details>
<summary>Five moments as stills</summary>

<p align="center">
  <img src="docs/media/demo-reel.svg" width="800" alt="Five moments from the Brew Kiosk demo: the page asks before an agent may attach; the agent moves its cursor and shows a toast and a highlight; the order is filled in and a chart is shown; a sensitive action waits for the person; Pause and Stop stay reachable above a modal dialog.">
</p>

</details>

## How it works

<p align="center">
  <img src="docs/media/how-it-works.svg" width="100%" alt="An agent talks to a loopback hub, and the hub talks to the driver in the browser tab, both over reins.v1. A safe action passes the policy and runs. A sensitive action waits until the person approves it on screen.">
</p>

Reins runs in two shapes. With a hub, the agent is outside the browser and reaches the
tab through a broker on loopback. In the tab, the assistant runs in the page itself:
no process and no network, the same protocol over in-memory links.

<details>
<summary>The two shapes as a text diagram</summary>

```
 with a hub: the agent is outside the browser

  agent harness                 hub (loopback)                  browser tab
 ┌──────────────┐   reins.v1   ┌──────────────┐   reins.v1   ┌────────────────┐
 │ agent SDK    │◄────────────►│ broker       │◄────────────►│ driver         │
 │ or MCP tools │  WebSocket   │ auth, grants │  WebSocket   │ app actions,   │
 └──────────────┘              │ policy, audit│              │ UI tree, cursor│
                               └──────────────┘              └────────────────┘

 in the tab: the assistant runs in the page, no process and no network

 ┌──────────────────────────── browser tab ────────────────────────────┐
 │  assistant (agent SDK) ◄──► broker ◄──► driver ◄──► your app         │
 │                  in-memory links, same protocol                      │
 └──────────────────────────────────────────────────────────────────────┘
```

</details>

## What it gives you

- **Live.** One message moves the cursor smoothly at display rate. A binary pointer
  stream with credit-based flow control carries live trajectories.
- **Cheap in tokens.** A model learns an app from a prompt card of about a thousand
  characters, reads the screen as a tree of similar size, and afterwards gets deltas
  of a few hundred. Bulk data goes to the screen without passing through the model.
- **Guarded.** Actions carry a risk tier. Policy answers allow, confirm or deny.
  Sensitive actions need the person's approval on screen, private fields are never
  read, and nothing in the protocol evaluates agent-supplied code. Authenticated
  sessions are sealed frame by frame.
- **Kiosk ready.** A profile for unattended stations: allowlisted actions, annotated
  elements only, no synthetic input, no navigation, hash-chained audit log.

The protocol is specified in [docs/SPEC.md](docs/SPEC.md), the threat model is in
[docs/SECURITY.md](docs/SECURITY.md), and the conformance suite is described in
[conformance/README.md](conformance/README.md).

## Install

Reins ships as one package, `@offensiveadhd/reins`. Requires Node 22 or newer to
build and to run the hub; the browser parts need no Node at all.

From Git, in a project that has a bundler (the package builds itself on install):

```bash
npm i github:offensiveadhd/reins
```

From a tarball, built once in a checkout of this repository with `npm pack`:

```bash
npm i ../reins/offensiveadhd-reins-0.1.0.tgz
```

For a static page with no build step, copy one file out of the package and import it:

```html
<script type="module">
  import { createDriver, connect, Broker, linkPair } from './reins.js';
</script>
```

| File in `dist/bundle/` | What it is | Size |
|---|---|---|
| `reins.js` | The kit: driver, agent SDK, in-tab broker | 275 kB |
| `reins-driver.js` | The driver only (ES module) | 192 kB |
| `reins-driver.iife.js` | The driver as a global, `Reins.createDriver(...)` | 203 kB |
| `reins-agent.js` | The agent SDK only | 65 kB |
| `reins-broker.js` | The in-tab broker only | 102 kB |

Sizes are unminified and uncompressed. The bundles have no dependencies and no
`node:` imports, and they run under a strict Content Security Policy
(`script-src 'self'`, no inline script, no `eval`).

| Import | Use it for | Runs in |
|---|---|---|
| `@offensiveadhd/reins` | The kit: `createDriver`, `connect`, `Broker`, `linkPair`, `randomToken`, `ReinsError` and the protocol types | browser, Node |
| `@offensiveadhd/reins/driver` | Making a page drivable | browser |
| `@offensiveadhd/reins/agent` | Driving a page from an agent | browser, Node |
| `@offensiveadhd/reins/broker` | Hosting the broker yourself, for example inside the tab | browser, Node |
| `@offensiveadhd/reins/hub` | The loopback WebSocket hub, `startHub` | Node |
| `@offensiveadhd/reins/mcp` | The MCP adapter, `createReinsMcpServer` | Node |
| `@offensiveadhd/reins/core` | Wire types, codec, policy, crypto, links | browser, Node |

The package also installs three commands: `reins-hub`, `reins` and `reins-mcp`. Run
them as `npx --no -- <command>` in the project that installed the package. The package
is not on the npm registry, and `reins-mcp` there is the name of an unrelated package:
in a folder that does not have this one, a plain `npx reins-mcp` offers to install
that package instead, and installs it without asking when there is no terminal. With
`--no`, npx runs what is installed or stops. The `--` has to follow it: without it npx
keeps the options written after the command name for itself.

## Make an app drivable

```js
import { createDriver } from '@offensiveadhd/reins';

const driver = createDriver({
  app: { id: 'brew-kiosk', name: 'Brew Kiosk', version: '1.0.0' },
  hub: 'ws://127.0.0.1:7346',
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

The driver connects only in a page that is the top-level document of its tab. Inside a
frame, the page around it could cover the consent prompt and the indicator, so
`connect()` fails there with `E_DENIED`. A page that is embedded on purpose, by pages
you control, opts in with `policy: { profile: 'guarded', framed: true }`.

Mark the elements an agent should see by name with `data-reins-id="cart.checkout"`.
Use `data-reins="ignore"` to hide a subtree and `data-reins="private"` for anything an
agent must never read. Password, card and one-time-code fields are private
automatically.

## Run the assistant in the tab

When the assistant itself runs in the page, for example a model compiled to
WebAssembly or one reached from the page, nothing has to listen on a port. The page
hosts the broker and both sides talk over in-memory links. The same grants, policy
and consent prompts apply.

```js
import { Broker, connect, createDriver, linkPair, randomToken } from '@offensiveadhd/reins';

const key = randomToken(32);
const broker = new Broker({
  agents: [{ kid: 'tab-assistant', key, name: 'Tab assistant', origins: [location.origin] }],
  surfaces: { origins: [location.origin] },
  policy: 'guarded',
});

// the page side
const [pageEnd, brokerEnd] = linkPair();
broker.accept(brokerEnd, { origin: location.origin });
const driver = createDriver({ app: { id: 'my-app', name: 'My app', version: '1.0.0' }, link: pageEnd, policy: 'guarded' });
// ... driver.action(...), driver.view(...), driver.state(...)
await driver.connect();

// the assistant side
const [agentEnd, brokerEnd2] = linkPair();
broker.accept(brokerEnd2, { origin: location.origin });
const client = await connect({ link: agentEnd, kid: 'tab-assistant', key, name: 'Tab assistant' });
const [surface] = await client.surfaces();
const page = await client.attach(surface.s, { scopes: ['observe', 'act', 'cursor', 'show'], reason: 'Help with your order' });
```

A complete page built this way is in
[examples/kiosk/public/inpage.js](examples/kiosk/public/inpage.js). In this shape the
assistant and the app share one JavaScript realm, so the protocol keeps the assistant
to its grant only as far as the assistant's own code goes through it: see "Hostile
script inside the app's own origin" in [docs/SECURITY.md](docs/SECURITY.md).

## Drive it from an agent

Start a hub in the project that installed the package, then connect from Node. The
hub writes its token to `.reins/token` in the folder it was started in and prints the
full path. It also announces itself in your Reins folder (`~/.reins`), so the SDK finds
the token from any folder: it looks in `REINS_TOKEN`, then `REINS_TOKEN_FILE`, then the
token file the running hub announced, then `.reins/token` in the working directory.

```bash
npx --no -- reins-hub --profile guarded --allow-origin http://localhost:5173
```

```js
import { connect } from '@offensiveadhd/reins/agent';

const client = await connect({ name: 'Barista AI' });
const [surface] = await client.surfaces();
const kiosk = await client.attach(surface.s, { scopes: ['observe', 'act', 'cursor', 'show'] });

console.log(kiosk.card());              // the prompt card for a model
console.log(await kiosk.observeText()); // the screen, compact
await kiosk.cursor.move('#menu.latte');
await kiosk.act('cart.add', { sku: 'latte', qty: 2 });
console.log(await kiosk.observeText()); // only what changed
```

The same from a shell, in that folder: `npx --no -- reins surfaces`,
`npx --no -- reins card`, `npx --no -- reins observe`,
`npx --no -- reins act cart.add '{"sku":"latte"}'`.

## Let an agent in with nothing to set up

An agent harness that has a shell needs no registration, no restart and no path. A
hub leaves a launcher in your Reins folder when it starts, and the launcher runs the
same eight tools the MCP adapter has, by the same names, with the same arguments and
the same answers:

```bash
node "$HOME/.reins/reins.mjs" reins_attach '{"reason":"order a coffee"}'
node "$HOME/.reins/reins.mjs" reins_act '{"action":"cart.add","args":{"sku":"latte"}}'
node "$HOME/.reins/reins.mjs" reins_observe
```

That line is the same in bash, zsh and PowerShell, on every system, from any folder.
So a prompt can tell an agent how to reach a page without knowing anything about the
machine, and the agent does the rest itself.

- **The session.** A grant lasts as long as the agent's connection to the hub, and a
  shell command ends when it has printed its answer. The first tool call therefore
  starts a small process in the background that holds the connection, and the grant
  the person approved, for the calls that follow. It ends on `stop`, or after 30
  minutes without a call, and the page then shows that the agent has left.
  `--session <id>` keeps two agents on one hub apart.
- **The arguments** are one JSON object: one argument in single quotes, `@file`, or
  `-` to read standard input. Windows PowerShell (5.1, and PowerShell before 7.3)
  removes the double quotes inside an argument, so pipe the JSON there:
  `'{"action":"cart.add"}' | node "$HOME/.reins/reins.mjs" reins_act -`. The command
  says so when it sees JSON without its quotes.
- **No hub running?** `node "$HOME/.reins/reins.mjs" up --allow-origin <origin of the page>`
  starts one in the background and returns when it is listening. Run again with
  another origin, it restarts the hub it started so that both are admitted. It never
  touches a hub you started by hand. `status` says what is running, `down` stops a
  hub that `up` started.
- **No launcher yet?** A hub writes it when it starts, and so does `reins-tools setup`
  (`npx --no -- reins-tools setup` in a project that has the package). A machine
  where neither has run has no launcher.

What the hub leaves in `~/.reins` (`REINS_HOME` names another folder): `reins.mjs`,
the launcher; `hub-<port>.json`, where the hub is and which file holds its token,
never the token; and, while a shell session runs, `session-<port>-<id>.json`, which
only your account can read. Start the hub with `--no-announce` to leave nothing there.
The person is still asked on the page before an agent may attach: this removes the
setup, not the consent.

## Use it from an MCP harness

The adapter is a stdio MCP server with eight tools (`reins_surfaces`, `reins_attach`,
`reins_observe`, `reins_act`, `reins_ui`, `reins_cursor`, `reins_show`, `reins_batch`).
With Claude Code, once a hub has run on the machine, register the launcher:

```bash
claude mcp add --scope user reins node "$HOME/.reins/reins.mjs" mcp
```

The same line works in bash, zsh and PowerShell: it has no option for the shell or for
`claude` to trip over, the launcher's full path is written into the registration, and
the adapter finds the token of whichever hub is running. Then start a new agent
session; one that is already running does not get the tools. `--scope user` registers
the adapter for every folder: without it, only sessions opened in the folder the
command ran in have the tools.

Without the launcher, name the project that has the package. Run this in the folder
the hub was started in:

```bash
claude mcp add --scope user reins -- npx --no --prefix "$PWD" reins-mcp --token-file "$PWD/.reins/token"
```

On Windows, in PowerShell:

```powershell
claude mcp add --scope user reins '--' cmd /c npx --no --prefix "$PWD" reins-mcp --token-file "$PWD\.reins\token"
```

Then start a new agent session. A session that is already running does not get the
tools.

Each part of the command is there for a reason:

- `--scope user` registers the adapter for every folder. Without it Claude Code
  registers it only for the folder the command ran in, and a session opened anywhere
  else has no Reins tools.
- `"$PWD"` writes full paths into the registration. The harness starts the adapter in
  whatever folder the session is in. From there npx does not find this package, so
  `--prefix` names the project that has it, and a relative `.reins/token` is not found
  either: the tools are listed and every call fails with `E_AUTH`.
- `--no` makes npx run that project's adapter or nothing. A harness starts the command
  without a terminal, and there npx downloads a missing package without asking. On the
  npm registry `reins-mcp` is somebody else's package.
- On Windows `npx` is a `.cmd` script, which not every harness can start directly, so
  the command goes through `cmd /c`. The quotes around `--` are for PowerShell: when
  `claude` was installed with npm, PowerShell drops a bare `--` and the command fails
  with `unknown option '--no'`. In Git Bash use the first form, because Git Bash
  rewrites `/c` into a path.

A model calls `reins_attach` first: it is the only tool that attaches, it asks the
person, and it returns the prompt card. Add `--data-dir <folder>`, a full path for the
same reason, to let `reins_show` send JSON files from that folder to an app view
without the model reading them, and `--scopes` to cap what the model may request.

## Try the demo

In a checkout of this repository:

```bash
npm install
```

Then, in three terminals:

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

Open <http://127.0.0.1:5173/inpage.html> for the in-tab shape: no hub is involved
(only `npm run demo` needs to be running), and a scripted assistant in the page asks
to attach when you press its button.

`npm run demo:hub` starts the hub with the open profile, a surface key for the demo
app, and a keyed audit log under `.reins/`.

What the run looks like:

| | |
|---|---|
| ![The page asks before the agent may attach](docs/demo/1-attach-consent.jpg) | ![The agent's cursor, a toast and a highlight](docs/demo/2-cursor-toast-highlight.jpg) |
| The page asks before an agent may attach. | The agent's cursor, a captioned toast, a highlight. |
| ![Order filled in, chart shown, pointer stream circling the total](docs/demo/3-order-chart-pointer-stream.jpg) | ![The page asks before a sensitive action](docs/demo/4-action-consent.jpg) |
| Order filled in, chart sent from a file, the live pointer stream circling the total. | A sensitive action waits for the person. |

The indicator stays reachable when the app opens a modal dialog:

![Indicator with Pause and Stop above a modal dialog](docs/demo/5-indicator-over-modal-dialog.jpg)

## Policy profiles

| | `open` | `guarded` | `kiosk` |
|---|---|---|---|
| intended for | local development | a person's own browser | unattended stations |
| attach | allowed | the person approves | allowed for a provisioned agent |
| safe / sensitive / dangerous actions | allow / confirm / confirm | allow / confirm / deny | allow / deny / deny |
| scopes | all | all | observe, act, cursor, show |
| what the tree exposes | interactive elements | interactive elements | annotated elements only |
| navigation | same origin | same origin | off |
| a page inside a frame | refused, unless `framed` | refused, unless `framed` | refused, unless `framed` |
| person's controls | pause, stop | pause, stop | pause |

The hub has a policy of its own. A request has to pass both.

## Security

The security model, the threats considered and the limits are in
[docs/SECURITY.md](docs/SECURITY.md). In short:

- The hub listens on loopback only, checks `Origin` and `Host`, and authenticates
  every connection. Authenticated sessions carry a MAC on every frame.
- An agent gets a grant with scopes, never more than its credential, the hub's policy
  and the page's policy allow. The page enforces its policy again by itself.
- Anything marked sensitive waits for the person, who sees the full request. The
  person can pause or stop the agent at any time.
- Text that comes from a page is marked as data wherever a model reads it.

Version 0.1 has had two adversarial reviews by reviewers that did not write the code.
Every finding was fixed and has a regression test. What Reins does not protect
against is listed in the security document; read that list before deploying.

To report a vulnerability, see the Reporting section of
[docs/SECURITY.md](docs/SECURITY.md#reporting).

## Conformance

`conformance/` holds a suite that is traceable to the specification: each test names
the requirement and the section it checks, and a meta-test fails when a normative
sentence in the spec has no test. It includes language-neutral test vectors
(authentication proofs, sealed frames, the pointer frame layout, deltas, policy
decisions), computed independently of this implementation, for anyone writing
another one.

```bash
npm run test:conformance
```

## Browser support

The demo has been run end to end in Chromium, with the page served from loopback.
Firefox, Safari and pages served from a public `https:` origin have not been tested:
see the browser notes in
[docs/SECURITY.md](docs/SECURITY.md#browser-access-to-loopback). The in-tab shape
needs no network access and so is not affected by loopback restrictions.

## Develop

```bash
npm install            # also builds
npm run build          # type-check, bundle, assemble dist/
npm test               # every test
npm run test:conformance
npm run test:package   # pack, install into an empty project, import, type-check
```

CI runs all of these on Ubuntu and Windows.

| Folder | What it is |
|---|---|
| [`packages/core`](packages/core) | Wire types, codec, schema validation, policy engine, flow control, crypto, RPC. Runs anywhere, no dependencies. |
| [`packages/hub`](packages/hub) | The broker, its loopback WebSocket server and the `reins-hub` command. |
| [`packages/driver`](packages/driver) | The in-page runtime: UI tree, command execution, cursor, consent prompt, indicator. |
| [`packages/agent`](packages/agent) | The agent SDK and the `reins` command. |
| [`packages/mcp`](packages/mcp) | The MCP adapter and the `reins-mcp` command. |
| [`packages/kit`](packages/kit) | The single entry point for browser projects. |
| [`conformance`](conformance) | The conformance suite and test vectors. |
| [`examples/kiosk`](examples/kiosk) | Brew Kiosk, the demo app, a scripted agent, and the in-tab example. |

## Status

Protocol 0.1, package 0.1.0. This is a first version: the wire format may change
before 1.0, and a version change is announced in the handshake (see section 16 of the
spec). The package is marked `private` so it cannot be published to a registry by
accident; remove that line when you decide where it should be published.

## License

[Apache-2.0](LICENSE).
