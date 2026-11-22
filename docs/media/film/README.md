# The README film

The source of `docs/media/reins-demo.mp4` and `reins-demo.gif`: a 44.7-second film of one real
session of the Brew Kiosk demo. It is a [HyperFrames](https://www.npmjs.com/package/hyperframes) project: HTML scenes rendered to
video. This is the second cut, for protocol 0.2; the brief is `SPEC.md`, and `STORYLINES.md`
keeps the first cut and the two storylines not built.

## What is real

Everything that looks like the product is the product. `record.mjs` opens the kiosk in
headless Chrome, attaches a Reins agent through the hub with the agent SDK, and sends
the person's clicks (Allow on the attach card, Later on the action card, the indicator, Review
and Allow in the panel, Close, Stop) as real mouse input through the DevTools protocol, with a
person's care: a button that lets the agent do more ignores clicks for 500 ms after it appears,
so the script waits for it to arm, and scrolls a card to its end when the card is taller than
the window. The agent's call `act('order.submit')` is one call: the SDK gets `E_WAITING` when
the person presses Later, waits for their answer, and asks again with the ticket when they
allow it. The page is a 1280 x 800 window, captured at 2560 x 1600.

Three things are added on top of the recording:

- the person's pointer, drawn at the positions and click times the recorder logged
  (headless Chrome has no pointer to capture);
- the lines in the band above the page;
- the agent's terminal, which shows what the agent process printed during the take,
  word for word, with long lines wrapped after `->`.

The recording runs the page five times slower than real time and is written five times
faster, because this capture manages only a few frames a second at that size. Timers,
clocks and animations in the page are slowed together, so what you see is what happened.
In the film, the stretch where the agent builds the order plays half again as fast (1.5x);
everything from the card for placing the order to Stop plays as it happened. There is no cut
inside the take.

## Files

| File | What it is |
| --- | --- |
| `record.mjs` | Records the take to `assets/take.mp4` and its log to `assets/take.json`; `--probe` saves stills of each moment to `qa/` instead |
| `index.html` | The film: mounts the four scenes below |
| `compositions/stage.html` | The recording, its camera, and the person's pointer |
| `compositions/lines.html` | The six lines |
| `compositions/agent.html` | The agent's terminal |
| `compositions/end.html` | The end card |
| `render.mjs` | Renders in small pieces, for a machine short on disk |
| `SPEC.md`, `STORYLINES.md` | The brief this cut was built from; the first cut and the two storylines not built |

The take itself is not in the repository (`assets/` is ignored). Record a new one to
render again.

## Make it again

```bash
npm run build
npm run demo          # terminal 1: the kiosk
npm run demo:hub      # terminal 2: the hub
node docs/media/film/record.mjs
cd docs/media/film
npx hyperframes check
npx hyperframes render -o renders/reins-demo.mp4     # or: node render.mjs
```

When port 7346 or 5173 is taken: `npm run demo:hub -- --port 7446 --no-announce`,
`npm run demo -- --hub-port 7446`, and `node docs/media/film/record.mjs --hub ws://127.0.0.1:7446`,
run from the repository root so that the agent finds its key in `.reins/token`.

On a machine whose system disk is nearly full, keep the render's scratch files on another disk
rather than use `render.mjs`, which is slow on this cut (about 6 minutes per second and a half of
film, because every batch starts Chrome again and seeks the recording frame by frame). This cut
was rendered so, with TEMP and TMP pointing at that disk too:

```bash
npx hyperframes render -o /path/on/a/big/disk/renders/master.mp4 --frames-cache-dir /path/on/a/big/disk/cache --video-frame-format png
```

`OUT=/path/on/a/big/disk/renders node render.mjs` is the fallback when even that disk is short.

A new take has its own timings, its own surface id and its own ticket. After recording, read
`assets/take.json` and update, to match it:

- the three `<video>` runs, the camera states and the pointer path in `compositions/stage.html`
  (the events give the clicks and the boxes of the card, the indicator and the panel);
- the times, the `surface sNN` text and the ticket in `compositions/agent.html` (the lines give
  the agent's output and when it came);
- the line times in `compositions/lines.html`, the end card's start in `index.html` and the
  root's `data-duration` (which `render.mjs` reads);
- the pointer's start in `compositions/end.html` (where Stop was pressed, in the side framing).

The video in the README is the render encoded in two passes to stay under 5 MB, and the GIF is
cut from the render at the 800 px the README shows it at, with 96 colours (at 960 px or 128
colours this 44.7-second cut is over 5.8 MB):

```bash
ffmpeg -i renders/master.mp4 -an -c:v libx264 -preset slow -b:v 820k -pass 1 -pix_fmt yuv420p -g 30 -f mp4 NUL
ffmpeg -i renders/master.mp4 -an -c:v libx264 -preset slow -b:v 820k -maxrate 2500k -bufsize 4000k -pass 2 -pix_fmt yuv420p -g 30 -movflags +faststart ../reins-demo.mp4
ffmpeg -i renders/master.mp4 -vf "fps=15,scale=800:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96:stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle" ../reins-demo.gif
```

The site's poster, `site/src/assets/film-poster.jpg`, is the film's first frame at 1280 x 720
(`ffmpeg -i renders/master.mp4 -frames:v 1 -vf scale=1280:720:flags=lanczos -q:v 5 film-poster.jpg`).

## The stills

The five stills in `docs/demo/` (800 x 500) and the reel `docs/media/demo-reel.svg`, which embeds
them, come from a probe run in the same 1280 x 800 window:

```bash
node docs/media/film/record.mjs --probe --deny
```

It saves `qa/probe-*.png` (2560 x 1600): the attach card with its offer, the agent driving, the
notice after a refusal (`--deny`), the action card with Later, the indicator with "1 waiting",
the panel, the reviewed card, the approval, the order placed, and after Stop. Each still is one
of them scaled to 800 x 500 (`ffmpeg -i probe-x.png -vf scale=800:500 -q:v 4 out.jpg`):

| Still | From |
| --- | --- |
| `1-attach-consent-offer.jpg` | `probe-consent.png` |
| `2-panel-waiting-and-levels.jpg` | `probe-panel.png` |
| `3-after-deny-notice.jpg` | `probe-denied.png` |
| `4-action-consent-later.jpg` | `probe-approval.png` |
| `5-indicator-waiting.jpg` | `probe-waiting.png` |

The reel is rebuilt by replacing the five `data:image/jpeg` payloads, the five captions and the
`<title>` and `<desc>` in the SVG.

## Notes on this cut

- Silent on purpose: the README shows it as a GIF, and the video player starts muted.
- The take is 1280 x 800, not 1280 x 720 as in the first cut: at 720 the kiosk's chart in Insights
  squeezes the order column, and the confirmation line slides under the chart. At 800 nothing on
  the page overlaps. The film's frame is still 1920 x 1080; the wide view shows the page at 0.6.
- The machine stalled twice during the take (typing the name took 2.7 s instead of 0.3 s); that
  is in the footage, at 1.5x.
- Checked with `hyperframes check` (no errors; three warnings kept: six lines on one track, and two
  media start times inside the stage scene, which are local on purpose; info notes about the
  terminal panels parked off the canvas before they slide in) and by looking at stills at every
  shot, including frames in the middle of camera moves.
- Weakest shot: the panel (frames 585-724). It is shown at 0.78 so that all four levels fit,
  which makes its text small; the waiting request at its top reads best.
