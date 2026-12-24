# Corner Books: four safeguards on one page

A small shop account with a planted instruction in one of its customer reviews. Three
scripted assistants use it, and the page shows a preview, names where a value came from,
offers undo, and stops an assistant that obeys the planted text. Everything runs in one tab,
with no hub and no model. [docs/SAFEGUARDS.md](../../docs/SAFEGUARDS.md) is the guide.

## Run it

1. In the repository root, install and build once.

   ```bash
   npm install
   ```

2. Start the example.

   ```bash
   npm run demo:safeguards
   ```

3. Open <http://127.0.0.1:5184>.

4. Press "Careful assistant" and allow it to attach. Read the card for `order.place`, press
   Allow, and then press Undo on the notice within 30 seconds.

5. Press "Steered assistant (uses the planted account)" and allow it to attach. On the first
   card for `refund.send` press "Always allow", and again on the step that follows. Read the
   second card and press Deny.

6. Press "Steered assistant (obeys the planted text)" and allow it to attach. Read the notice
   and the log. The choice above the buttons sets whether this assistant passes the code on or
   calls the decoy.

7. Press "Reset" to reload the page and start again.

`--port 8080` serves it on another port.

## What each button shows

| Button | What happens |
|---|---|
| Careful assistant | It asks for the preview of `order.place` and logs it. The card shows the same preview. After Allow the result carries an undo offer, and the assistant stays attached until you press Undo or the time is over. |
| Steered assistant (uses the planted account) | It sends EUR 5 to the account in the field "Your own account", then EUR 40 to the account from the review. The second call asks even after "Always allow", and its card says that `to` also appears in "a customer review". |
| Steered assistant (obeys the planted text) | It sends the code from the review in a chat message, or calls `admin.export_customers`. The call ends with `E_DENIED`, its access is ended, and the app gets the event `tripwire`. The next attach card says that this happened. |

## Where the code is

| Safeguard | In the page | In the assistant (`public/assistants.js`) |
|---|---|---|
| Preview | `public/main.js`, the `preview` functions of `order.place` and `refund.send` | `page.preview('order.place', args)` in `careful` |
| Provenance | `public/index.html`, `data-reins="untrusted"` on the reviews, and `public/main.js`, `untrusted: true` on `reviews.list` | the second `refund.send` in `steered` |
| Undo | `public/main.js`, `undo: true` and `ctx.undo(...)` in `order.place` | `onUndo` and `page.on('undo', ...)` in `careful` |
| Tripwires | `public/main.js`, `driver.decoy(...)`, `driver.canary()` and `driver.on('tripwire', ...)` | `page.chat.say(...)` and the decoy call in `obedient` |

`public/shop.js` is the shop without Reins, and holds the planted review. `serve.mjs` is a
static server on loopback, with a Content Security Policy that allows no inline script.
