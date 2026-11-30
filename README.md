# Roomtone

**Hear a room before you build it.** Draw a floor plan, watch sound waves move through it,
listen to what the room does to a voice or a guitar, and let an advisor work out where a few
acoustic panels would help most.

### [Open the live app](https://saitejabatta.github.io/roomtone/)

![Roomtone: a floor plan with sound waves spreading through it and an acoustic report beside it](docs/screenshot.png)

## Why I built this

I gave myself a challenge called Project Zero: invent something that shouldn't exist yet, and
finish it. It had to feel like software from a few years ahead. I ruled out another dashboard,
another chatbot and anything that looked like a landing page template.

Room sound seemed like the right problem. You can see a floor plan before you move in, and you
can see the furniture before you buy it. But you can't hear the room. Most people find out their
office echoes on the first video call, then guess where to stick the foam.

So Roomtone lets you hear it first. Draw the walls, tap to drop a sound, and watch it bounce,
bend round corners and pile up in the bass. Then press Listen.

I also wanted everything in it to be real. The waves on screen come from solving the wave
equation. The reverb you hear is that same simulation, and when the advisor suggests a panel it's
because it simulated the room with the panel there and measured the difference. Where the model
cuts a corner, the app says so (there's a list under [Limits](#limits)).

The last part of the challenge was to go back and attack my own first version. A lot
of fixes came out of that. My favourite: the advisor kept putting panels on the window.

Everything runs in the browser tab. There's no server, no account, no API key and no cost to run.

## Run it

```bash
npm install
npm run dev        # http://localhost:5183
```

```bash
npm test           # physics, analysis and advisor tests (about 30 s)
npm run build      # type-check and production bundle in dist/
npm run preview    # serve the production bundle
```

Needs Node 20.19 or newer. I've run it in Chromium; current Firefox and Safari should work but I haven't tested them.
`http://localhost:5183/?sandbox` starts clean and saves nothing (demos, kiosks, automated checks).

## What it does

| | |
|---|---|
| **See** | A live 2D wave simulation of the plan. Tap to drop a pulse; draw a wall and watch the wave diffract round it. *Standing waves* drives the room with a tone so resonances show as nodal patterns, and tells you whether the listener sits in a null. *Clarity map* shows speech clarity for every seat at once, with contours. |
| **Hear** | The simulated impulse response becomes a stereo convolution reverb (one response per ear). Play a synthesised guitar, clap or drum loop, record your own voice, or open an audio file. Flip between *Dry*, *Room* and a pinned *Before*. |
| **Measure** | Reverb time (RT60), early decay time, clarity (C50), bass evenness, resonant frequencies and flutter echo, read from the simulated response, with a plain-language interpretation for the room's purpose and a Sabine cross-check. |
| **Fix** | The advisor shortlists the wall sections that late sound energy hits hardest, simulates each candidate room, keeps the best, and repeats. Its trace shows every option it tried. |
| **Keep** | Rooms autosave to `localStorage`. *Copy link* puts the whole room in the URL fragment (under 1 kB for the sample rooms). Undo/redo, keyboard shortcuts, keyboard-movable source and listener. |

## How it works

```
src/core/      pure TypeScript, no DOM — runs in the worker and in tests
  fdtd.ts        wave solver
  materials.ts   absorption data and the admittance calibration
  plan.ts        the room grid, drawing primitives, presets, share-link codec
  measure.ts     one measurement: pulse → impulse responses + energy maps
  analysis.ts    deconvolution, Schroeder decay, C50, modes, flutter
  advisor.ts     candidate generation, scoring, greedy search
src/worker.ts  runs measure / advisor off the main thread
src/audio.ts   Web Audio graph, synthesised sources, impulse-response builder
src/ui/        canvas stage (render + editing) and the report
src/main.ts    state, persistence, wiring
```

**Solver.** Second-order leapfrog FDTD of the scalar wave equation on a 4 cm grid at the Courant
limit (λ = 1/√2, 12,126 steps per simulated second). Walls are finite-volume locally reacting
boundaries on cell faces; a uniform loss term stands in for floor and ceiling. Fields are
`Float64Array` and updated in place.

**Calibration.** A plan-view slice meets its walls 4/π times more often than a 3D room, and a
wall's diffuse absorption differs from its normal-incidence absorption. `betaFromAlpha` solves
for the wall admittance whose *2D diffuse* absorption equals (π/4)·α, so the simulated decay
lands close to what Sabine predicts for the real 3D room. The tests check this for uniformly lined
boxes; furnished rooms can differ by more (the studio preset reads about 46% above Sabine).

**Impulse response.** The source emits a Ricker pulse (zero mean *and* zero first moment, so no
static pressure is left in a sealed room). The recording is divided by the pulse spectrum,
multiplied by √(iω) to remove the wake a point source leaves in 2D but not in 3D, and
band-limited to 45 Hz – 1.4 kHz (six cells per wavelength).

**Listening.** Below 1.4 kHz you hear the solver's response. Above it the grid cannot follow, so
the direct sound is a plain impulse and the tail is noise shaped by the simulated decay
envelope. The response is scaled so the direct sound is a unit impulse: *Dry* is the same source
at the same distance with no room.

**Advisor.** A greedy counterfactual search, not a language model. Each round: find bare
concrete or plasterboard wall facing the room, cut it into 0.6 m sections, rank by incident late
(and early) energy from the current simulation, simulate the top eight at half resolution, keep
the best by a purpose-specific score, stop when a section adds under half a point. The chosen
layout is then re-measured at full resolution. Half resolution is about eight times cheaper; a test
checks its reverb time stays within 25% of full resolution on every preset.

**Worker.** One job at a time. A new edit cancels the running job by terminating the worker and
starting another, which is simpler and more reliable than cooperative cancellation in a tight
numeric loop.

## Evidence

`npm test` runs 23 tests:

- Room modes of a 4.0 × 3.0 m rectangle land within 1.5 Hz of the analytic frequencies.
- Wall reflection matches (1 − β)/(1 + β) at normal incidence; a sealed rigid room conserves energy.
- In free field the direct sound arrives within 0.3 ms of distance / c as one compact pulse.
- Uniform boxes lined with concrete, plasterboard, bookshelves or curtain decay within 20% of Sabine.
- RT60 and C50 are recovered from a synthetic exponential decay.
- Two bare walls 2.88 m apart are reported as flutter with 2.7–3.05 m spacing; furnished presets are not flagged.
- The advisor shortens the reverb of the studio and the loft, confirmed at full resolution
  (studio 0.79 → 0.50 s, loft 1.81 → 0.87 s with four sections, voice target).
- Share links round-trip, stay under 900 characters for the presets, and reject truncated or tampered input.

Checked by hand in a browser at 1440, 840 and 375 px: onboarding, all three views, every drawing
tool, undo/redo, keyboard movement of the listener, pin and compare, the advisor end to end, and
playback (output level and the timing of the direct sound were read back from the audio graph).

## Limits

- **It is a 2D slice.** Floor and ceiling are a uniform loss: no vertical echoes, no height modes.
  Direct sound falls off as 1/√r rather than 1/r, so clarity reads optimistic far from the source.
- **One absorption figure per material** (its ≈500 Hz value). Real materials absorb bass and
  treble differently; bass traps and thin foam look alike here.
- **Above 1.4 kHz the audio is extended, not simulated.**
- **Walls are perfectly soundproof.** Nothing transmits through them.
- A panel section is treated floor to ceiling. The fit score is a ranking heuristic, not a standard.
- Microphone recording and opening an audio file have not been tested end to end; the built-in sounds were.
- A measurement takes 0.5–3 s depending on room size and how reverberant it is.
- Drawing needs a pointer; the source, listener and every control are keyboard-operable.

Use it to compare options. For a number you will sign a contract on, hire an acoustician.

## Deploy

`npm run build` produces a static `dist/` that works under any path. Every push to
`main` runs the tests and, if they pass, publishes to GitHub Pages
([workflow](.github/workflows/deploy.yml)).

## Author

Built by [Sai Teja Batta](https://github.com/saitejabatta).
