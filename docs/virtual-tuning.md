# Magic Retune

(Called "virtual tuning" in earlier builds and notes; the code still uses that
name, e.g. `window.feedBack.virtualTuning` and the `virtualTuning*` helpers.)

Play a song in another tuning without retuning: the engine pitch-shifts the
instrument input in real time, so a bass or guitar in E standard sounds like
Eb, D, Drop D, B standard and so on. Everything downstream (amp sims, the tuner,
note detection, scoring) hears the shifted signal.

This document covers how it works, what was measured, and the known limits. The
user-facing help is the text in the 🎸 Audio screen (`src/renderer/screen.html`).

## Modes

Audio → **Magic Retune**:

- **Off** (default). The shifter is a bit-exact passthrough.
- **✨ Match each song.** The shift comes from the loaded arrangement's tuning
  (plus `centOffset`; −1200 is the octave-down bass convention). Uniform tunings
  (Eb, D, B standard, the octave-down bass charts) get one shift. Mixed tunings
  (Drop D and other drop/open tunings) switch per note at chart time: a note gets
  its string's shift, a chord its lowest string's. It assumes the instrument is in
  standard tuning. With a 5- or 6-string bass picked on Home, a 4-string part is
  played on the run of strings that fits it best: B standard sits on B E A D and
  needs no shift, E standard and Eb on E A D G as on a 4-string, C standard on
  B E A D at +1. Guitars always use the chart's own strings.
- **Fixed shift**, −12 … +12 semitones, for a bass that is already tuned down,
  jamming without a chart, or playing in one tuning with every chart re-fretted
  to it.

**Re-fret the chart** (Auto / Always / Off). The instrument becomes a plain
standard tuning shifted down (−2 = D standard), and a chart-transform provider
moves the chart's frets to fit. Drop D at −2 means the low string as written and
the other strings +2 frets, so the one-finger D5 becomes the normal power-chord
shape. Auto re-frets a Match-each-song part only when it has chords across the
dropped string (single-note and bass parts keep per-note shifting and their drop
fingering). For a fixed shift, Auto re-frets whenever the song's tuning differs
from the shift. A song tuned lower than a fixed shift can't be re-fretted (frets
would go below 0), and the status says so. A song a whole number of octaves
from the shift fits too: the octave is taken out and only what remains (at most
2 frets per string) is re-fretted, and the player sounds that many octaves above
or below the record. Meshuggah's bass (written +1 with `centOffset` −1200, so
−11) with a fixed +1: same frets, an octave up. Their guitar (−11 with the B
string −10: the low six strings of a 7- or 8-string, a normal guitar with extra
low strings) with +1: an octave up, the B string +1 fret. The status
names strings the way players do ("B string +1 fret", "A, D, G, B and high E
strings +2 frets"), counting from the lowest.

## Signal path

```
renderer (src/renderer/screen.js)
  vtRefresh(): tuning → per-string shifts → shift schedule + note hints
  rAF tick:    setDropTuneClock(songTime, playing, playbackRate)
        │  IPC  audio:setDropTuneSemitones / setDropTuneChart / setDropTuneClock
        ▼
main (src/main/audio-bridge.ts)  →  addon (ControlBindings.cpp)
        ▼
AudioEngine  →  every pooled SourceChain  →  DropTuner (src/audio/DropTuner.*)
```

In `SourceChain::processBlock` the shifter runs on the mono instrument source
right after channel selection and input gain, **before** every consumer: the ML
detector, the input-frame ring and note verifier, the noise gate and YIN tuner,
the signal chain (NAM/IR/VST) and monitoring. The setting, chart and clock are
applied to every pooled source, so additional inputs (split-screen) are shifted
too.

## The shifter (DropTuner)

JUCE-free, real-time safe (`process()` doesn't allocate or lock), unit-tested
standalone.

**Pitch-synchronous delay line.** A read head runs at rate r = 2^(semitones/12)
against the write head. Once it has drifted one splice span away, it crossfades
(4 ms) to a second head exactly one span closer. The span is a whole number of
periods of the note being played, so the splice lands on the same point of the
waveform and the pitch stays clean. Added delay averages about half a span above
the floor.

**Delay floor.** On a down-shift both heads move away from the input, so a fresh
head starts 2 samples behind it. On an up-shift the outgoing head moves *toward*
the input during a crossfade, so the floor there is a crossfade's worth (4 ms)
plus 2 samples, and no head ever reads ahead of the input.

**Pitch tracking.** YIN on a lowpassed copy decimated to about 11 kHz (a
windowed-sinc FIR, 8·factor+1 taps) with a right-sized FFT, every ~5 ms. The
decimation made the per-hop burst about 10× cheaper with unchanged quality.

**Chart priming.** With a song loaded, the renderer sends each note's expected
*input* pitch (the song's pitch minus the shift on that string) and the shift
change points, plus the song clock.
- 10 ms before each chart note, its period is loaded, so the splice is right from
  the pluck instead of after the tracker settles.
- The tracker then searches ±1.5 semitones around the expected note and falls
  back to a free search when the player plays something else.
- 5 ms before each chart note the head restarts right behind the input,
  crossfaded on the previous note's tail, so the attack plays at (almost) the floor
  delay instead of waiting for the onset detector (which fires at a low note's
  first big peak, ~13–18 ms in). On a down-shift that is the floor itself; on an
  up-shift it is a little further back (see "Why an up-shift has more delay"
  below).
- A detected pluck near a chart note (onset detector: fast/slow envelope ratio)
  restarts the head again only if it was early (no restart for that note yet) or
  late (the head has drifted more than 1 ms off its restart position; on an
  up-shift in either direction). At −6 and beyond the
  head drifts 0.29 ms per ms, so on low notes this second restart is common.
- Shift changes land at sample-exact chart times. The engine extrapolates the
  clock between renderer pushes at the practice speed (`rate`), so slowed
  practice stays in sync.

Changing the amount crossfades from the current head to a fresh one, so it can
change note by note without clicks.

### Why an up-shift has more delay than a down-shift

**In plain words.** Shifting the pitch means playing the sound faster (higher) or
slower (lower) than it comes in. Picture someone reading a story aloud while
someone else is still writing it:

- **Down = reading slower than it is written.** At the start of a note the
  reader can sit right behind the writer, at almost zero delay. Reading slowly,
  they fall behind bit by bit; once they are a bit behind, they skip ahead to
  catch up. So every note starts on time and only slowly drifts back.
- **Up = reading faster than it is written.** The reader catches up with the
  writer almost at once. They can't read words that aren't written yet, so they
  have to go back and reread a piece. To have something to reread, they must keep
  that piece behind them: that stock is the delay.

The piece that is skipped or reread has to be one whole vibration of the note,
or every jump would click. On a low bass note that is about 23 ms (low F vibrates
about 44 times a second). A down-shift starts each note at 0 and drifts toward
that; an up-shift keeps needing about that much in reserve.

**Technically.** The read head moves `1 − r` samples per sample relative to the
input. On a down-shift (r < 1) it moves away from the input: restarted at the
floor, it stays near it for `span / (1 − r)` samples (~0.4 s at −1 on a low note),
so short notes never leave the low end of the sawtooth. On an up-shift (r > 1)
it moves toward the input and, on reaching the floor, jumps back a span. Over a
long note both average about the floor plus half a span; the difference is where
each note *starts*.

**The up-shift restart (2026-12-29).** The restart used to put an up-shift's
head at the floor too. The very next sample it had reached the floor, so it
jumped back a whole span at once: every attack played a span late (~25 ms on a
low note), and the jump reread part of the previous note right after the
attack. The restart now puts the head just far enough back that it reaches the
floor only once the jump target is past the attack:

    head = floor + (r − 1) · (floor + span + restart lead),  at most floor + span

(`DropTuner::restartHead()`; the restart lead is the 5 ms before the chart note).
At +1 on a low note that is ~5.6 ms instead of ~27 ms. An up-shift's head is also
restarted when it sits *in front of* that position (closer to the floor), since
from there it would splice back into the previous note at the attack.

Synthetic bass line (E1–A1, 8ths and quarters at 133 bpm, chart-primed), from
`drop_tuner_render` with `DT_DELAY_LOG`:

| Shift | Attack (first 20 ms), before | after | Mean per note, after | Reread after the attack, before → after |
|---|---|---|---|---|
| −1 | 0.9 ms | 0.9 ms | 7.7 ms | 0 → 0 |
| −6 | 4.0 ms | 4.0 ms | 11.6 ms | 0 → 0 |
| +1 | 20.6 ms | 5.0 ms | 16.9 ms | 16.9 ms → 0 |
| +3 | 18.9 ms | 7.3 ms | 14.3 ms | 23.8 ms → 0 |
| +5 | 16.9 ms | 10.0 ms | 13.5 ms | 22.7 ms → 0 |
| +7 | 14.8 ms | 13.1 ms | 13.0 ms | 21.4 ms → 0 |

Pitch stays within a 1–3 cent median at every shift. The attack is what you feel
at the pluck; the ~1 s average readout still shows ~15–17 ms at +1, because
after the first splice an up-shift is in the high half of its sawtooth for most
of a note. That part is inherent to shifting up.

For a chart tuned *above* the instrument (F standard on an E-standard bass),
re-fretting every note one fret up avoids the shift and its delay entirely.

## Readouts

- **Delay:** `DropTuner::getDelayStats()`. The current block's mean lag, a ~1 s average
  while shifting and the player is heard (up to 1.5 s after a pluck, input above -60
  dBFS with a pitch found, so steady hum doesn't count; and the song playing when a
  chart is loaded; held through pauses and through silence, where the head saws through
  the 20 ms default span and would read high; none until a note is heard, and reset for
  each new chart), and the mean over the first 20 ms after each matched pluck
  ("attack"). Measured from the read heads, crossfades included.
- **CPU:** `CallbackLoad` (header-only) times the input callback and, in split
  mode, the output callback against the block duration: a smoothed average
  (~0.5 s) and the worst block since the last read.
- Both come through one call, `getEngineStats()` (addon → `audio:getEngineStats`
  → preload). They show in the Audio screen's status bar and in the player's
  Tuning panel and large stats panel, polled every 500 ms while the Audio screen
  or the player is open. The line under the song's "Tuning: …" in the player only
  appears for a warning (CPU peak ≥ 80 %, or the unshifted-input warning below), so
  it doesn't cover the chord names there.
- **Unshifted input warning:** red when NAM Tone runs its browser (WASM) amp on a
  live input stream, amber for any other raw input stream opened in the page
  (`getUserMedia` is wrapped to count them).

## Measurements

All on an M1 Pro unless noted. The offline prototype and evaluation scripts are
in a separate (local) prototype; the C++ numbers come from `tests/drop_tuner/`.

**Accuracy.** Steady notes within 0.3 cents (synthetic, −1/−4/−6); single guitar
notes E2–E6 within 0.7 cents at −1/−2/−6/+3. Real bass take at −6, chart-primed:
96 % of notes in tune, median error 2.2 cents (offline Rubber Band on the same
take: 77 %, 4.4 cents). Fixed shifts over the whole ±12 range: 91–96 % in tune,
1–4 cents median error.

**Delay.** Real bass take at −6: 12 ms at the pluck and 6 ms to the shifted pitch
with priming, against 17 ms and 22 ms without. Priming is robust to ±60 ms chart
jitter and 15–30 % wrong chart notes (91–96 % in tune; no note ever stuck on a
wrong pitch).

The shift's delay doesn't depend on the buffer size (`drop_tuner_bench`, second
table: 30 s of synthetic bass, 55 plucks, identical at 32–512 samples):

| Shift | Mean while shifting | Attack (first 20 ms after a detected pluck, chart-primed) |
|---|---|---|
| −1 | 7.4 ms (was 11.5) | 1.3 ms (was 5.2) |
| −6 | 8.3 ms (was 12.4) | 3.4 ms (was 7.6) |

The "attack" readout starts at the *detected* onset, so it misses the first
13–18 ms of a low note. Measured from the real string start instead (first 20 ms,
synthetic bass line, the input `late` ms behind the chart clock because of the
round-trip latency or the player):

| Shift, late | Before | Floor by direction | + restart before the note |
|---|---|---|---|
| −1, 0 ms | 9.3 ms | 5.3 ms | 0.8 ms |
| −1, 20 ms | 9.3 ms | 5.3 ms | 1.6 ms |
| −6, 0 ms | 11.2 ms | 7.2 ms | 3.3 ms |
| −6, 10 ms | 11.6 ms | 7.6 ms | 5.8 ms |
| −6, 20 ms | 11.7 ms | 7.7 ms | 7.8 ms |
| −6, 30 ms early | 15.6 ms | 11.6 ms | 11.6 ms |

At large shifts the gain fades once the input is ~20 ms behind the chart, since
the head drifts before the string sounds; the restart at the pluck then takes over.

The total from string to ear is the device latency (one input and one output
buffer, 1.3–21.3 ms for 32–512 samples at 48 kHz, plus the driver and
converters) **plus** this. In the app the live average on a guitar at −1 read
about 9–14 ms and the attack about 5 ms, matching the bench (before the lower
floor and the restart before the note).
For comparison, forum measurements of hardware pitch pedals: DigiTech Drop
12–17 ms, Boss XS 13–14 ms, DigiTech Whammy 4 17 ms.

**Output purity.** Recorded live from the engine at −1 (guitar, effects
bypassed): open A came out as Ab2 104.3 Hz with its overtones on the Ab series and
no energy at 110/220/330 Hz; A4 came out as Ab4 413.2 Hz with nothing at 440 Hz.
Only a faint trace (−29 dB) appears in the first moment of a pluck, before the
tracker locks.

**Guitar.** Single notes, bends, slides, hammer-ons/pull-offs, vibrato and pinch
harmonics: 94–100 % in tune at −1/−2/−6, equal to or better than offline Rubber
Band. Chords at −1/−2: on par with Rubber Band (real strings, calibrated purity
metric). Full chords at −6 break down (open C 35 %, strumming 53 %, against about
75–80 % for Rubber Band). In a ~2050-song library, 94 % of guitar chords at −5/−6
are power chords or octaves, which splice cleanly.

**CPU** (`drop_tuner_bench`, worst callback (p99.9), primed, % of the callback's
time budget):

| Buffer | M1 Pro | i5-8400T (2018, 6 cores, 35 W) | i5-8400T before the decimated analysis |
|---|---|---|---|
| 32 | 6.7 % | 12.5 % | 153 % |
| 64 | 4.1 % | 6.5 % | 98 % |
| 128 | 2.6 % | 4.3 % | 43 % |
| 256 | 1.5 % | 3.8 % | 24 % |

One run per machine (Release builds, 48 kHz, synthetic bass at −6); repeated runs
on the M1 Pro vary by a few tenths of a percent. So the shifter fits at any common
buffer size even on a low-end PC; the amp sim and the audio driver decide the
smallest usable buffer.

## Limits

- **One mixed input.** The shifter hears all strings mixed and applies one shift
  at a time. A chord across strings with different shifts (a guitar Drop D power
  chord) gets the lowest string's shift for all its notes. Re-fret avoids that by
  shifting everything uniformly. A real per-string fix needs per-string signals
  (a hexaphonic pickup).
- **Full chords from about 3 semitones** sound rougher (one note's period is
  spliced for all). Power chords and octaves stay clean. A planned chord mode
  would splice on the chord's common period from the chart (open C at −6 in the
  prototype: 35 → 85 %).
- **Large shifts** (from about 7 semitones) change the tone: muffled down, thin
  up. The status warns from 7. A formant-preserving step would be needed.
- **The strings' own sound isn't shifted.** An electric guitar's strings are
  audible unamplified at their real pitch, so with speakers or open headphones a
  −1 shift can sound like two notes. Hardware pedals have the same effect.
- **Natural harmonics at −6** track less well (53–74 % in tune).

## Settings

Saved with the device settings (`slopsmith-audio-settings.json`):
`dropTuneSemitones`, `dropTuneAuto`, `dropTuneRefretMode` (`auto` / `always` /
`off`; the older boolean `dropTuneRefret` is still written and read for
migration), `songFollowsOutput`.

## Tests

- `tests/drop_tuner/drop_tuner_test.cpp`: pitch, latency bound, sample rates,
  block-size independence, clamping, click-free switching, chart shift points,
  priming, pluck restart, wrong-chart fallback, input sanitising, ±12, delay
  stats, practice-speed clock, up-shift attack delay (+1/+3/+5).
- `tests/drop_tuner/callback_load_test.cpp`: the CPU meter.
- `tests/drop_tuner/drop_tuner_bench.cpp`: per-callback cost table (not a test).
- `tests/drop_tuner/drop_tuner_render.cpp`: offline render of a raw float32 take,
  for listening and scoring.
- `tests/virtual-tuning.test.js`, `tests/engine-stats.test.js`: the renderer's
  pure helpers (shifts, schedule, hints, chord profile, warnings, re-fret plans,
  readout text).

## Files

| File | Role |
|---|---|
| `src/audio/DropTuner.h/.cpp` | the shifter |
| `src/audio/CallbackLoad.h` | callback time-budget meter |
| `src/audio/SourceChain.*`, `src/audio/AudioEngine.*` | placement, fan-out to sources, `takeEngineStats()` |
| `src/audio/addon/ControlBindings.cpp`, `DeviceBindings.cpp` | N-API bindings |
| `src/main/audio-bridge.ts`, `src/main/preload.ts` | IPC and the renderer API |
| `src/renderer/screen.js` / `.html` | settings, per-song logic, re-fret provider, readouts |
