# Flight Desk: WebMCP tools under Reins

A page whose tools are written for WebMCP (`document.modelContext.registerTool`), driven
under Reins. Everything runs in one tab: the page, a broker and a scripted assistant, with
no hub and no model. [docs/WEBMCP.md](../../docs/WEBMCP.md) is the guide.

## Run it

1. In the repository root, install and build once.

   ```bash
   npm install
   ```

2. Start the example.

   ```bash
   npm run demo:webmcp
   ```

3. Open <http://127.0.0.1:5183>. The first table shows each WebMCP tool with its hint, the
   Reins action it became and the tier of that action.

4. Press "Run the assistant" and then Allow on the card that asks whether the assistant may
   attach. The search runs at once, since the tool says `readOnlyHint`.

5. Answer the two cards that follow. `sort_results` asks because the tool carries no hint,
   and `book_flight` asks because the tool says `consequentialHint`. Deny leaves the flight
   unbooked and the log says so. Allow books it.

`--port 8080` serves it on another port.

## The files

| File | What it is |
|---|---|
| `public/tools.js` | The page as a WebMCP site writes it: three tools, and nothing of Reins |
| `public/main.js` | `installModelContext()`, `adoptWebMcp(driver)`, a broker in the tab, and the scripted assistant |
| `public/index.html`, `public/styles.css` | The page |
| `serve.mjs` | A static server on loopback, with a Content Security Policy that allows no inline script |

To drive the same page from outside the browser, give the driver a hub in place of the
in-tab link (`hub: 'ws://127.0.0.1:7346'`) and attach with the agent SDK or the MCP adapter,
as in the repository's [README](../../README.md#drive-it-from-an-agent).
