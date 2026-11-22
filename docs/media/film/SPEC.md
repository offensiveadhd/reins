# Spec: "Later"

The second cut of the README film, for protocol 0.2: the attach card offers, the action card has
"Later", the request waits, and the person answers it from the panel. The first cut ("Ask first",
29.5 s) is described in STORYLINES.md. The frame numbers are those of the take of 22 Nov 2026
(1280 x 800, 46.4 s); a new take moves them (README, "Make it again").

```text
GOAL:    The viewer believes an agent can do real work in their app while they decide, at their own pace, what it may do,
         and wants to try the demo.
OUTPUT:  HyperFrames, 1920 x 1080, 30 fps
TIME:    44.7 s x 30 = 1341 frames. No music: no BPM.
LOOK:    Ground: flat #5b5bf6 (the accent of the Reins consent card), no texture, no gradient.
         Ink: #ffffff on the ground. Second surface: #16161d (terminal panel) with #f1f1f6 text;
         #16a34a for "ok", #d97706 for "held", "wait" and error codes (the overlay's own ok and warn colours).
         Display: Inter 900, 64 px, tracking -3%, one line, left edge at x = 106. End card name 150 px, claim 72 px.
         Terminal: JetBrains Mono 400, 29 px / 46 px.
         Medium: product UI. The page is one real recording (record.mjs, 2560 x 1600), shown through a pane
         whose shape changes: a window on the ground (22 px corners), the full frame under a 120 px band,
         or a card on the right. Shadow under the pane and the terminal: 0 22 px 44 px at 34%.
         No grain, no vignette.
OBJECTS: The kiosk page (real). The attach card with "Without asking each time" and one unticked offer, order.submit
         (real). The action card with Deny, Later, Always allow, Allow and "Goes to the waiting list in N s" (real).
         The indicator with "1 waiting", Pause and Stop (real). The panel's Permissions tab: "Waiting for your answer"
         with Review and Discard, then "How much it asks you" with Strict, Ask, Auto, Bypass (real). The reviewed
         card, "Stays in the waiting list" (real). The notice "Approved. ... runs when it asks again" (real).
         The agent's pointer with its "Barista AI" label (real, in the recording).
         The person's pointer: a dark arrow with a white edge, drawn over the recording at the logged positions,
         57 px tall in the recording's pixels (3.2% of frame height in the wide view, 6-8% in close views).
         The agent's terminal: a dark panel with the lines the agent process printed during the take, each panel
         a run of consecutive lines.
MOTION:  Camera: power3.inOut, 0.6-0.65 s (18-20 frames), one move per beat, holds while the UI acts.
         Lines: rise 105% from behind a mask, power3.out, 12 frames; leave upward, power2.in, 6 frames; still while read.
         Terminal: slides from the left, power3.out, 15 frames; a line the agent got while the terminal is in view
         appears whole on that frame; one it got before is there when the terminal slides in.
         Pointer: power2.inOut along the logged path; click = 0.82 scale for 2 frames and one ring, 13 frames.
         End card: badge back.out(1.7) 13 frames on the click; name drawn out power3.out 15 frames.
         Speed: the take plays at 1x, except the agent building the order (take 5.2-17.0 s), at 1.5x.
SHOTS:   0-21      wide: window on ground, attach card up with the offer under "Without asking each time", line 1
                   "An AI agent asks to drive your app". Poster frame.
         21-96     push in on the card so the offer and the buttons are read; the box stays unticked; pointer enters
                   from lower right; Allow at 87. -> pull back
         96-177    wide: line 2 "You say yes. It drives."; the agent says hello, adds a latte (164)
         177-351   the pane opens to the frame's edges on the menu and the order column: 2 mocha land (193), "Sam"
                   typed (283), the chart lands in Insights (309)
         351-492   full frame on the action card and the button the agent points at; line 3 "Placing the order asks.
                   Not now: Later."; card up at 373 with Deny, Later, Always allow, Allow; Later at 485
         492-585   pane closes to a card on the right over the indicator, which reads "1 waiting"; the terminal slides
                   in on the left with the agent's E_WAITING line (the ticket, 600 s)
         585-724   the person opens the indicator at 580; the camera settles on the panel: "Waiting for your answer"
                   (Barista AI, order.submit, sensitive, Review, Discard) and "How much it asks you" (Strict, Ask,
                   Auto, Bypass; Ask is set); line 4 "Your panel: how much it asks, what waits"; Review at 720;
                   the terminal leaves
         724-870   full frame on the reviewed card: "Stays in the waiting list. This closes in N s"; line 5 "Review it,
                   allow it: it runs once"; Allow, armed, pressed at 863
         870-969   card on the right again: the panel shows "Approved. “Barista AI” (a2) is told. order.submit runs
                   when it asks again, before HH:MM"; the terminal returns with "answer allow for ticket ..." and
                   "ok act order.submit -> {"id":"A-101","total":14.3}"; Close at 953
         969-1077  push to the confirmation line "Order A-101 placed for Sam: $14.30. Thank you!" (the payoff)
         1077-1188 card on the right; terminal returns; line 6 "Stop. Its access is gone."; Stop at 1126;
                   the indicator is gone; E_NOT_ATTACHED prints at 1149
         1188-1341 the pane closes and the terminal leaves; the pointer travels to the middle and clicks: the badge
                   lands, "Reins" is drawn out, "You hold the reins", github.com/offensiveadhd/reins; hold 2.6 s
BANNED:  The defaults (dark void, glow, gradients, glass, everything centred, fade-and-slide-up, corner labels,
         three cards, title over a dimmed screenshot, docked logo), and for this film: any drawn or invented
         product UI; a caption laid over the recording; a camera move while a card or the panel is being read;
         the same push-in on every beat (three beats use the split layout instead); a line that claims what the
         take does not show (no "Pause" line: this cut has no Pause); a cut inside the take.
QA:      f0     poster: line 1 whole, window whole, attach card visible with the offer's box
         f66    attach card fills most of the frame, "Without asking each time" and order.submit readable, box unticked,
                pointer not yet on Allow
         f87    pointer tip on Allow, ring starting
         f198   order column: 1 Latte, 2 Mocha, $14.30
         f324   "Sam", the chart in Insights, nothing overlapping
         f390   action card whole: order.submit, sensitive, Deny / Later / Always allow / Allow, the countdown line
         f522   split: "1 waiting" on the indicator; the E_WAITING line in the terminal; nothing clipped
         f645   panel: "Waiting for your answer" with Review, the four levels
         f780   reviewed card whole, "Stays in the waiting list" readable
         f912   split: "Approved." notice in the panel; the answer and the repeat in the terminal
         f1002  confirmation line readable
         f1158  indicator gone; E_NOT_ATTACHED line inside the panel
         f1275  end card: badge, name, claim, address; nothing else
```
