# Spec: "Ask first"

```text
GOAL:    The viewer believes an agent can do real work in their app while they keep the last word, and wants to try the demo.
OUTPUT:  HyperFrames, 1920 x 1080, 30 fps
TIME:    29.5 s x 30 = 885 frames. No music: no BPM.
LOOK:    Ground: flat #5b5bf6 (the accent of the Reins consent card), no texture, no gradient.
         Ink: #ffffff on the ground. Second surface: #16161d (terminal panel) with #f1f1f6 text;
         #16a34a for "ok", #d97706 for "held" and error codes (the overlay's own ok and warn colours).
         Display: Inter 900, 64 px, tracking -3%, one line, left edge at x = 106. End card name 150 px, claim 72 px.
         Terminal: JetBrains Mono 400, 29 px / 46 px.
         Medium: product UI. The page is one real recording (record.mjs, 2560 x 1440), shown through a pane
         whose shape changes: a window on the ground (22 px corners), the full frame under a 120 px band,
         or a card on the right. Shadow under the pane and the terminal: 0 22 px 44 px at 34%.
         No grain, no vignette.
OBJECTS: The kiosk page (real). The consent and approval cards (real). The indicator with Pause and Stop (real).
         The agent's pointer with its "Barista AI" label (real, in the recording).
         The person's pointer: a dark arrow with a white edge, drawn over the recording at the logged positions,
         57 px tall in the recording's pixels (3.5% of frame height in the wide view, 6-8% in close views).
         The agent's terminal: a dark panel with the lines the agent process printed during the take.
MOTION:  Camera: power3.inOut, 0.6-0.65 s (18-20 frames), one move per beat, holds while the UI acts.
         Lines: rise 105% from behind a mask, power3.out, 12 frames; leave upward, power2.in, 6 frames; still while read.
         Terminal: slides from the left, power3.out, 18 frames; lines appear whole, on the frame the agent got them.
         Pointer: power2.inOut along the logged path; click = 0.82 scale for 2 frames and one ring, 13 frames.
         End card: badge back.out(1.7) 13 frames on the click; name drawn out power3.out 15 frames.
SHOTS:   0-21     wide: window on ground, consent card up, line 1 "An AI agent asks to drive your app". Poster frame.
         21-92    push in on the consent card; pointer enters from lower right; Allow at frame 81. -> pull back
         93-180   wide: line 2 "You say yes. It drives."; agent says hello, adds a latte (frame 158)
         180-262  push to the order panel: 2 mocha land, total $14.30 (frame 199), "Sam" typed (frame 240)
         262-415  pane closes to a card on the right over the indicator; terminal slides in on the left;
                  line 3 "Pause. Its actions are held."; Pause at 304; two refusals print at 328 and 343; Resume at 394
         415-568  full frame on the approval card and the button the agent points at; line 4
                  "Placing the order waits for you"; card up at 461; Allow at 560
         568-636  push to the confirmation line "Order A-101 placed for Sam: $14.30. Thank you!"  (the payoff)
         636-735  card on the right again; terminal returns; line 5 "Stop. Its access is gone."; Stop at 679;
                  the indicator is gone; E_NOT_ATTACHED prints at 700
         735-885  the pane closes and the terminal leaves; the pointer travels to the middle and clicks: the badge
                  lands, "Reins" is drawn out, "You hold the reins", github.com/offensiveadhd/reins; hold 2.6 s
BANNED:  The defaults (dark void, glow, gradients, glass, everything centred, fade-and-slide-up, corner labels,
         three cards, title over a dimmed screenshot, docked logo), and for this film: any drawn or invented
         product UI; a caption laid over the recording; a camera move while a card is being read;
         the same push-in on every beat (two beats use the split layout instead).
QA:      f0     poster: line 1 whole, window whole, consent card visible
         f60    consent card fills most of the frame, text sharp, pointer not yet on Allow
         f81    pointer tip on Allow, ring starting
         f199   order panel: 1 Latte, 2 Mocha, $14.30
         f343   split: PAUSED and Resume in the indicator; two held lines in the terminal; nothing clipped
         f500   approval card whole, SENSITIVE readable, agent pointer on Place order in frame
         f620   confirmation line readable
         f700   indicator gone; E_NOT_ATTACHED line inside the panel
         f830   end card: badge, name, claim, address; nothing else
```
