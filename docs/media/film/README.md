# The README film

The source of `docs/media/reins-demo.mp4` and `reins-demo.gif`: a 29.5-second film of
one real session of the Brew Kiosk demo. It is a [HyperFrames](https://www.npmjs.com/package/hyperframes)
project: HTML scenes rendered to video.

## What is real

Everything that looks like the product is the product. `record.mjs` opens the kiosk in
headless Chrome, attaches a Reins agent through the hub with the agent SDK, and sends
the person's clicks (Allow, Pause, Resume, Stop) as real mouse input through the
DevTools protocol. The page is captured at 2560 x 1440.

Three things are added on top of the recording:

- the person's pointer, drawn at the positions and click times the recorder logged
  (headless Chrome has no pointer to capture);
- the lines in the band above the page;
- the agent's terminal, which shows what the agent process printed during the take,
  word for word, with long lines wrapped after `->`.

The recording runs the page five times slower than real time and is written five times
faster, because this capture manages about 13 frames a second at that size. Timers,
clocks and animations in the page are slowed together, so what you see is what happened.
In the film, the stretch where the agent builds the order plays a quarter faster.

## Files

| File | What it is |
| --- | --- |
| `record.mjs` | Records the take to `assets/take.mp4` and its log to `assets/take.json` |
| `index.html` | The film: mounts the four scenes below |
| `compositions/stage.html` | The recording, its camera, and the person's pointer |
| `compositions/lines.html` | The five lines |
| `compositions/agent.html` | The agent's terminal |
| `compositions/end.html` | The end card |
| `render.mjs` | Renders in small pieces, for a machine short on disk |
| `SPEC.md`, `STORYLINES.md` | The brief the film was built from, and the two storylines not built |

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

A new take has its own timings and its own surface id. After recording, read
`assets/take.json` and update, to match it:

- the five `<video>` runs and the pointer path in `compositions/stage.html`;
- the times and the `surface sNN` text in `compositions/agent.html`.

The GIF in the README is cut from the video:

```bash
ffmpeg -i renders/reins-demo.mp4 -vf "fps=15,scale=960:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle" ../reins-demo.gif
```

## Notes on this cut

- Silent on purpose: the README shows it as a GIF, and the video player starts muted.
- Checked with `hyperframes check` (no errors; five warnings kept: one about five lines on
  one track, four about media start times inside a scene, which are local on purpose) and
  by looking at stills across the film, including frames in the middle of each camera
  move.
- Weakest shot: the wide view while the agent adds the first drink. The page is shown
  whole there, so its text is small; a tighter framing that follows the agent's pointer
  would read better.
