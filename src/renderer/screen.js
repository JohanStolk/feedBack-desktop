// Slopsmith Audio Engine Plugin — Frontend
// Communicates with the JUCE audio engine via window.feedBackDesktop.audio
// Desktop audio engine plugin

window.__feedBackDesktopAudioHooks = window.__feedBackDesktopAudioHooks || {};

(function() {
    'use strict';

    const api = window.feedBackDesktop?.audio;
    if (!api) {
        console.error('[audio-engine] Desktop audio API not available — running in browser mode');
        const panel = document.getElementById('audio-engine-panel');
        if (panel) panel.innerHTML = '<div class="p-8 text-center text-slate-400">Audio engine is only available in the Slopsmith Desktop app.</div>';
        return;
    }

    // Hook registry survives renderer re-evaluation; interval IDs live here so
    // the next stopToneMonitor call (from a re-bound playSong wrapper) can
    // cancel a timer started by the previous evaluation. Don't preemptively
    // clear here — letting the prior interval keep running preserves mid-song
    // tone polling, since its closure refs (toneSwitcher, autoSwitchEnabled)
    // are still valid until the next playSong rotates to the new closure.
    const hookState = window.__feedBackDesktopAudioHooks;

    // ── State ─────────────────────────────────────────────────────────────────
    let audioRunning = false;
    let meterAnimFrame = null;
    let knownPlugins = [];
    let currentDeviceTypes = [];
    let pendingDeviceSave = Promise.resolve();
    let latestDeviceOptionsRequest = 0;
    let lastAppliedDeviceSettings = null;

    // ── Elements ──────────────────────────────────────────────────────────────
    const $ = (id) => document.getElementById(id);

    const statusDot = $('ae-status-dot');
    const statusText = $('ae-status-text');
    const latencyEl = $('ae-latency');
    const toggleBtn = $('ae-toggle');
    const deviceTypeSelect = $('ae-device-type');
    const outputDeviceTypeSelect = $('ae-output-device-type');
    const inputDeviceSelect = $('ae-input-device');
    const outputDeviceSelect = $('ae-output-device');
    const srMismatchWarning = $('ae-sr-mismatch-warning');
    const sampleRateSelect = $('ae-sample-rate');
    const bufferSizeSelect = $('ae-buffer-size');
    const inputChannelSelect = $('ae-input-channel');
    const applyDeviceBtn = $('ae-apply-device');
    const meterInput = $('ae-meter-input');
    const meterOutput = $('ae-meter-output');
    let streamMeterEl = null; // assigned in setupStreaming(); read by the meter poll
    const inputGainSlider = $('ae-input-gain');
    const outputGainSlider = $('ae-output-gain');
    const inputGainLabel = $('ae-input-gain-label');
    const outputGainLabel = $('ae-output-gain-label');
    const monitorMuteCheckbox = $('ae-monitor-mute');
    const monitorKillCheckbox = $('ae-monitor-kill');
    const dropTuneSelect = $('ae-drop-tune');
    const ampSimsCheckbox = $('ae-amp-sims');
    const chainContainer = $('ae-chain');
    const addVstBtn = $('ae-add-vst');
    const addNamBtn = $('ae-add-nam');
    const addIrBtn = $('ae-add-ir');
    const clearChainBtn = $('ae-clear-chain');
    const vstBrowser = $('ae-vst-browser');
    const scanVstsBtn = $('ae-scan-vsts');
    const vstSearch = $('ae-vst-search');
    const vstList = $('ae-vst-list');
    const pitchNote = $('ae-pitch-note');
    const pitchFreq = $('ae-pitch-freq');
    const pitchCentsBar = $('ae-pitch-cents');
    const savePresetBtn = $('ae-save-preset');
    const noiseGateEnable = $('ae-noise-gate-enable');
    const noiseGateThresholdWrap = $('ae-noise-gate-threshold-wrap');
    const noiseGateThresholdSlider = $('ae-noise-gate-threshold');
    const noiseGateThresholdLabel = $('ae-noise-gate-threshold-label');
    const noiseGateReleaseSlider = $('ae-noise-gate-release');
    const noiseGateReleaseLabel = $('ae-noise-gate-release-label');
    const noiseGateDepthSlider = $('ae-noise-gate-depth');
    const noiseGateDepthLabel = $('ae-noise-gate-depth-label');
    const tonePolishEnable = $('ae-tone-polish-enable');

    /** Sliders show dB; `api.setGain` and saved presets use linear amplitude gain (legacy presets unchanged). */
    const GAIN_SLIDER_DB_MIN = -60;
    const GAIN_SLIDER_DB_MAX = 12;

    function linearGainToDb(lin) {
        const x = Number(lin);
        if (!Number.isFinite(x) || x <= 0) return GAIN_SLIDER_DB_MIN;
        const db = 20 * Math.log10(x);
        return Math.min(GAIN_SLIDER_DB_MAX, Math.max(GAIN_SLIDER_DB_MIN, db));
    }

    function dbToLinearGain(db) {
        const x = Number(db);
        if (!Number.isFinite(x)) return 1;
        const clamped = Math.min(GAIN_SLIDER_DB_MAX, Math.max(GAIN_SLIDER_DB_MIN, x));
        // Always convert via the formula — returning 0 at GAIN_SLIDER_DB_MIN (-60 dB) would
        // produce a true mute instead of the ~0.001 linear gain that -60 dB represents.
        return Math.pow(10, clamped / 20);
    }

    function formatGainDbLabel(db) {
        const x = Number(db);
        if (!Number.isFinite(x)) return '0.0 dB';
        return `${x.toFixed(1)} dB`;
    }

    window._aeLinearGainToDb = linearGainToDb;
    window._aeDbToLinearGain = dbToLinearGain;
    window._aeFormatGainDbLabel = formatGainDbLabel;

    // ── Persistence ─────────────────────────────────────────────────────────
    function captureDeviceSettings() {
        const inputType = deviceTypeSelect.value;
        const outputType = outputDeviceTypeSelect?.value || inputType;
        return {
            type: inputType,
            inputType,
            outputType,
            input: inputDeviceSelect.value,
            output: outputDeviceSelect.value,
            sampleRate: sampleRateSelect.value,
            bufferSize: bufferSizeSelect.value,
            inputChannel: inputChannelSelect.value,
            monitorMute: monitorMuteCheckbox.checked,
            monitorKill: monitorKillCheckbox.checked,
            dropTuneSemitones: dropTuneSelect && dropTuneSelect.value !== 'auto' ? Number(dropTuneSelect.value) || 0 : 0,
            dropTuneAuto: dropTuneSelect ? dropTuneSelect.value === 'auto' : false,
            dropTuneRefretMode: vtRefretSetting(),
            dropTuneRefret: vtRefretEnabled(),          // older builds read this
            songFollowsOutput: songOutputCheckbox ? songOutputCheckbox.checked : true,
        };
    }

    // ── Magic Retune: match each song + chart priming ───────────────────────
    // The native DropTuner (src/audio/DropTuner.h) shifts the instrument input.
    // During a song it also gets the song's chart and clock:
    //  - "Match each song" (selector value "auto"): the shift comes from the
    //    arrangement's tuning. Uniform tunings (Eb, D, B standard…) get one
    //    shift; mixed ones (Drop D…) switch per note at chart time, since the
    //    engine only hears one mono input and can't tell strings apart.
    //  - Chart priming (both modes): each note's expected input pitch, so the
    //    shifter splices at the right period from the pluck on.
    // Assumes the instrument is in standard tuning: the working-tuning state
    // can't be used, because the tuner hears the already shifted signal and
    // would report the song's tuning back.
    //
    // VT-PURE-BEGIN — pure helpers, loaded by tests/virtual-tuning.test.js.
    // Per-string shift (semitones, low string first) for an instrument in
    // standard tuning: the arrangement's offset plus centOffset (−1200 = the
    // octave-down bass convention). null when there's no usable tuning.
    function magicTuningShifts(song) {
        if (!song || !Array.isArray(song.tuning)) return null;
        const declared = Number(song.stringCount);
        const sc = Number.isInteger(declared) && declared > 0 ? declared : song.tuning.length;
        if (!sc) return null;
        const cents = Number(song.centOffset);
        const base = Number.isFinite(cents) ? cents / 100 : 0;
        const shifts = [];
        for (let s = 0; s < sc; s++) {
            const off = Number(song.tuning[s]);
            const v = Math.round(((Number.isFinite(off) ? off : 0) + base) * 100) / 100;
            shifts.push(Math.max(-12, Math.min(12, v)) || 0);   // `|| 0` folds -0
        }
        return shifts;
    }

    // Change points [{t, semis}] for a chart, sorted by time; the first is at
    // -Infinity. A note asks for its string's shift; a chord for its lowest
    // string's (the root). A change lands `lead` s before the note that needs
    // it, but not before halfway from the previous note, which keeps its shift
    // for most of its length.
    function magicTuningSchedule(notes, chords, shifts, lead) {
        const shiftOf = (s) => (Number.isInteger(s) && s >= 0 && s < shifts.length) ? shifts[s] : null;
        const events = [];
        for (const n of notes || []) {
            const v = n ? shiftOf(n.s) : null;
            if (v !== null && Number.isFinite(n.t)) events.push({ t: n.t, semis: v });
        }
        for (const c of chords || []) {
            if (!c || !Number.isFinite(c.t) || !Array.isArray(c.notes)) continue;
            let low = null;
            for (const cn of c.notes) {
                if (cn && Number.isInteger(cn.s) && (low === null || cn.s < low)) low = cn.s;
            }
            const v = shiftOf(low);
            if (v !== null) events.push({ t: c.t, semis: v });
        }
        events.sort((a, b) => a.t - b.t);
        const out = [];
        let prevT = -Infinity;
        for (const e of events) {
            if (!out.length) out.push({ t: -Infinity, semis: e.semis });
            else if (e.semis !== out[out.length - 1].semis) {
                out.push({ t: Math.max(e.t - lead, (prevT + e.t) / 2), semis: e.semis });
            }
            prevT = e.t;
        }
        return out;
    }

    // Standard-tuning open strings (MIDI, low string first) of the instrument
    // the player holds: bass 4/5/6 (E A D G, + low B, + high C), guitar 6/7/8.
    function virtualTuningOpenMidi(stringCount, isBass) {
        const sc = Number(stringCount) || (isBass ? 4 : 6);
        if (isBass) {
            if (sc >= 6) return [23, 28, 33, 38, 43, 48];
            if (sc === 5) return [23, 28, 33, 38, 43];
            return [28, 33, 38, 43].slice(0, Math.max(1, sc));
        }
        if (sc >= 8) return [30, 35, 40, 45, 50, 55, 59, 64];
        if (sc === 7) return [35, 40, 45, 50, 55, 59, 64];
        return [40, 45, 50, 55, 59, 64].slice(0, Math.max(1, sc));
    }

    // Chart priming: each note's expected INPUT pitch (Hz), i.e. the song's
    // pitch minus the shift on that string, which is what the instrument
    // itself sounds. Chords use their lowest note. Harmonics and muted notes
    // are skipped (their pitch isn't the fretted one); so is anything outside
    // the shifter's 35–400 Hz tracking range. Returns parallel sorted arrays.
    function virtualTuningHints(notes, chords, song, perString) {
        const sc = perString.length;
        const open = virtualTuningOpenMidi(sc, !!song.isBass);
        const tuning = Array.isArray(song.tuning) ? song.tuning : [];
        const cents = Number(song.centOffset);
        const base = Number.isFinite(cents) ? cents / 100 : 0;
        const capo = Number.isFinite(Number(song.capo)) ? Number(song.capo) : 0;
        const pitched = (n) => n && !n.hm && !n.hp && !n.mt && !n.fhm
            && Number.isInteger(n.s) && n.s >= 0 && n.s < sc && open[n.s] !== undefined
            && Number.isFinite(n.f) && n.f >= 0;
        const hzOf = (n) => {
            const off = Number(tuning[n.s]);
            const midi = open[n.s] + (Number.isFinite(off) ? off : 0) + base
                + n.f + (n.f === 0 ? capo : 0) - perString[n.s];
            const hz = 440 * Math.pow(2, (midi - 69) / 12);
            return hz >= 35 && hz <= 400 ? hz : null;
        };
        const events = [];
        for (const n of notes || []) {
            if (!pitched(n) || !Number.isFinite(n.t)) continue;
            const hz = hzOf(n);
            if (hz !== null) events.push([n.t, hz]);
        }
        for (const c of chords || []) {
            if (!c || !Number.isFinite(c.t) || !Array.isArray(c.notes)) continue;
            let low = null;
            for (const cn of c.notes) if (pitched(cn) && (low === null || cn.s < low.s)) low = cn;
            const hz = low ? hzOf(low) : null;
            if (hz !== null) events.push([c.t, hz]);
        }
        events.sort((a, b) => a[0] - b[0]);
        return {
            t: events.map((e) => e[0]),
            hz: events.map((e) => Math.round(e[1] * 1000) / 1000),
        };
    }

    // Chord make-up of a chart, for the limitation warnings. `full`: chords
    // with a 3rd or dissonant intervals (2nds, 7ths, tritones), which splice
    // less cleanly at big shifts; power chords (4ths/5ths) and octaves stay
    // clean. `split`: chords across strings with different shifts (a Drop D
    // power chord on the low strings), which get their lowest string's shift
    // for every note, so their upper notes come out wrong.
    function virtualTuningChordProfile(chords, song, perString) {
        const sc = perString.length;
        const open = virtualTuningOpenMidi(sc, !!song.isBass);
        const tuning = Array.isArray(song.tuning) ? song.tuning : [];
        const capo = Number.isFinite(Number(song.capo)) ? Number(song.capo) : 0;
        let total = 0, full = 0, split = 0;
        for (const c of chords || []) {
            if (!c || !Array.isArray(c.notes)) continue;
            const pitches = [], shifts = new Set();
            for (const n of c.notes) {
                if (!n || n.mt || n.fhm || !Number.isInteger(n.s) || n.s < 0 || n.s >= sc
                    || open[n.s] === undefined || !Number.isFinite(n.f) || n.f < 0) continue;
                const off = Number(tuning[n.s]);
                pitches.push(open[n.s] + (Number.isFinite(off) ? off : 0) + n.f + (n.f === 0 ? capo : 0));
                shifts.add(perString[n.s]);
            }
            if (pitches.length < 2) continue;
            total++;
            const lo = Math.min(...pitches);
            if (pitches.some((p) => ![0, 5, 7].includes((((Math.round(p - lo)) % 12) + 12) % 12))) full++;
            if (shifts.size > 1) split++;
        }
        return { total, full, split };
    }

    // A note for the status line when this song hits a known limitation, or ''.
    // Thresholds from the measurements: full chords degrade noticeably from
    // about 3 semitones (guitar take: C major at -6 35 % vs 75 % offline).
    // From VT_BIG_SHIFT semitones the shift itself is the problem, chords or not
    // (tested on guitar: Meshuggah's low F at −11 sounds bad), so that warning
    // comes first and doesn't need a chord count.
    const VT_BIG_SHIFT = 7;
    function virtualTuningWarning(profile, perString, isBass) {
        const big = Array.isArray(perString) && perString.length
            ? Math.max(...perString.map((v) => Math.abs(Number(v) || 0))) : 0;
        const parts = [];
        if (big >= VT_BIG_SHIFT) {
            const down = perString.some((v) => v <= -VT_BIG_SHIFT);
            parts.push(`⚠ ${big} semitones is a big shift: the tone gets clearly processed `
                + `(${down ? 'muffled' : 'thin'}), so it can sound bad. Retune for real${down
                    ? `, or use ${isBass ? 'a 5-string bass' : 'a 7- or 8-string guitar'}` : ''}.`);
        }
        if (!profile || profile.total < 20) return parts.join(' ');
        const pct = (n) => Math.round((100 * n) / profile.total);
        if (profile.split && pct(profile.split) >= 10) {
            parts.push(`⚠ ${pct(profile.split)}% of the chords span strings with different shifts `
                + '(e.g. Drop D power chords): they get one shift for all their notes, so they sound wrong. '
                + 'Tune those strings down for real for this song.');
        }
        if (big >= 3 && pct(profile.full) >= 15) {
            parts.push(`⚠ ${pct(profile.full)}% of the chords are full chords; at ${big} semitones they can `
                + 'sound rough (single notes and power chords stay clean). Retune (offline) gives cleaner chords.');
        }
        return parts.join(' ');
    }

    function magicTuningDescribe(shifts) {
        const fmt = (v) => (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v);
        if (shifts.every((v) => v === 0)) return 'This song is in standard tuning: no shift.';
        if (shifts.every((v) => v === shifts[0])) {
            return `This song: ${fmt(shifts[0])} semitone${Math.abs(shifts[0]) === 1 ? '' : 's'} on all strings.`;
        }
        return `This song: per note, ${shifts.map(fmt).join(' / ')} (low → high string).`;
    }
    // Re-fret plan for a mixed tuning (Drop D, Drop C, open tunings): one
    // uniform shift, the most lowered string's, and per-string extra frets so
    // standard-tuning shapes play the song's notes. Drop D: everything -2
    // (D standard) and the upper five strings +2 frets, so the one-finger D5
    // (0-0-0) becomes the normal 0-2-2 shape. null for a uniform tuning.
    function virtualTuningRefretPlan(song) {
        if (!song || !Array.isArray(song.tuning)) return null;
        const declared = Number(song.stringCount);
        const sc = Number.isInteger(declared) && declared > 0 ? declared : song.tuning.length;
        if (!sc) return null;
        const off = [];
        for (let s = 0; s < sc; s++) {
            const v = Number(song.tuning[s]);
            off.push(Number.isFinite(v) ? v : 0);
        }
        if (off.every((v) => v === off[0])) return null;
        const low = Math.min(...off);
        return { low, add: off.map((v) => Math.round(v - low)), tuning: off.map(() => low) };
    }

    // The chart re-fretted by a plan, in the chart-transform output shape
    // (core capability chart-transform): notes, chords, templates and hand
    // positions move up; muted notes keep their (moved) fret; tuning becomes
    // the uniform one so every consumer reads consistent frets + tuning.
    function virtualTuningRefretChart(input, plan) {
        const add = plan.add;
        const most = (() => {
            const c = new Map();
            for (const d of add) c.set(d, (c.get(d) || 0) + 1);
            let best = 0, n = -1;
            for (const [d, k] of c) if (k > n) { best = d; n = k; }
            return best;
        })();
        const note = (n) => {
            if (!n || !Number.isInteger(n.s) || !add[n.s]) return n;
            const d = add[n.s], o = { ...n };
            if (Number.isFinite(o.f) && o.f >= 0) o.f += d;
            if (Number.isFinite(o.sl) && o.sl >= 0) o.sl += d;
            if (Number.isFinite(o.slu) && o.slu >= 0) o.slu += d;
            return o;
        };
        const notes = (arr) => (Array.isArray(arr) ? arr.map(note) : arr);
        const chords = (arr) => (Array.isArray(arr)
            ? arr.map((c) => (c && Array.isArray(c.notes) ? { ...c, notes: c.notes.map(note) } : c)) : arr);
        const out = { tuning: plan.tuning.slice() };
        out.notes = notes(input.notes);
        out.allNotes = input.allNotes === input.notes ? out.notes : notes(input.allNotes);
        out.chords = chords(input.chords);
        out.allChords = input.allChords === input.chords ? out.chords : chords(input.allChords);
        if (Array.isArray(input.chordTemplates)) {
            out.chordTemplates = input.chordTemplates.map((t) => (t && Array.isArray(t.frets)
                ? { ...t, frets: t.frets.map((f, s) => (Number.isFinite(f) && f >= 0 && add[s] ? f + add[s] : f)) }
                : t));
        }
        if (Array.isArray(input.anchors) && most) {
            out.anchors = input.anchors.map((a) => (a && Number.isFinite(a.fret) ? { ...a, fret: a.fret + most } : a));
        }
        return out;
    }

    // Re-fret plan for a FIXED shift: the player's instrument becomes uniform
    // `semis` (e.g. −2 = D standard) and every string's frets move by the
    // song's offset minus that (Drop D at −2: low string 0, the others +2;
    // Eb standard at −2: all +1). null when the chart already fits. Frets
    // can't go below 0, so a song tuned higher than the shift on some string
    // returns { blocked: [string indexes] } instead.
    // Per string: the song's offset (plus centOffset) minus a fixed shift, in
    // whole semitones, and the raw offsets. null when there's no usable tuning.
    function virtualTuningFixedDiff(song, semis) {
        if (!song || !Array.isArray(song.tuning) || !Number.isFinite(semis)) return null;
        const declared = Number(song.stringCount);
        const sc = Number.isInteger(declared) && declared > 0 ? declared : song.tuning.length;
        if (!sc) return null;
        const cents = Number(song.centOffset);
        const base = Number.isFinite(cents) ? cents / 100 : 0;
        const off = [];
        for (let s = 0; s < sc; s++) {
            const v = Number(song.tuning[s]);
            off.push(Number.isFinite(v) ? v : 0);
        }
        return { off, add: off.map((v) => Math.round(v + base - semis) || 0) };
    }

    // Largest per-string remainder an octave fit may re-fret (see below).
    const VT_OCTAVE_REFRET_MAX = 2;

    // A fixed shift against a song, with whole octaves taken out when every
    // string is that many octaves away apart from at most VT_OCTAVE_REFRET_MAX
    // frets: { off, add (frets to move each string), octave }. Meshuggah's bass
    // (−11) with +1: octave −1, nothing to move. Their guitar (−11, the B string
    // −10: the low six of a 7/8-string) with +1: octave −1, the B string +1 fret. octave < 0:
    // the player sounds that many octaves above the record. null without a tuning.
    function virtualTuningFixedFit(song, semis) {
        const d = virtualTuningFixedDiff(song, semis);
        if (!d) return null;
        const k = Math.floor(Math.min(...d.add) / 12);
        const rest = d.add.map((x) => x - 12 * k);
        if (k !== 0 && Math.max(...rest) <= VT_OCTAVE_REFRET_MAX) return { off: d.off, add: rest, octave: k };
        return { off: d.off, add: d.add, octave: 0 };
    }

    // Whole octaves a song lies from a fixed shift (see virtualTuningFixedFit), else 0.
    function virtualTuningOctaveOffset(song, semis) {
        const f = virtualTuningFixedFit(song, semis);
        return f ? f.octave : 0;
    }

    function virtualTuningFixedRefretPlan(song, semis) {
        const f = virtualTuningFixedFit(song, semis);
        if (!f) return null;
        const { off, add, octave } = f;
        // Fits as written (maybe whole octaves apart: same frets).
        if (add.every((x) => x === 0)) return null;
        const blocked = add.map((x, i) => (x < 0 ? i : -1)).filter((i) => i >= 0);
        if (blocked.length) return { blocked };
        return { low: semis, add, tuning: off.map((v, i) => v - add[i]), octave };
    }

    // An instrument's strings, lowest first, named the way players say them.
    function virtualTuningStringNames(count, isBass) {
        const n = Number(count) || (isBass ? 4 : 6);
        if (isBass) {
            if (n >= 6) return ['low B', 'E', 'A', 'D', 'G', 'high C'];
            if (n === 5) return ['low B', 'E', 'A', 'D', 'G'];
            return ['E', 'A', 'D', 'G'].slice(0, Math.max(1, n));
        }
        if (n >= 8) return ['low F#', 'low B', 'low E', 'A', 'D', 'G', 'B', 'high E'];
        if (n === 7) return ['low B', 'low E', 'A', 'D', 'G', 'B', 'high E'];
        return ['low E', 'A', 'D', 'G', 'B', 'high E'].slice(0, Math.max(1, n));
    }

    // "B string", "A and D strings", "A, D, G, B and high E strings".
    function virtualTuningJoinStrings(idx, names) {
        const list = idx.map((i) => names[i] || `#${i + 1}`);
        if (!list.length) return '';
        const words = list.length === 1 ? list[0] : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
        return `${words} string${list.length === 1 ? '' : 's'}`;
    }

    // Per-string fret moves, grouped by amount: "A, D, G, B and high E strings +2 frets".
    function virtualTuningDescribeRefret(add, names) {
        const groups = new Map();
        add.forEach((d, i) => {
            if (!d) return;
            if (!groups.has(d)) groups.set(d, []);
            groups.get(d).push(i);
        });
        return [...groups].sort((a, b) => a[0] - b[0])
            .map(([d, idx]) => `${virtualTuningJoinStrings(idx, names)} ${d > 0 ? '+' : ''}${d} fret${Math.abs(d) === 1 ? '' : 's'}`)
            .join('; ');
    }

    // Which re-fret applies to a part, from the Magic Retune `mode` ('auto'
    // or fixed semitones) and the re-fret setting: 'auto' (match each song:
    // only chord parts across a dropped string; fixed: whenever the chart
    // doesn't fit the shift), 'always' (match each song: every mixed tuning),
    // 'off'. Returns a plan, { blocked } (fixed shift can't fit), or null.
    function virtualTuningRefretFor(song, chords, mode, setting) {
        if (setting === 'off' || mode === 0 || mode == null) return null;
        if (mode === 'auto') {
            if (setting !== 'always' && !virtualTuningNeedsRefret(song, chords)) return null;
            return virtualTuningRefretPlan(song);
        }
        return virtualTuningFixedRefretPlan(song, Number(mode));
    }

    // Re-fret only where per-note shifting can't work: a mixed tuning whose
    // part has chords across strings with different shifts (guitar Drop D
    // power chords). Bass lines and single-note parts keep per-note shifts,
    // which leave the undropped strings unshifted and clean.
    function virtualTuningNeedsRefret(song, chords) {
        if (!virtualTuningRefretPlan(song)) return false;
        const per = magicTuningShifts(song);
        if (!per) return false;
        const prof = virtualTuningChordProfile(chords, song, per);
        return prof.total >= 5 && prof.split / prof.total >= 0.05;
    }
    // VT-PURE-END

    const VT_SHIFT_LEAD_S = 0.06;   // a per-note shift change lands this early
    let vtSent = null;              // last setSemitones value (avoids repeat IPC)
    let vtChartSet = false;
    if (hookState.vtRaf) cancelAnimationFrame(hookState.vtRaf);   // re-evaluation
    hookState.vtRaf = 0;

    // 'auto' (match each song) or the fixed shift in semitones (0 = off).
    function vtMode() {
        const v = dropTuneSelect ? dropTuneSelect.value : '0';
        return v === 'auto' ? 'auto' : (Number(v) || 0);
    }
    function vtSendSemis(semis) {
        if (semis === vtSent) return;
        vtSent = semis;
        Promise.resolve(api.setDropTuneSemitones?.(semis))
            .catch((e) => console.warn('[audio-engine] Magic Retune: setDropTuneSemitones failed:', e));
    }
    // Tells the highway whether the input is shifted: the 3D highway then names
    // notes as fingered on a standard-tuned instrument (window.feedBack.virtualTuning).
    function publishVirtualTuning(active, mode) {
        const bus = window.feedBack || window.slopsmith;
        if (bus) bus.virtualTuning = { active: !!active, mode };
    }
    // What the last song got, so the Audio screen can still show it: leaving
    // the player for this screen stops the song (core session.js), which
    // ends the per-song state below.
    let vtLastSong = null;          // { title, text }
    let vtStatusText = '';
    function vtStatus(text) {
        vtStatusText = text || '';
        const el = $('ae-drop-tune-status');
        if (el) {
            el.textContent = vtStatusText;
            el.classList.toggle('hidden', !vtStatusText);
        }
        vtUpdatePlayerControl();
    }
    function vtClearChart() {
        if (hookState.vtRaf) cancelAnimationFrame(hookState.vtRaf);
        hookState.vtRaf = 0;
        if (!vtChartSet) return;
        vtChartSet = false;
        Promise.resolve(api.setDropTuneChart?.(null)).catch(() => {});
    }
    // (Re)read the loaded song and hand its chart + clock to the engine. Called
    // when a song's chart is ready (also after an arrangement switch) and when
    // the setting changes.
    function vtRefresh() {
        vtClearChart();
        const mode = vtMode();
        const auto = mode === 'auto';
        // Re-fret wanted but its provider not selected yet (e.g. a song started
        // before start-up finished): select it now; the re-staged chart then
        // triggers another refresh through the transform.
        if (mode !== 0 && vtRefretEnabled() && !hookState.vtRefretSelected) vtSyncRefretProvider();
        if (!auto && mode === 0) { publishVirtualTuning(false, 'manual'); vtStatus(''); return; }
        const hw = window.highway;
        const notes = hw && typeof hw.getNotes === 'function' ? hw.getNotes() : null;
        const chords = hw && typeof hw.getChords === 'function' ? (hw.getChords() || []) : [];
        const loaded = Array.isArray(notes) && typeof hw.getTuning === 'function'
            && (notes.length > 0 || chords.length > 0);
        if (!loaded) {
            if (auto) {
                vtSendSemis(0);
                publishVirtualTuning(false, 'auto');
                vtStatus(vtNoSongText(true));
            } else {
                publishVirtualTuning(true, 'manual');
            }
            return;
        }
        const song = {
            tuning: hw.getTuning(),
            stringCount: hw.getStringCount?.(),
            centOffset: hw.getCentOffset?.(),
            capo: hw.getCapo?.(),
            isBass: /bass/i.test(String(hw.getSongInfo?.()?.arrangement || '')),
        };
        let perString;
        const chart = {};
        if (auto) {
            perString = magicTuningShifts(song);
            if (!perString) {
                vtSendSemis(0);
                publishVirtualTuning(false, 'auto');
                vtStatus('Match each song: this song has no tuning information.');
                return;
            }
            const warning = virtualTuningWarning(virtualTuningChordProfile(chords, song, perString), perString, song.isBass);
            const transformed = typeof hw.getChartTransform === 'function' ? hw.getChartTransform() : null;
            const refretPlan = transformed && transformed.id === VT_REFRET_PROVIDER ? vtRefretApplied : null;
            const refretNote = refretPlan
                ? `Re-fretted for its chords: ${virtualTuningDescribeRefret(refretPlan.add,
                    virtualTuningStringNames(refretPlan.add.length, song.isBass))} (as shown on the highway).`
                : '';
            const autoText = [magicTuningDescribe(perString), refretNote, warning].filter(Boolean).join(' ');
            vtShortLabel = (refretPlan ? `${vtFmtSemis(perString[0])} · re-fret`
                : perString.every((v) => v === 0) ? 'standard'
                : perString.every((v) => v === perString[0]) ? vtFmtSemis(perString[0]) : 'per note')
                + (warning ? ' ⚠' : '');
            vtLastSong = { title: vtSongTitle(hw), text: autoText };
            vtStatus(autoText);
            publishVirtualTuning(perString.some((v) => v !== 0), 'auto');
            if (perString.every((v) => v === 0)) { vtSendSemis(0); return; }
            const schedule = magicTuningSchedule(notes, chords, perString, VT_SHIFT_LEAD_S);
            chart.shiftTimes = schedule.map((e) => (Number.isFinite(e.t) ? e.t : -1e9));
            chart.shiftSemis = schedule.map((e) => e.semis);
            // Between songs, and on an addon without charts, the plain amount applies.
            vtSendSemis(perString.every((v) => v === perString[0]) ? perString[0] : 0);
        } else {
            const sc = Number(song.stringCount) || (Array.isArray(song.tuning) ? song.tuning.length : 0) || 6;
            perString = new Array(sc).fill(mode);
            publishVirtualTuning(true, 'manual');
            const fixedWarning = virtualTuningWarning(virtualTuningChordProfile(chords, song, perString), perString, song.isBass);
            // The chart against this shift: re-fretted to fit, already fitting,
            // or (re-fret off / impossible) played as written with wrong notes.
            const transformed = typeof hw.getChartTransform === 'function' ? hw.getChartTransform() : null;
            const fixedPlan = transformed && transformed.id === VT_REFRET_PROVIDER ? vtRefretApplied : null;
            const info = hw.getSongInfo?.() || {};
            const original = { ...song, tuning: Array.isArray(info.tuning) ? info.tuning : song.tuning, centOffset: info.centOffset };
            const fit = fixedPlan ? null : virtualTuningFixedRefretPlan(original, mode);
            const names = virtualTuningStringNames((fixedPlan || fit || {}).add?.length
                || Number(song.stringCount) || (Array.isArray(song.tuning) ? song.tuning.length : 0), song.isBass);
            const strings = (idx) => virtualTuningJoinStrings(idx, names);
            const octaves = (o) => (Math.abs(o) === 1 ? 'an octave' : `${Math.abs(o)} octaves`);
            let chartNote;
            let chartWarn = false;
            if (fixedPlan) {
                chartNote = `Re-fretted to fit: ${virtualTuningDescribeRefret(fixedPlan.add, names)} (as shown on the highway)`
                    + (fixedPlan.octave ? `, and you sound ${octaves(fixedPlan.octave)} ${fixedPlan.octave < 0 ? 'higher' : 'lower'} `
                        + 'than the record.' : '.');
            } else if (fit && fit.blocked) {
                chartWarn = true;
                chartNote = `⚠ This song is tuned lower than ${vtFmtSemis(mode)} on the ${strings(fit.blocked)}: `
                    + 're-fretting would need frets below 0, so the chart plays as written and the notes are off. '
                    + 'Use Match each song or a bigger shift.';
            } else if (fit) {
                chartWarn = true;
                const off = fit.add.map((d, i) => (d ? i : -1)).filter((i) => i >= 0);
                chartNote = `⚠ The chart doesn't match this shift (re-fret is Off): the ${strings(off)} play wrong notes. `
                    + 'Set Re-fret to Auto, or use Match each song.';
            } else {
                const oct = virtualTuningOctaveOffset(original, mode);
                chartNote = oct
                    ? `The chart fits this shift ${Math.abs(oct)} octave${Math.abs(oct) === 1 ? '' : 's'} apart: `
                        + `same frets, and you sound ${octaves(oct)} ${oct < 0 ? 'higher' : 'lower'} than the record.`
                    : 'The chart matches this shift.';
            }
            vtShortLabel = `${vtFmtSemis(mode)} fixed${fixedPlan ? ' · re-fret' : ''}${fixedWarning || chartWarn ? ' ⚠' : ''}`;
            const fixedText = [`Fixed shift: ${vtFmtSemis(mode)} semitone${Math.abs(mode) === 1 ? '' : 's'} on all strings.`,
                chartNote, fixedWarning].filter(Boolean).join(' ');
            vtLastSong = fixedText ? { title: vtSongTitle(hw), text: fixedText } : null;
            vtStatus(fixedText);
        }
        const hints = virtualTuningHints(notes, chords, song, perString);
        chart.noteTimes = hints.t;
        chart.noteHz = hints.hz;
        if (typeof api.setDropTuneChart !== 'function') return;   // older addon: no chart
        Promise.resolve(api.setDropTuneChart(chart))
            .catch((e) => console.warn('[audio-engine] Magic Retune: setDropTuneChart failed:', e));
        vtChartSet = true;
        // Song clock for the engine, every frame, with the practice speed so
        // its extrapolation between frames matches slowed playback. Plain
        // property reads plus one IPC message; no DOM work.
        const bus = window.feedBack || window.slopsmith;
        const audioEl = document.getElementById('audio');   // once per song, not per frame
        const speed = () => {
            const v = window._juceMode ? (window.jucePlayer && window.jucePlayer._speed) : (audioEl && audioEl.playbackRate);
            return Number.isFinite(v) && v > 0 ? v : 1;
        };
        const tick = () => {
            hookState.vtRaf = requestAnimationFrame(tick);
            const t = Number(hw.getTime?.());
            if (!Number.isFinite(t)) return;
            Promise.resolve(api.setDropTuneClock?.(t, !!(bus && bus.isPlaying), speed())).catch(() => {});
        };
        tick();
        console.info('[audio-engine] Magic Retune:', auto ? 'match song' : `fixed ${mode}`, perString,
            '-', (chart.shiftTimes || []).length, 'shift points,', hints.t.length, 'primed notes');
    }
    function vtSongTitle(hw) {
        const info = hw && typeof hw.getSongInfo === 'function' ? (hw.getSongInfo() || {}) : {};
        const name = [info.artist, info.title].filter(Boolean).join(' – ');
        return name ? (info.arrangement ? `${name} (${info.arrangement})` : name) : '';
    }
    // Status while no song is loaded, with what the last song got.
    function vtNoSongText(auto) {
        const last = vtLastSong && vtLastSong.text
            ? ` Last song${vtLastSong.title ? `, ${vtLastSong.title}` : ''}: ${vtLastSong.text}` : '';
        if (!auto) return last ? `No song playing (leaving the player stops it).${last}` : '';
        return `Match each song: no song playing (leaving the player stops it); it applies when a song plays.${last}`;
    }
    function vtSongStopped() {
        vtClearChart();
        vtClosePanel();
        vtShortLabel = '';
        if (vtMode() !== 'auto') { vtStatus(vtNoSongText(false)); return; }
        vtSendSemis(0);
        publishVirtualTuning(false, 'auto');
        vtStatus(vtNoSongText(true));
    }
    // Applies whatever the selector says (setting change, restore, engine start).
    async function applyDropTuneSetting() {
        if (!dropTuneSelect) return;
        const mode = vtMode();
        vtSent = null;
        if (mode !== 'auto') {
            vtSent = mode;
            await api.setDropTuneSemitones?.(mode);
        }
        await vtSyncRefretProvider();   // re-stages the chart (re-fret on/off)
        vtRefresh();
    }
    // ── Re-fret drop tunings (chart-transform provider) ───────────────────
    const VT_REFRET_PROVIDER = 'audio_engine.virtual-tuning-refret';
    const dropTuneRefretSelect = $('ae-drop-tune-refret');
    let vtRefretApplied = null;     // the plan the last transform applied, or null
    let vtRefretBlocked = null;     // fixed shift that can't fit this song: string indexes
    const VT_REFRET_MODES = ['auto', 'always', 'off'];
    function vtRefretSetting() {
        const v = dropTuneRefretSelect ? dropTuneRefretSelect.value : 'auto';
        return VT_REFRET_MODES.includes(v) ? v : 'auto';
    }
    function vtRefretEnabled() { return vtRefretSetting() !== 'off'; }
    async function vtChartTransform(command, payload) {
        const caps = window.feedBack && window.feedBack.capabilities;
        if (!caps || typeof caps.dispatch !== 'function') return null;
        try {
            return await caps.dispatch({ capability: 'chart-transform', command, source: 'audio_engine', payload: payload || {} });
        } catch (e) {
            console.warn(`[audio-engine] Magic Retune: chart-transform ${command} failed:`, e);
            return null;
        }
    }
    // Runs inside the highway's synchronous transform staging (chart ready,
    // mastery change, refresh), never per frame. Stored on hookState so a
    // re-evaluated script swaps in its fresh closure.
    // The highway can (re)stage the transform after song:ready already ran
    // vtRefresh (the provider got selected while the chart was loading, or a
    // mastery change re-staged it), so re-read the chart once staging is done.
    let vtRefreshPending = false;
    function vtRefreshSoon() {
        if (vtRefreshPending) return;
        vtRefreshPending = true;
        setTimeout(() => { vtRefreshPending = false; hookState.vtLifecycle?.ready?.(); }, 0);
    }
    hookState.vtRefretTransform = (input) => {
        vtRefreshSoon();
        vtRefretApplied = null;
        vtRefretBlocked = null;
        if (!input) return null;
        const info = input.songInfo || {};
        const song = {
            tuning: info.tuning, stringCount: input.stringCount, centOffset: info.centOffset,
            capo: info.capo, isBass: /bass/i.test(String(info.arrangement || '')),
        };
        const plan = virtualTuningRefretFor(song, input.allChords || input.chords, vtMode(), vtRefretSetting());
        if (!plan) return null;
        if (plan.blocked) { vtRefretBlocked = plan.blocked; return null; }
        vtRefretApplied = plan;
        return virtualTuningRefretChart(input, plan);
    };
    // Register once; select it while "match each song" + re-fret are on, and
    // only clear it if it's still the active one (another plugin's transform
    // stays untouched). Then re-stage the loaded chart. Calls are queued, so
    // two quick setting changes can't interleave their inspect/select steps.
    let vtSyncQueue = Promise.resolve();
    function vtSyncRefretProvider() {
        vtSyncQueue = vtSyncQueue.then(vtSyncRefretProviderNow, vtSyncRefretProviderNow);
        return vtSyncQueue;
    }
    async function vtSyncRefretProviderNow() {
        if (!hookState.vtRefretRegistered) {
            const res = await vtChartTransform('register-provider', {
                providerId: VT_REFRET_PROVIDER,
                label: 'Magic Retune: re-fret drop tunings',
                transform: (input) => (hookState.vtRefretTransform ? hookState.vtRefretTransform(input) : null),
            });
            if (!res || res.outcome === 'degraded' || /error|no-owner|no-handler|unsupported/.test(String(res.status))) return;
            hookState.vtRefretRegistered = true;
        }
        const want = vtRefretEnabled() && vtMode() !== 0;
        const state = await vtChartTransform('inspect');
        const active = state && state.payload ? state.payload.active : null;
        if (want && active !== VT_REFRET_PROVIDER) {
            const res = await vtChartTransform('select-provider', { providerId: VT_REFRET_PROVIDER });
            if (!res || res.outcome !== 'handled') return;
        } else if (!want && active === VT_REFRET_PROVIDER) {
            await vtChartTransform('clear-provider');
        }
        hookState.vtRefretSelected = want;
        if (!want) { vtRefretApplied = null; vtRefretBlocked = null; }
        await vtChartTransform('refresh');
    }
    // ── Player control ───────────────────────────────────────────────────
    // Leaving the player stops the song, so the setting can't be changed from
    // the Audio screen mid-song. A button in the player's control bar shows
    // what this song gets; its panel drives the Audio screen's own controls
    // (one source of truth; saving and re-staging happen there).
    let vtShortLabel = '';
    function vtFmtSemis(v) { return (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v); }
    function vtPlayerLabel() {
        const mode = vtMode();
        if (mode === 0) return 'Tuning: off';
        if (vtShortLabel) return `Tuning ${vtShortLabel}`;
        return mode === 'auto' ? 'Tuning: match song' : `Tuning ${vtFmtSemis(mode)} fixed`;
    }
    // A line in the player's top-left song info, right under "Tuning: …",
    // shown only for a warning (high CPU load, raw input leaking past the
    // shift). Click: the Tuning panel. Filled by renderEngineStats.
    function vtEnsureHudLine() {
        const anchor = document.getElementById('hud-tuning-targets') || document.getElementById('hud-tuning');
        if (!anchor || !anchor.parentElement) return;
        let line = document.getElementById('ae-hud-vt');
        if (!line) {
            line = document.createElement('div');
            line.id = 'ae-hud-vt';
            line.className = 'text-xs mt-0.5 cursor-pointer text-gray-500 hidden';
            line.title = 'An audio warning: high CPU load (near 100% = crackles) or your raw input '
                + 'playing past Magic Retune. Click for the Tuning panel.';
            line.onclick = () => vtTogglePanel();
        }
        if (anchor.nextElementSibling !== line) anchor.after(line);
        hookState.engineStatsRender?.();
    }
    function vtInjectPlayerControl() {
        vtEnsureHudLine();
        hookState.statsPanelEnsure?.();       // the large delay + CPU panel, when on
        // v3: the stable Plugin controls slot (rail popover), first in line so
        // it stays reachable however many plugins add controls. Older shells:
        // the control bar, before Close.
        const slot = window.feedBack?.ui?.playerControlSlot?.() || null;
        const controls = slot || document.getElementById('player-controls');
        if (!controls || !dropTuneSelect) return;
        let btn = document.getElementById('btn-vt-tuning');
        if (btn && slot && btn.parentElement !== slot) slot.prepend(btn);
        if (!btn) {
            btn = document.createElement('button');
            btn.id = 'btn-vt-tuning';
            btn.type = 'button';
            btn.className = 'px-3 py-1.5 rounded-lg text-xs transition';
            btn.style.cssText = 'background:rgba(6,78,59,0.45);color:#6ee7b7;';
            btn.title = 'Magic Retune for this song';
            btn.onclick = () => vtTogglePanel();
            if (slot) {
                slot.prepend(btn);
            } else {
                const closeBtn = controls.querySelector('button[onclick*="showScreen"]');
                if (closeBtn) controls.insertBefore(btn, closeBtn); else controls.appendChild(btn);
            }
        }
        vtUpdatePlayerControl();
    }
    function vtUpdatePlayerControl() {
        const btn = document.getElementById('btn-vt-tuning');
        if (btn) btn.textContent = vtPlayerLabel();
        const panel = document.getElementById('ae-vt-panel-float');
        if (panel) {
            const st = panel.querySelector('[data-vt="status"]');
            if (st) st.textContent = vtStatusText || (vtMode() === 0 ? 'Off: you hear your instrument as you play it.' : '');
            const sel = panel.querySelector('[data-vt="mode"]');
            if (sel && sel.value !== dropTuneSelect.value) sel.value = dropTuneSelect.value;
            const rf = panel.querySelector('[data-vt="refret"]');
            if (rf && dropTuneRefretSelect && rf.value !== dropTuneRefretSelect.value) rf.value = dropTuneRefretSelect.value;
        }
        hookState.engineStatsRender?.();      // the panels' setting label
    }
    function vtClosePanel() {
        const panel = document.getElementById('ae-vt-panel-float');
        if (panel) panel.remove();
    }
    function vtTogglePanel() {
        if (document.getElementById('ae-vt-panel-float')) { vtClosePanel(); return; }
        const player = document.getElementById('player');
        if (!player || !dropTuneSelect) return;
        const panel = document.createElement('div');
        panel.id = 'ae-vt-panel-float';
        panel.style.cssText = 'position:absolute;bottom:60px;right:12px;z-index:101;width:340px;max-height:420px;overflow-y:auto;';
        panel.className = 'bg-slate-900 border border-slate-700 rounded-xl p-4 shadow-2xl';
        const title = document.createElement('div');
        title.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;';
        title.innerHTML = '<span class="text-sm font-semibold text-slate-300">Magic Retune</span>';
        const close = document.createElement('button');
        close.type = 'button';
        close.textContent = '×';
        close.className = 'text-slate-500 hover:text-white';
        close.style.cssText = 'font-size:18px;line-height:1;';
        close.onclick = vtClosePanel;
        title.appendChild(close);
        const sel = document.createElement('select');
        sel.dataset.vt = 'mode';
        sel.className = 'w-full bg-slate-700 border border-slate-600 rounded px-3 py-2 text-sm';
        sel.innerHTML = dropTuneSelect.innerHTML;       // same options and groups as the Audio screen
        sel.value = dropTuneSelect.value;
        sel.onchange = () => {
            dropTuneSelect.value = sel.value;
            dropTuneSelect.dispatchEvent(new Event('change'));
        };
        const label = document.createElement('label');
        label.className = 'block mt-2';
        const span = document.createElement('span');
        span.className = 'block text-xs text-slate-400 mb-1';
        span.textContent = 'Re-fret the chart';
        const rf = document.createElement('select');
        rf.dataset.vt = 'refret';
        rf.className = 'w-full bg-slate-700 border border-slate-600 rounded px-3 py-2 text-sm';
        rf.innerHTML = dropTuneRefretSelect ? dropTuneRefretSelect.innerHTML : '';   // same options as the Audio screen
        rf.value = vtRefretSetting();
        rf.onchange = () => {
            if (!dropTuneRefretSelect) return;
            dropTuneRefretSelect.value = rf.value;
            dropTuneRefretSelect.dispatchEvent(new Event('change'));
        };
        label.append(span, rf);
        const status = document.createElement('div');
        status.dataset.vt = 'status';
        status.className = 'text-xs text-emerald-400 mt-2';
        const stats = document.createElement('div');
        stats.dataset.vt = 'stats';
        stats.className = 'text-xs text-slate-400 mt-2';
        stats.title = 'Delay Magic Retune adds, and how much of each audio block\'s time the processing uses (near 100% = crackles).';
        const big = document.createElement('label');
        big.className = 'flex items-center gap-2 mt-2 text-xs text-slate-400 cursor-pointer';
        const bigBox = document.createElement('input');
        bigBox.type = 'checkbox';
        bigBox.dataset.vt = 'bigstats';
        bigBox.className = 'accent-emerald-500';
        bigBox.checked = !!hookState.statsPanelEnabled?.();
        bigBox.onchange = () => hookState.statsPanelSet?.(bigBox.checked);
        big.append(bigBox, document.createTextNode('Show the delay and CPU in a large panel'));
        panel.append(title, sel, label, status, stats, big);
        // #player.active is position:fixed (the whole window), which already
        // anchors absolute children. Never set an inline position on it: a
        // relative #player drops into the page flow next to the sidebar.
        if (player.style.position === 'relative') player.style.position = '';
        player.appendChild(panel);
        vtUpdatePlayerControl();
        hookState.engineStatsRender?.();
    }
    hookState.vtLifecycle = { ready: vtRefresh, stopped: vtSongStopped, inject: vtInjectPlayerControl };
    (function installVirtualTuningLifecycle() {
        const bus = window.feedBack || window.slopsmith;
        if (hookState.vtLifecycleInstalled || !bus || typeof bus.on !== 'function') return;
        hookState.vtLifecycleInstalled = true;
        // song:ready fires once the whole chart has arrived, also after an
        // arrangement switch (the highway reloads the chart).
        bus.on('song:ready', () => {
            hookState.vtLifecycle?.ready?.();
            // The player's control bar is (re)built around song load.
            setTimeout(() => hookState.vtLifecycle?.inject?.(), 500);
        });
        bus.on('song:stop', () => hookState.vtLifecycle?.stopped?.());
        bus.on('song:ended', () => hookState.vtLifecycle?.stopped?.());
    })();

    // ── Song output follows the engine's output device ────────────────────────
    // The engine plays the instrument on the device picked above; the song
    // plays through the page's own audio (the <audio> element and the Web Audio
    // contexts core and plugins route it through), which follows the system
    // default output. Wherever page code asks for the default output ('' as
    // sinkId, or a new AudioContext), use the engine's output device instead.
    // Explicit choices are left alone: core's exclusive/ASIO path parks its
    // context on { type: 'none' } and the engine plays the song itself there.
    //
    // SO-PURE-BEGIN — pure helper, loaded by tests/song-output.test.js.
    // The page's audio-output deviceId for an engine output device name, or ''
    // (system default) when none matches. Labels can carry a suffix
    // ("Scarlett Solo USB (Built-in)"), so a prefix match is accepted too.
    function songOutputDeviceId(outputs, name) {
        const want = String(name || '').trim().toLowerCase();
        if (!want || !Array.isArray(outputs)) return '';
        const real = outputs.filter((d) => d && d.kind === 'audiooutput' && d.deviceId
            && d.deviceId !== 'default' && d.deviceId !== 'communications');
        const label = (d) => String(d.label || '').trim().toLowerCase();
        const base = (d) => label(d).replace(/\s*\([^)]*\)\s*$/, '');
        const hit = real.find((d) => label(d) === want) || real.find((d) => base(d) === want)
            || real.find((d) => label(d).startsWith(want) || want.startsWith(base(d)) && base(d).length >= 4);
        return hit ? hit.deviceId : '';
    }
    // SO-PURE-END

    const songOutputCheckbox = $('ae-song-follows-output');
    const songOut = hookState.songOutput || (hookState.songOutput = { id: '', contexts: [], patched: false });
    (function installSongOutputPatch() {
        if (songOut.patched) return;
        songOut.patched = true;
        const isDefault = (sinkId) => sinkId === '' || sinkId === undefined || sinkId === 'default';
        for (const proto of [window.AudioContext && window.AudioContext.prototype,
            window.HTMLMediaElement && window.HTMLMediaElement.prototype]) {
            if (!proto || typeof proto.setSinkId !== 'function') continue;
            const original = proto.setSinkId;
            proto.setSinkId = function (sinkId, ...rest) {
                return original.call(this, isDefault(sinkId) && songOut.id ? songOut.id : sinkId, ...rest);
            };
        }
        const Native = window.AudioContext;
        if (typeof Native === 'function') {
            const Patched = class extends Native {
                constructor(...args) {
                    super(...args);
                    songOut.contexts.push(new WeakRef(this));
                    if (songOut.id && typeof this.setSinkId === 'function') this.setSinkId('').catch(() => {});
                }
            };
            window.AudioContext = Patched;
            if (window.webkitAudioContext === Native) window.webkitAudioContext = Patched;
        }
    })();
    // Point the song at `outputName` (the engine's output), or back at the
    // system default. Re-targets the <audio>/<video> elements and every live
    // context still on the default output; ones parked elsewhere stay put.
    async function songOutputApply(outputName) {
        let id = '';
        if (songOutputCheckbox ? songOutputCheckbox.checked : true) {
            try {
                const devices = await navigator.mediaDevices?.enumerateDevices?.();
                id = songOutputDeviceId(devices || [], outputName);
            } catch (_) { id = ''; }
        }
        const previous = songOut.id;
        songOut.id = id;
        const onDefaultOrOurs = (sinkId) => sinkId === '' || sinkId === previous || sinkId === id;
        for (const el of document.querySelectorAll('audio, video')) {
            if (typeof el.setSinkId === 'function' && onDefaultOrOurs(el.sinkId)) el.setSinkId('').catch(() => {});
        }
        songOut.contexts = songOut.contexts.filter((ref) => {
            const ctx = ref.deref();
            if (!ctx || ctx.state === 'closed') return false;
            if (typeof ctx.setSinkId === 'function' && typeof ctx.sinkId === 'string' && onDefaultOrOurs(ctx.sinkId)) {
                ctx.setSinkId('').catch(() => {});
            }
            return true;
        });
        console.info('[audio-engine] song output:', id ? `"${outputName}"` : 'system default');
    }

    function cloneDeviceSettings(settings) {
        return { ...(settings || {}) };
    }

    function isDeviceSettingsObject(settings) {
        return !!settings && typeof settings === 'object' && !Array.isArray(settings);
    }

    function getDeviceSettingsSavedAt(settings) {
        const savedAt = Number(settings?.savedAt);
        return Number.isFinite(savedAt) && savedAt > 0 ? savedAt : 0;
    }

    function isSelectSettingValue(value) {
        return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
    }

    function normalizeSelectSettingValue(value) {
        if (typeof value === 'string') return value;
        if (typeof value === 'number' && Number.isFinite(value)) return String(value);
        return '';
    }

    function normalizeDeviceSettings(settings) {
        if (!isDeviceSettingsObject(settings)) return null;
        // Accept legacy ('type') or dual ('inputType'+'outputType'). Legacy
        // mirrors into both slots so the engine stays in duplex.
        const hasLegacy = typeof settings.type === 'string';
        const hasDual = typeof settings.inputType === 'string' && typeof settings.outputType === 'string';
        const hasExpectedShape =
            (hasLegacy || hasDual)
            && typeof settings.input === 'string'
            && typeof settings.output === 'string'
            && isSelectSettingValue(settings.sampleRate)
            && isSelectSettingValue(settings.bufferSize)
            && isSelectSettingValue(settings.inputChannel);
        if (!hasExpectedShape) return null;

        const inputType = typeof settings.inputType === 'string'
            ? settings.inputType
            : (settings.type || '');
        const outputType = typeof settings.outputType === 'string'
            ? settings.outputType
            : (settings.type || inputType);

        const normalized = {
            type: settings.type || inputType,
            inputType,
            outputType,
            input: settings.input,
            output: settings.output,
            sampleRate: normalizeSelectSettingValue(settings.sampleRate),
            bufferSize: normalizeSelectSettingValue(settings.bufferSize),
            inputChannel: normalizeSelectSettingValue(settings.inputChannel),
        };
        if (typeof settings.monitorMute === 'boolean') normalized.monitorMute = settings.monitorMute;
        if (typeof settings.monitorKill === 'boolean') normalized.monitorKill = settings.monitorKill;
        const dropTune = Number(settings.dropTuneSemitones);
        if (settings.dropTuneSemitones !== undefined && Number.isFinite(dropTune)) {
            normalized.dropTuneSemitones = Math.max(-12, Math.min(12, Math.round(dropTune)));
        }
        if (typeof settings.dropTuneAuto === 'boolean') normalized.dropTuneAuto = settings.dropTuneAuto;
        if (typeof settings.dropTuneRefret === 'boolean') normalized.dropTuneRefret = settings.dropTuneRefret;
        if (['auto', 'always', 'off'].includes(settings.dropTuneRefretMode)) normalized.dropTuneRefretMode = settings.dropTuneRefretMode;
        if (typeof settings.songFollowsOutput === 'boolean') normalized.songFollowsOutput = settings.songFollowsOutput;
        const savedAt = Number(settings.savedAt);
        if (Number.isFinite(savedAt) && savedAt > 0) normalized.savedAt = savedAt;
        return normalized;
    }

    function rememberAppliedDeviceSettings(settings = captureDeviceSettings()) {
        lastAppliedDeviceSettings = cloneDeviceSettings(settings);
        void songOutputApply(settings && settings.output);
        return lastAppliedDeviceSettings;
    }

    function isDeviceFormApplied() {
        if (!lastAppliedDeviceSettings) return false;
        const current = captureDeviceSettings();
        const lastInputType  = String(lastAppliedDeviceSettings.inputType ?? lastAppliedDeviceSettings.type ?? '');
        const lastOutputType = String(lastAppliedDeviceSettings.outputType ?? lastAppliedDeviceSettings.type ?? lastInputType);
        return current.inputType === lastInputType
            && current.outputType === lastOutputType
            && current.input === String(lastAppliedDeviceSettings.input ?? '')
            && current.output === String(lastAppliedDeviceSettings.output ?? '')
            && current.sampleRate === String(lastAppliedDeviceSettings.sampleRate ?? '')
            && current.bufferSize === String(lastAppliedDeviceSettings.bufferSize ?? '');
    }

    function saveDeviceSettings(settings = captureDeviceSettings()) {
        // Single persistence store (TLC Part II §4): the file-backed settings
        // are the only writer target. The old parallel localStorage copy meant
        // a main-side migration/reset could lose the timestamp race against a
        // stale browser copy and resurrect wiped settings.
        const snapshot = {
            ...cloneDeviceSettings(settings),
            savedAt: Date.now(),
        };
        pendingDeviceSave = pendingDeviceSave
            .catch(() => null)
            .then(() => {
                if (typeof api.saveDeviceSettings === 'function') {
                    return api.saveDeviceSettings(snapshot);
                }
                return null;
            })
            .catch((e) => console.warn('[audio-engine] Failed to save device settings:', e));
        return pendingDeviceSave;
    }

    async function saveAppliedDeviceSettings(overrides = {}) {
        if (lastAppliedDeviceSettings) {
            const settings = {
                ...cloneDeviceSettings(lastAppliedDeviceSettings),
                ...overrides,
            };
            rememberAppliedDeviceSettings(settings);
            return saveDeviceSettings(settings);
        }
        // No applied device this session (no saved config, or saved config
        // probe was incompatible). Preserve any previously-persisted device
        // selection and only update the override keys (e.g. monitorMute) so
        // user-toggleable prefs survive a restart even before Apply lands.
        // Do NOT update lastAppliedDeviceSettings — isDeviceFormApplied()
        // must keep returning false until an actual Apply succeeds.
        const base = (await loadDeviceSettings()) || captureDeviceSettings();
        return saveDeviceSettings({ ...cloneDeviceSettings(base), ...overrides });
    }

    async function loadDeviceSettings() {
        let fileSettings = null;
        try {
            if (typeof api.loadDeviceSettings === 'function') {
                fileSettings = normalizeDeviceSettings(await api.loadDeviceSettings());
            }
        } catch (e) {
            console.warn('[audio-engine] Failed to load file-backed device settings:', e);
        }
        // Migration only (TLC Part II §4): 'slopsmith-audio-device' was a
        // second store racing the file on savedAt. Import a strictly-newer
        // browser copy into the file store ONCE, then delete the key either
        // way — after this the file is the single source of truth.
        let browserSettings = null;
        try {
            const raw = localStorage.getItem('slopsmith-audio-device');
            browserSettings = normalizeDeviceSettings(raw ? JSON.parse(raw) : null);
        } catch { browserSettings = null; }
        if (browserSettings !== null) {
            const browserNewer = !fileSettings
                || getDeviceSettingsSavedAt(browserSettings) > getDeviceSettingsSavedAt(fileSettings);
            // Drop the browser copy ONLY once it is safely in the file store —
            // deleting it after a failed (or unavailable) save would throw the
            // user's device settings away for good.
            let migrated = !browserNewer;
            if (browserNewer) {
                try {
                    if (typeof api.saveDeviceSettings === 'function') {
                        await api.saveDeviceSettings(browserSettings);
                        migrated = true;
                    }
                } catch (e) {
                    console.warn('[audio-engine] device-settings migration save failed:', e);
                }
            }
            if (migrated) {
                try { localStorage.removeItem('slopsmith-audio-device'); } catch (_) {}
            }
            if (browserNewer) return browserSettings;
        }
        return fileSettings;
    }

    function hasSettingValue(value) {
        return value !== undefined && value !== null && value !== '';
    }

    function safeKeyPart(value) {
        return String(value || 'default')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '') || 'default';
    }

    // The ONE place a named input's logical source key is built. Both the
    // registration side (registerAudioSessionInputSources) and the selection
    // side (syncSelectedInputSource) must emit byte-identical keys or a synced
    // selection silently resolves to nothing — so they share this, rather than
    // each formatting the string and drifting apart.
    //
    // Returns '' for a device with no name. Callers decide what that means:
    // registration has an index and falls back to a positional key; the
    // Settings dropdown does NOT (its "Default" option is also value=""), so it
    // must not guess. See syncSelectedInputSource.
    function inputSourceNameKey(typeName, deviceName) {
        const realName = String(deviceName || '').trim();
        return realName
            ? `desktop-audio:${safeKeyPart(typeName)}:input:name:${encodeURIComponent(realName)}`
            : '';
    }

    function currentAudioDeviceSnapshot() {
        return {
            inputType: deviceTypeSelect?.value || '',
            inputDevice: inputDeviceSelect?.value || '',
            outputType: outputDeviceTypeSelect?.value || deviceTypeSelect?.value || '',
            outputDevice: outputDeviceSelect?.value || '',
            sampleRate: parseFloat(sampleRateSelect?.value || '48000'),
            bufferSize: parseInt(bufferSizeSelect?.value || '256', 10),
        };
    }

    async function audioInputOpenHandler(request) {
        const source = (request && request.logicalSourceKey) ? String(request.logicalSourceKey) : '';
        // A named device carries a STABLE name-encoded key so the selection
        // survives device reorder/hotplug (virtual/aggregate devices like
        // BlackHole reorder on enumeration). A legacy `:input:<N>` key — emitted
        // by older builds and any selection persisted before this change — still
        // resolves positionally for one more open.
        const nameMatch = /^desktop-audio:([^:]+):input:name:(.+)$/.exec(source);
        const indexMatch = nameMatch ? null : /^desktop-audio:([^:]+):input:(\d+)$/.exec(source);
        const inputType = nameMatch ? nameMatch[1]
            : indexMatch ? indexMatch[1]
            : safeKeyPart(deviceTypeSelect?.value || 'default');
        const typeInfo = currentDeviceTypes.find(t => safeKeyPart(t && t.name) === inputType)
            || currentDeviceTypes.find(t => t && t.name === deviceTypeSelect?.value)
            || currentDeviceTypes[0]
            || null;
        const typeInputs = typeInfo && Array.isArray(typeInfo.inputs) ? typeInfo.inputs : [];

        // Resolve the picked device to a concrete name and FAIL LOUD when it's
        // gone. The old code fell through to '' (or whatever the Settings
        // dropdown showed), which makes the native engine open its DEFAULT device
        // — the internal mic. That silent substitution is the macOS wrong-mic bug
        // this handler exists to kill: the user picks BlackHole, setup "succeeds",
        // and every score is garbage with no signal anything went wrong.
        let inputDevice = '';
        if (nameMatch) {
            let decoded = '';
            try { decoded = decodeURIComponent(nameMatch[2]); } catch (_) { decoded = ''; }
            // The key encodes the trimmed name; match trim-tolerantly but bind the
            // engine's exact enumerated string.
            inputDevice = typeInputs.find(n => String(n).trim() === decoded) || '';
            if (!inputDevice) {
                return { outcome: 'failed', status: 'failed', reason: `Selected input device "${decoded || '(unknown)'}" is no longer available` };
            }
        } else if (indexMatch) {
            const idx = Number(indexMatch[2]);
            inputDevice = (idx >= 0 && idx < typeInputs.length) ? typeInputs[idx] : '';
            if (!inputDevice) {
                return { outcome: 'failed', status: 'failed', reason: 'Selected input device is no longer available' };
            }
        } else {
            // No recognizable source key — refuse rather than silently grabbing
            // whatever the Settings dropdown happens to show (another default path).
            return { outcome: 'failed', status: 'failed', reason: 'No input device selected' };
        }

        // If the engine is already running with exactly the requested input,
        // don't tear it down just to rebind the same device — a redundant
        // setDevice stops and restarts the engine mid-session (audible dropout,
        // "Audio paused unexpectedly" on song start). Compare against what the
        // engine ACTUALLY has bound, not the Settings dropdowns, so a stale UI
        // can't fake a match.
        try {
            const running = typeof api.isAudioRunning === 'function' ? await api.isAudioRunning() : false;
            if (running && typeof api.getCurrentDevice === 'function') {
                const cur = await api.getCurrentDevice();
                const curType = cur && (cur.inputType || cur.type) ? String(cur.inputType || cur.type) : '';
                const curInput = cur && cur.input ? String(cur.input) : '';
                const wantType = typeInfo && typeInfo.name ? String(typeInfo.name) : '';
                if (curInput && curInput.trim() === String(inputDevice).trim()
                    && (!wantType || curType === wantType)) {
                    return { outcome: 'handled', status: 'open', payload: { boundType: curType || wantType, boundName: curInput, requestedName: inputDevice, alreadyBound: true } };
                }
            }
        } catch (_) { /* engine state unreadable — fall through to the normal (re)bind path */ }

        const snapshot = currentAudioDeviceSnapshot();
        const result = await api.setDevice({
            inputType: typeInfo && typeInfo.name ? typeInfo.name : snapshot.inputType,
            inputDevice,
            outputType: snapshot.outputType || (typeInfo && typeInfo.name) || snapshot.inputType,
            outputDevice: snapshot.outputDevice,
            sampleRate: snapshot.sampleRate,
            bufferSize: snapshot.bufferSize,
        });
        const ok = typeof result === 'boolean' ? result : !!result?.ok;
        if (!ok) return { outcome: 'failed', status: 'failed', reason: result && result.error ? String(result.error) : 'Native audio device open failed' };
        if (typeof api.startAudio === 'function') await api.startAudio();

        // Read back what the engine ACTUALLY bound, so callers (input_setup's
        // confirmation gate, note_detect) can surface "Now listening to: <device>"
        // and spot a silent mismatch instead of trusting the request blind.
        let boundType = (typeInfo && typeInfo.name) ? String(typeInfo.name) : '';
        let boundName = inputDevice;
        try {
            if (typeof api.getCurrentDevice === 'function') {
                const cur = await api.getCurrentDevice();
                if (cur && typeof cur === 'object') {
                    if (cur.inputType) boundType = String(cur.inputType);
                    if (cur.input) boundName = String(cur.input);
                }
            }
        } catch (_) { /* fall back to the requested identity */ }

        return { outcome: 'handled', status: 'open', payload: { boundType, boundName, requestedName: inputDevice } };
    }

    async function audioInputCloseHandler() {
        return { outcome: 'handled', status: 'closed' };
    }

    // Keep the audio-session capability's persisted input selection
    // (feedBack.audioInput.selectedLogicalSourceKey) in lockstep with the
    // device the user applies here. Without this, a stale stored selection
    // (e.g. an old virtual mic) survives a settings change, and the next
    // plugin that opens the "selected input" (tuner/note_detect on song
    // start) calls audioInputOpenHandler with the stale key — clobbering
    // the engine back to the dead device mid-session.
    function syncSelectedInputSource(inputType, inputDevice) {
        const key = inputSourceNameKey(inputType, inputDevice);
        // No key means the input dropdown is on "Default" (its option value is
        // literally ""), which expresses no opinion about WHICH source the user
        // wants — the engine just opens the OS default. It is NOT a signal to
        // drop the capability's selection: that selection is made in a
        // different UI (the input_setup / tuner picker), so clearing it here
        // would delete a device the user explicitly chose elsewhere, on every
        // startup via init's auto-apply. And the open handler deliberately
        // refuses to guess a device, so a cleared selection leaves plugins with
        // no input at all — the same dead-guitar symptom this function exists
        // to prevent. Leave it alone and let the picker own it.
        if (!key) return;
        const audioSession = window.slopsmith && window.slopsmith.audioSession;
        if (audioSession && typeof audioSession.selectInputSource === 'function') {
            try {
                const res = audioSession.selectInputSource({ logicalSourceKey: key }, 'audio_engine');
                if (res && res.outcome === 'handled') return;
            } catch (e) {
                console.warn('[audio-engine] selectInputSource sync failed:', e);
            }
        }
        // Capability not loaded, or loaded but this source isn't registered yet
        // (selectInputSource degrades when it can't resolve the key). Persist
        // the key directly so the stale selection can't clobber the device on a
        // later run. NOTE: this does NOT clear an already-loaded capability's
        // in-memory selection — nothing here can reach it — so within THIS
        // session a stale in-memory selection can still win. The convergence is
        // for the next open after a reload.
        try {
            window.localStorage.setItem('feedBack.audioInput.selectedLogicalSourceKey', key);
        } catch (_) { /* storage unavailable — nothing to persist */ }
    }

    function registerAudioSessionInputSources() {
        const audioSession = window.slopsmith && window.slopsmith.audioSession;
        if (!audioSession || typeof audioSession.registerInputSource !== 'function') return;
        const typeList = Array.isArray(currentDeviceTypes) ? currentDeviceTypes : [];
        // When more than one driver type (host API) actually exposes inputs —
        // the Windows case (ASIO, "Windows Audio"/WASAPI, DirectSound, …) — the
        // SAME physical device enumerates once per type with an identical name.
        // Tag the label with the driver type so the picker shows
        // "Focusrite (ASIO)" vs "Focusrite (Windows Audio)" and consumers that
        // de-dupe by label stop collapsing the variants the user must choose
        // between. Suppressed when only one type has inputs (e.g. macOS Core
        // Audio) — there the suffix would be redundant noise.
        const typesWithInputs = typeList.filter(
            (t) => Array.isArray(t && t.inputs) && t.inputs.length > 0
        ).length;
        const showDriverType = typesWithInputs > 1;
        typeList.forEach((typeInfo) => {
            const typeName = typeInfo && typeInfo.name ? String(typeInfo.name) : '';
            const driverSuffix = (showDriverType && typeName) ? ` (${typeName})` : '';
            const inputs = Array.isArray(typeInfo && typeInfo.inputs) ? typeInfo.inputs : [];
            inputs.forEach((deviceName, index) => {
                const hasRealName = (typeof deviceName === 'string' && !!deviceName.trim());
                const realName = hasRealName
                    ? deviceName.trim()
                    : `Desktop input ${index + 1}`;
                // Identity in the key: a named device gets a STABLE name-encoded
                // key so selection survives device reorder/hotplug (encodeURIComponent
                // escapes ':' to %3A so it can't break the handler's parser). Only a
                // truly nameless input falls back to the positional index, where the
                // index is the only identity available. NOTE: selections persisted by
                // an older build use the legacy index key; the open handler still
                // resolves those positionally, but the picker now lists this device
                // under its name key, so a returning user re-picks once.
                const logicalSourceKey = hasRealName
                    ? inputSourceNameKey(typeName, realName)
                    : `desktop-audio:${safeKeyPart(typeName)}:input:${index}`;
                audioSession.registerInputSource({
                    sourceId: `audio_engine:${logicalSourceKey}`,
                    logicalSourceKey,
                    providerId: 'audio_engine',
                    ownerPluginId: 'audio_engine',
                    kind: 'instrument',
                    // Real OS device names go in `label`, which the audio-session
                    // sanitizer (_safeInputLabel) can redact for diagnostics /
                    // suspicious names. `labelPseudonym` is for already-safe
                    // pseudonyms and is returned UN-redacted, so putting a real
                    // name there would bypass redaction and leak PII (e.g.
                    // "Byron's AirPods"). Only the generic fallback is labelSafe.
                    label: realName + driverSuffix,
                    labelSafe: !hasRealName,
                    // Safe per-index fallback used when the audio-session
                    // sanitizer redacts a suspicious real name (e.g. one
                    // containing "Device" or 4+ digits), so redacted inputs stay
                    // distinguishable instead of collapsing to one generic label.
                    // Carries the driver suffix too, so a redacted device's
                    // ASIO/WASAPI variants don't both collapse to "Desktop input N".
                    pseudonym: `Desktop input ${index + 1}${driverSuffix}`,
                    diagnosticsPseudonym: `Desktop input ${index + 1}${driverSuffix}`,
                    availability: 'available',
                    sourceMode: 'native',
                    channelSummary: { channelCount: 2, channelShape: 'stereo', supports: ['mono', 'stereo'] },
                    operations: ['source.open', 'source.close'],
                    operationHandlers: {
                        'source.open': audioInputOpenHandler,
                        'source.close': audioInputCloseHandler,
                    },
                });
            });
        });
        if (typeof audioSession.recordBridgeHit === 'function') {
            audioSession.recordBridgeHit({
                domain: 'audio-input',
                bridgeId: 'audio-input.legacy-source',
                legacySurface: 'window.feedBackDesktop.audio',
                participantId: 'audio_engine',
                logicalSourceKey: currentAudioDeviceSnapshot().inputDevice ? 'desktop-audio:selected-input' : '',
                outcome: 'handled',
                status: 'native-provider',
            });
        }
    }

    function currentGainDb(which) {
        const slider = which === 'input' ? inputGainSlider : outputGainSlider;
        const value = Number(slider && slider.value);
        return Number.isFinite(value) ? Math.min(GAIN_SLIDER_DB_MAX, Math.max(GAIN_SLIDER_DB_MIN, value)) : 0;
    }

    function applyGainDb(which, db) {
        const clamped = Math.min(GAIN_SLIDER_DB_MAX, Math.max(GAIN_SLIDER_DB_MIN, Number(db)));
        const committed = Number.isFinite(clamped) ? parseFloat(clamped.toFixed(1)) : 0;
        const slider = which === 'input' ? inputGainSlider : outputGainSlider;
        const label = which === 'input' ? inputGainLabel : outputGainLabel;
        const engineTarget = which === 'input' ? 'input' : 'chain';
        if (slider) slider.value = committed;
        if (label) label.textContent = formatGainDbLabel(committed);
        api.setGain(engineTarget, dbToLinearGain(committed));
        return committed;
    }

    function registerAudioSessionMixParticipants() {
        const audioSession = window.slopsmith && window.slopsmith.audioSession;
        if (!audioSession || typeof audioSession.registerMixParticipant !== 'function') return;
        const entries = [
            { which: 'input', participantId: 'audio_engine.input_gain', label: 'Desktop Input', faderId: 'input-gain' },
            { which: 'chain', participantId: 'audio_engine.chain_gain', label: 'Desktop Chain', faderId: 'chain-gain' },
        ];
        for (const entry of entries) {
            audioSession.registerMixParticipant({
                participantId: entry.participantId,
                ownerPluginId: 'audio_engine',
                label: entry.label,
                kind: 'plugin',
                sourceMode: 'native',
                logicalFaderKey: `desktop-audio:${entry.faderId}`,
                operations: ['fader.get-value', 'fader.set-value'],
                availability: 'available',
                fader: {
                    id: entry.faderId,
                    label: entry.label,
                    unit: 'dB',
                    min: GAIN_SLIDER_DB_MIN,
                    max: GAIN_SLIDER_DB_MAX,
                    step: 0.1,
                    defaultValue: 0,
                    currentValue: currentGainDb(entry.which),
                },
                operationHandlers: {
                    'fader.get-value': () => currentGainDb(entry.which),
                    'fader.set-value': (value) => ({ committedValue: applyGainDb(entry.which, value) }),
                },
                version: 1,
            });
        }
    }

    function selectHasValue(select, value) {
        if (!select) return false;
        const s = String(value);
        return Array.from(select.options).some(opt => opt.value === s);
    }

    function setSelectValueIfPresent(select, value) {
        if (hasSettingValue(value) && selectHasValue(select, value)) {
            select.value = String(value);
            return true;
        }
        return false;
    }

    function replaceSelectOptions(select, choices, preferredValue) {
        if (!select) return;
        const previous = select.value;
        select.innerHTML = '';
        for (const choice of choices) {
            const opt = document.createElement('option');
            opt.value = String(choice.value);
            opt.textContent = choice.label;
            select.appendChild(opt);
        }
        if (!setSelectValueIfPresent(select, preferredValue)) {
            setSelectValueIfPresent(select, previous);
        }
    }

    function formatBufferOption(size, sampleRate) {
        const n = Number(size);
        const rate = Number(sampleRate) || 48000;
        const ms = rate > 0 ? (n / rate) * 1000 : 0;
        return `${n} samples (~${ms.toFixed(1)}ms)`;
    }

    function renderSampleRateOptions(sampleRates, preferredValue) {
        const values = (Array.isArray(sampleRates) && sampleRates.length > 0 ? sampleRates : [44100, 48000, 96000])
            .map(Number)
            .filter(Number.isFinite);
        const preferred = Number(preferredValue);
        const preferredAvailable = Number.isFinite(preferred) && values.includes(preferred);
        const unique = Array.from(new Set(values)).sort((a, b) => a - b);
        replaceSelectOptions(
            sampleRateSelect,
            unique.map(rate => ({ value: rate, label: `${rate} Hz` })),
            preferredAvailable ? preferredValue : null
        );
    }

    function renderBufferSizeOptions(bufferSizes, preferredValue) {
        const rate = Number(sampleRateSelect?.value) || 48000;
        const values = (Array.isArray(bufferSizes) && bufferSizes.length > 0 ? bufferSizes : [64, 128, 256, 512, 1024])
            .map(Number)
            .filter(Number.isFinite);
        const preferred = Number(preferredValue);
        const preferredAvailable = Number.isFinite(preferred) && values.includes(preferred);
        const unique = Array.from(new Set(values)).sort((a, b) => a - b);
        replaceSelectOptions(
            bufferSizeSelect,
            unique.map(size => ({ value: size, label: formatBufferOption(size, rate) })),
            preferredAvailable ? preferredValue : null
        );
    }

    function renderInputChannelOptions(inputChannels, preferredValue) {
        const current = hasSettingValue(inputChannelSelect.value) ? inputChannelSelect.value : '-1';
        const names = Array.isArray(inputChannels) ? inputChannels.map(String) : [];
        const count = names.length > 0 ? names.length : 2;
        const preferred = hasSettingValue(preferredValue) ? String(preferredValue) : current;
        const preferredIndex = Number(preferred);
        const preferredAvailable = preferredIndex === -1
            || (Number.isInteger(preferredIndex) && preferredIndex >= 0 && preferredIndex < count);
        const currentIndex = Number(current);
        const currentAvailable = currentIndex === -1
            || (Number.isInteger(currentIndex) && currentIndex >= 0 && currentIndex < count);
        const choices = [{ value: -1, label: count > 1 ? 'Default pair (Mono Mix)' : 'Default input' }];

        for (let i = 0; i < count; i++) {
            const name = names[i]?.trim();
            const channelNumber = i + 1;
            choices.push({
                value: i,
                label: name ? `${name} (Input ${channelNumber}, Ch ${channelNumber})` : `Input ${channelNumber} (Ch ${channelNumber})`,
            });
        }

        replaceSelectOptions(inputChannelSelect, choices, preferredAvailable ? preferred : (currentAvailable ? current : '-1'));
    }


    async function refreshDeviceOptions(preferred = {}) {
        const requestId = ++latestDeviceOptionsRequest;
        if (!api || typeof api.probeDeviceOptions !== 'function') {
            renderInputChannelOptions([], preferred.inputChannel);
            renderSampleRateOptions([], preferred.sampleRate);
            renderBufferSizeOptions([], preferred.bufferSize);
            return null;
        }

        const requestedInputType = deviceTypeSelect.value;
        const requestedOutputType = outputDeviceTypeSelect?.value || requestedInputType;
        const requestedInput = inputDeviceSelect.value;
        const requestedOutput = outputDeviceSelect.value;

        let options = null;
        try {
            options = await api.probeDeviceOptions(
                requestedInputType,
                requestedInput,
                requestedOutputType,
                requestedOutput,
            );
        } catch (e) {
            console.warn('[audio-engine] Failed to probe device options:', e);
        }

        if (requestId !== latestDeviceOptionsRequest
            || deviceTypeSelect.value !== requestedInputType
            || (outputDeviceTypeSelect && outputDeviceTypeSelect.value !== requestedOutputType)
            || inputDeviceSelect.value !== requestedInput
            || outputDeviceSelect.value !== requestedOutput) {
            return null;
        }

        // Fail closed: require the probe to explicitly affirm compatibility.
        // Missing options, missing `compatible` field, and `compatible: false`
        // all leave Apply disabled — we only enable when the native side
        // says `compatible: true`.
        const compatible = options != null && options.compatible === true;
        if (srMismatchWarning) {
            // `compatible: false` can come from non-SR causes (addon
            // unavailable, device type missing, probe failure). Surface
            // options.error when present so the user sees the actual
            // reason instead of the generic SR-mismatch copy.
            srMismatchWarning.classList.toggle('hidden', compatible);
            const errMsg = (typeof options?.error === 'string' && options.error.length > 0)
                ? options.error
                : '';
            // Distinguish probe-failure ("options is null") from probe-
            // returned-incompatible — falling back to the SR-mismatch
            // copy on a thrown probe would be misleading when the actual
            // issue is an IPC failure, a missing addon, or the native
            // probeDeviceOptions throwing.
            let banner;
            if (compatible) {
                banner = '';
            } else if (options == null) {
                banner = 'Failed to probe device compatibility — Apply is disabled until a usable config is selected.';
            } else if (errMsg) {
                banner = errMsg;
            } else {
                banner = "Input and output devices don't share a compatible sample rate. Pick devices that both support the same rate (typical: 48000 Hz) or use the same device for both directions.";
            }
            srMismatchWarning.textContent = banner;
        }
        if (applyDeviceBtn) {
            applyDeviceBtn.disabled = !compatible;
        }

        renderSampleRateOptions(options?.sampleRates, preferred.sampleRate);
        renderBufferSizeOptions(options?.bufferSizes, preferred.bufferSize);
        renderInputChannelOptions(options?.inputChannels, preferred.inputChannel);
        return options;
    }

    // ── Noise gate (AmpliTube-style: threshold, release ms, depth dB → native setNoiseGate) ──
    const AE_NOISE_GATE_THRESHOLD_MIN = -96;
    const AE_NOISE_GATE_THRESHOLD_MAX = 0;
    const AE_NOISE_GATE_THRESHOLD_DEFAULT = -60;
    const AE_NOISE_GATE_RELEASE_MIN = 5;
    const AE_NOISE_GATE_RELEASE_MAX = 2000;
    const AE_NOISE_GATE_RELEASE_DEFAULT = 100;
    const AE_NOISE_GATE_DEPTH_MIN = -100;
    const AE_NOISE_GATE_DEPTH_MAX = 0;
    const AE_NOISE_GATE_DEPTH_DEFAULT = -60;

    function aeClampNoiseGateThresholdDb(db) {
        const x = Number(db);
        const v = Number.isFinite(x) ? x : AE_NOISE_GATE_THRESHOLD_DEFAULT;
        return Math.min(AE_NOISE_GATE_THRESHOLD_MAX, Math.max(AE_NOISE_GATE_THRESHOLD_MIN, v));
    }

    function aeClampNoiseGateReleaseMs(ms) {
        const x = Number(ms);
        const v = Number.isFinite(x) ? x : AE_NOISE_GATE_RELEASE_DEFAULT;
        const stepped = Math.round(v / 5) * 5;
        return Math.min(AE_NOISE_GATE_RELEASE_MAX, Math.max(AE_NOISE_GATE_RELEASE_MIN, stepped));
    }

    function aeClampNoiseGateDepthDb(db) {
        const x = Number(db);
        const v = Number.isFinite(x) ? x : AE_NOISE_GATE_DEPTH_DEFAULT;
        return Math.min(AE_NOISE_GATE_DEPTH_MAX, Math.max(AE_NOISE_GATE_DEPTH_MIN, v));
    }

    function aeSyncNoiseGateThresholdLabel() {
        if (!noiseGateThresholdLabel || !noiseGateThresholdSlider) return;
        const db = parseFloat(noiseGateThresholdSlider.value);
        noiseGateThresholdLabel.textContent = (Number.isFinite(db) ? db.toFixed(0) : String(AE_NOISE_GATE_THRESHOLD_DEFAULT)) + ' dB';
    }

    function aeSyncNoiseGateReleaseLabel() {
        if (!noiseGateReleaseLabel || !noiseGateReleaseSlider) return;
        const ms = parseFloat(noiseGateReleaseSlider.value);
        noiseGateReleaseLabel.textContent = (Number.isFinite(ms) ? String(Math.round(ms)) : String(AE_NOISE_GATE_RELEASE_DEFAULT)) + ' ms';
    }

    function aeSyncNoiseGateDepthLabel() {
        if (!noiseGateDepthLabel || !noiseGateDepthSlider) return;
        const db = parseFloat(noiseGateDepthSlider.value);
        noiseGateDepthLabel.textContent = (Number.isFinite(db) ? db.toFixed(0) : String(AE_NOISE_GATE_DEPTH_DEFAULT)) + ' dB';
    }

    function aeSyncNoiseGatePanelVisibility() {
        if (!noiseGateThresholdWrap || !noiseGateEnable) return;
        noiseGateThresholdWrap.style.display = noiseGateEnable.checked ? '' : 'none';
    }

    /** Preset serialization — stored next to inputGain/outputGain on each chain preset. */
    function captureCurrentNoiseGateState() {
        return {
            enabled: !!noiseGateEnable?.checked,
            thresholdDb: aeClampNoiseGateThresholdDb(
                parseFloat(noiseGateThresholdSlider?.value ?? String(AE_NOISE_GATE_THRESHOLD_DEFAULT))
            ),
            releaseMs: aeClampNoiseGateReleaseMs(
                parseFloat(noiseGateReleaseSlider?.value ?? String(AE_NOISE_GATE_RELEASE_DEFAULT))
            ),
            depthDb: aeClampNoiseGateDepthDb(
                parseFloat(noiseGateDepthSlider?.value ?? String(AE_NOISE_GATE_DEPTH_DEFAULT))
            ),
        };
    }

    /** Restore gate UI + engine from preset; older presets without `noiseGate` use defaults. */
    function applyPresetNoiseGate(preset) {
        const ng = preset && typeof preset.noiseGate === 'object' && preset.noiseGate !== null
            ? preset.noiseGate
            : null;
        const defaults = {
            enabled: false,
            thresholdDb: AE_NOISE_GATE_THRESHOLD_DEFAULT,
            releaseMs: AE_NOISE_GATE_RELEASE_DEFAULT,
            depthDb: AE_NOISE_GATE_DEPTH_DEFAULT,
        };
        const enabled = ng && typeof ng.enabled === 'boolean' ? ng.enabled : defaults.enabled;
        let thresholdDb = defaults.thresholdDb;
        let releaseMs = defaults.releaseMs;
        let depthDb = defaults.depthDb;
        if (ng) {
            const t = Number(ng.thresholdDb);
            if (Number.isFinite(t)) thresholdDb = aeClampNoiseGateThresholdDb(t);
            const r = Number(ng.releaseMs);
            if (Number.isFinite(r)) releaseMs = aeClampNoiseGateReleaseMs(r);
            const d = Number(ng.depthDb);
            if (Number.isFinite(d)) depthDb = aeClampNoiseGateDepthDb(d);
        }
        if (noiseGateEnable) noiseGateEnable.checked = enabled;
        if (noiseGateThresholdSlider) noiseGateThresholdSlider.value = String(thresholdDb);
        if (noiseGateReleaseSlider) noiseGateReleaseSlider.value = String(releaseMs);
        if (noiseGateDepthSlider) noiseGateDepthSlider.value = String(depthDb);
        aeSyncNoiseGateThresholdLabel();
        aeSyncNoiseGateReleaseLabel();
        aeSyncNoiseGateDepthLabel();
        aeSyncNoiseGatePanelVisibility();
        aeApplyNoiseGateToEngine();
    }

    function aeInitNoiseGateUi() {
        if (noiseGateEnable) noiseGateEnable.checked = false;
        // Slider defaults match screen.html; no global localStorage — restored per preset via applyPresetNoiseGate.
        if (noiseGateThresholdSlider) noiseGateThresholdSlider.value = String(AE_NOISE_GATE_THRESHOLD_DEFAULT);
        if (noiseGateReleaseSlider) noiseGateReleaseSlider.value = String(AE_NOISE_GATE_RELEASE_DEFAULT);
        if (noiseGateDepthSlider) noiseGateDepthSlider.value = String(AE_NOISE_GATE_DEPTH_DEFAULT);
        aeSyncNoiseGateThresholdLabel();
        aeSyncNoiseGateReleaseLabel();
        aeSyncNoiseGateDepthLabel();
        aeSyncNoiseGatePanelVisibility();
    }

    function aeApplyNoiseGateToEngine() {
        const bridge = window.feedBackDesktop?.audio;
        if (!bridge || typeof bridge.setNoiseGate !== 'function') {
            if (bridge && !window._aeNoiseGateBridgeWarned) {
                window._aeNoiseGateBridgeWarned = true;
                console.warn('[audio-engine] audio.setNoiseGate is not available — wire the native engine to enable processing.');
            }
            return;
        }
        const thresholdDb = aeClampNoiseGateThresholdDb(
            parseFloat(noiseGateThresholdSlider?.value ?? String(AE_NOISE_GATE_THRESHOLD_DEFAULT))
        );
        const releaseMs = aeClampNoiseGateReleaseMs(
            parseFloat(noiseGateReleaseSlider?.value ?? String(AE_NOISE_GATE_RELEASE_DEFAULT))
        );
        const depthDb = aeClampNoiseGateDepthDb(
            parseFloat(noiseGateDepthSlider?.value ?? String(AE_NOISE_GATE_DEPTH_DEFAULT))
        );
        bridge.setNoiseGate({
            enabled: !!noiseGateEnable?.checked,
            thresholdDb,
            releaseMs,
            depthDb,
        });
    }

    // ── Tone Polish (fixed 3-band mastering EQ on the guitar bus) ──
    // Single on/off toggle; defaults on. Saved per chain preset so older presets
    // without `tonePolish` fall back to the default-on behaviour.
    const AE_TONE_POLISH_DEFAULT_ENABLED = true;

    function captureCurrentTonePolishState() {
        // Fall back to the design default when the element is missing (DOM
        // mismatch / server render) so a preset save never persists
        // { enabled: false } due to a null checkbox rather than user intent.
        return { enabled: tonePolishEnable ? !!tonePolishEnable.checked : AE_TONE_POLISH_DEFAULT_ENABLED };
    }

    function applyPresetTonePolish(preset) {
        const tp = preset && typeof preset.tonePolish === 'object' && preset.tonePolish !== null
            ? preset.tonePolish
            : null;
        const enabled = tp && typeof tp.enabled === 'boolean'
            ? tp.enabled
            : AE_TONE_POLISH_DEFAULT_ENABLED;
        if (tonePolishEnable) tonePolishEnable.checked = enabled;
        aeApplyTonePolishToEngine();
    }

    function aeInitTonePolishUi() {
        if (tonePolishEnable) tonePolishEnable.checked = AE_TONE_POLISH_DEFAULT_ENABLED;
    }

    function aeApplyTonePolishToEngine() {
        const bridge = window.feedBackDesktop?.audio;
        if (!bridge || typeof bridge.setTonePolish !== 'function') {
            if (bridge && !window._aeTonePolishBridgeWarned) {
                window._aeTonePolishBridgeWarned = true;
                console.warn('[audio-engine] audio.setTonePolish is not available — rebuild the native engine.');
            }
            return;
        }
        bridge.setTonePolish({ enabled: tonePolishEnable ? !!tonePolishEnable.checked : AE_TONE_POLISH_DEFAULT_ENABLED });
    }

    // ── Init ──────────────────────────────────────────────────────────────────
    async function init() {
        const available = await api.isAvailable();
        if (!available) {
            statusText.textContent = 'Audio engine not loaded (build with npm run build:audio)';
            return;
        }

        statusDot.className = 'w-3 h-3 rounded-full bg-yellow-500';
        statusText.textContent = 'Audio engine ready — not started';
        toggleBtn.disabled = false;

        await loadDeviceTypes();
        await refreshChain();
        api.loadPluginList();
        aeInitNoiseGateUi();
        aeInitTonePolishUi();
        setupEvents();
        startMetering();

        const saved = await loadDeviceSettings();
        if (saved) {
            const savedInputType  = saved.inputType  || saved.type || '';
            const savedOutputType = saved.outputType || saved.type || savedInputType;
            if (savedInputType && selectHasValue(deviceTypeSelect, savedInputType)) {
                deviceTypeSelect.value = savedInputType;
                const inputTypeInfo = currentDeviceTypes.find(t => t.name === savedInputType);
                if (inputTypeInfo) updateInputDeviceDropdown(inputTypeInfo);
            }
            if (savedOutputType && outputDeviceTypeSelect
                && selectHasValue(outputDeviceTypeSelect, savedOutputType)) {
                outputDeviceTypeSelect.value = savedOutputType;
                const outputTypeInfo = currentDeviceTypes.find(t => t.name === savedOutputType);
                if (outputTypeInfo) updateOutputDeviceDropdown(outputTypeInfo);
            }
            if ('input' in saved && selectHasValue(inputDeviceSelect, saved.input)) inputDeviceSelect.value = String(saved.input);
            if ('output' in saved && selectHasValue(outputDeviceSelect, saved.output)) outputDeviceSelect.value = String(saved.output);
            const probedOptions = await refreshDeviceOptions({
                sampleRate: saved.sampleRate,
                bufferSize: saved.bufferSize,
                inputChannel: saved.inputChannel,
            });
            setSelectValueIfPresent(sampleRateSelect, saved.sampleRate);
            setSelectValueIfPresent(bufferSizeSelect, saved.bufferSize);
            setSelectValueIfPresent(inputChannelSelect, saved.inputChannel);
            if (saved.monitorMute !== undefined) {
                monitorMuteCheckbox.checked = saved.monitorMute;
                // Push to the engine immediately so the native state matches the
                // UI even when the device probe below fails (incompatible saved
                // config). Otherwise the AudioEngine stays at its `monitorMuted{true}`
                // default while the checkbox says false → UI lies.
                try { await api.setMonitorMute(saved.monitorMute); }
                catch (e) { console.warn('[audio-engine] setMonitorMute restore failed:', e); }
            }
            if (saved.monitorKill !== undefined) {
                monitorKillCheckbox.checked = saved.monitorKill;
                // Push immediately too — same reason as monitorMute above; the
                // native default is monitorKill{false}, so a saved-true must be
                // applied even if the device probe below fails.
                try { await api.setMonitorKill?.(saved.monitorKill); }
                catch (e) { console.warn('[audio-engine] setMonitorKill restore failed:', e); }
            }
            if (dropTuneRefretSelect) {
                // dropTuneRefretMode since 3-way; before: a boolean (on = auto).
                if (VT_REFRET_MODES.includes(saved.dropTuneRefretMode)) dropTuneRefretSelect.value = saved.dropTuneRefretMode;
                else if (typeof saved.dropTuneRefret === 'boolean') dropTuneRefretSelect.value = saved.dropTuneRefret ? 'auto' : 'off';
            }
            if (songOutputCheckbox && typeof saved.songFollowsOutput === 'boolean') {
                songOutputCheckbox.checked = saved.songFollowsOutput;
            }
            // The song can follow the saved output even before Apply runs.
            void songOutputApply(saved.output);
            if (dropTuneSelect && (saved.dropTuneAuto === true || saved.dropTuneSemitones !== undefined)) {
                if (saved.dropTuneAuto === true) {
                    dropTuneSelect.value = 'auto';
                } else {
                    dropTuneSelect.value = String(saved.dropTuneSemitones);
                    if (dropTuneSelect.value !== String(saved.dropTuneSemitones)) dropTuneSelect.value = '0';
                }
                // Push immediately, like monitorKill: the native default is off.
                try { await applyDropTuneSetting(); }
                catch (e) { console.warn('[audio-engine] Magic Retune restore failed:', e); }
            }

            // Respect refreshDeviceOptions's fail-closed verdict: if the
            // probe didn't explicitly confirm compatible=true, skip the
            // auto-apply block but DO NOT return from init() — the user's
            // preset / chain / FX state should still restore so they can
            // fix device selection manually without losing the rest of
            // their setup (common case: unplugged interface at startup).
            const probedCompatible = probedOptions != null && probedOptions.compatible === true;
            if (!probedCompatible) {
                statusText.textContent = (probedOptions && typeof probedOptions.error === 'string' && probedOptions.error)
                    ? `Saved device config not compatible: ${probedOptions.error}`
                    : 'Saved device config not compatible';
                statusDot.className = 'w-3 h-3 rounded-full bg-red-500';
            } else {
                const result = await api.setDevice({
                    inputType: deviceTypeSelect.value,
                    inputDevice: inputDeviceSelect.value,
                    outputType: outputDeviceTypeSelect?.value || deviceTypeSelect.value,
                    outputDevice: outputDeviceSelect.value,
                    sampleRate: parseFloat(sampleRateSelect.value || '48000'),
                    bufferSize: parseInt(bufferSizeSelect.value || '256'),
                });
                const ok = typeof result === 'boolean' ? result : !!result?.ok;
                if (ok) {
                    const inputChannel = parseInt(inputChannelSelect.value);
                    if (Number.isFinite(inputChannel)) await api.setInputChannel(inputChannel);
                    await api.startAudio();
                    audioRunning = true;
                    toggleBtn.textContent = 'Stop';
                    statusDot.className = 'w-3 h-3 rounded-full bg-emerald-500';
                    const modeLabel = (typeof result === 'object' && result?.duplex === false)
                        ? ' (split mode)' : '';
                    statusText.textContent = 'Audio running' + modeLabel;
                    aeApplyNoiseGateToEngine();
                    rememberAppliedDeviceSettings();
                    aeApplyTonePolishToEngine();
                    // Converge a stale capability-side selection to the saved
                    // device on startup too — not just on a manual re-apply.
                    syncSelectedInputSource(deviceTypeSelect.value, inputDeviceSelect.value);
                }
            }
        }

        // Amp-sim opt-in gate (feedBack-desktop#46). Only auto-load a tone chain
        // for monitoring when the user opted into in-app amp sims. Default OFF
        // ("own-rig first") so players monitoring through their own external amp/
        // rig get clean, silent monitoring and never the idle distorted buzz. The
        // preference lives in core /api/settings (set during onboarding and via
        // the "Use in-app amp sims" toggle below); a missing key or failed read is
        // treated as OFF so a flaky backend can't resurrect the buzz.
        const _ampSimsEnabled = await aeUseAmpSims();
        ampSimsCheckbox.checked = _ampSimsEnabled;

        // Auto-load must only ever seed an EMPTY engine. The native chain lives
        // in the Electron main process and survives renderer reloads, screen.js
        // re-evaluations (host re-hydration after a backend restart), and
        // splitscreen pop-out windows — while init() runs once per evaluation.
        // The saved chain in localStorage mirrors the live chain, so restoring
        // it on top of the surviving chain exactly duplicates every stage (two
        // amp stages in series = the tester "chain duplicated after leaving the
        // Audio menu" / "gain blown out" reports).
        let _chainAlreadyLive = false;
        try {
            const _existing = await api.getChainState();
            _chainAlreadyLive = Array.isArray(_existing) && _existing.length > 0;
        } catch (_) { /* probe failed — treat as empty (cold-start behavior) */ }

        // Try the default preset first; only restore the saved chain if no default preset is
        // configured or the preset load fails (corrupted blob, missing VST, etc.). This avoids
        // redundant native load/unload when the preset immediately replaces the chain, while
        // ensuring a valid chain is always available as a fallback.
        let _defaultLoaded = false;
        if (_chainAlreadyLive) {
            console.info('[audio-engine] Engine already has a live chain — skipping auto-load (re-evaluation guard).');
        } else if (_ampSimsEnabled) {
            try {
                _defaultLoaded = await loadDefaultPreset('app-init');
            } catch (e) {
                console.error('[audio-engine] Default preset load threw at init; falling back to saved chain:', e);
            }
        } else {
            console.info('[audio-engine] Amp sims opt-out — skipping saved tone-chain restore (own-rig monitoring).');
        }
        if (!_chainAlreadyLive && _ampSimsEnabled && !_defaultLoaded) {
            await aeRestoreSavedChain();
        }

        aeApplyNoiseGateToEngine();
        aeApplyTonePolishToEngine();
    }

    // Read the core "use in-app amp sims" preference (feedBack-desktop#46).
    // Default OFF — a missing key or any read failure is treated as opt-OUT so a
    // flaky/late backend never resurrects the idle amp-sim buzz for own-rig users.
    async function aeUseAmpSims() {
        try {
            const r = await fetch('/api/settings');
            if (!r.ok) return false;
            const s = await r.json();
            return !!(s && s.use_amp_sims === true);
        } catch (e) {
            console.warn('[audio-engine] use_amp_sims read failed; assuming opt-out:', e);
            return false;
        }
    }

    // Restore the persisted signal chain (VST/NAM/IR) into the engine. Shared by
    // app init (when amp sims are opted in) and the live "Use in-app amp sims"
    // opt-in toggle. Each item failure is contained so one bad plugin can't abort
    // the rest of the chain.
    async function aeRestoreSavedChain() {
        let savedChain;
        try {
            savedChain = JSON.parse(localStorage.getItem('slopsmith-signal-chain') || '[]');
            if (!Array.isArray(savedChain)) savedChain = [];
        } catch (e) {
            console.warn('[audio-engine] Corrupted slopsmith-signal-chain; starting empty:', e);
            savedChain = [];
        }
        // Drop Rig Builder stages from legacy saves. Before
        // saveChainStateFromChain learned to filter Rig-Builder-owned stages, a
        // user chain action taken while Rig Builder's default tone was live
        // persisted its stages (amp, unit-impulse trim IR, Final Leveler) into
        // the saved chain; restoring those as plain processors resurrects a
        // tone this panel never built. Rewrite the cleaned list back so the
        // save self-heals.
        const _cleaned = savedChain.filter((item) => !aeIsRigBuilderStage(item));
        if (_cleaned.length !== savedChain.length) {
            console.info('[audio-engine] Dropped', savedChain.length - _cleaned.length,
                'Rig Builder stage(s) from the saved chain.');
            try { localStorage.setItem('slopsmith-signal-chain', JSON.stringify(_cleaned)); } catch (_) {}
            savedChain = _cleaned;
        }
        for (const item of savedChain) {
            try {
                if (item.type === 'VST' && item.path) {
                    await api.loadVST(item.path);
                } else if (item.type === 'NAM' && item.path) {
                    await api.loadNAMModel(item.path);
                } else if (item.type === 'IR' && item.path) {
                    await api.loadIR(item.path);
                }
            } catch (e) {
                console.error('[audio-engine] Failed to restore chain item:', item, e);
            }
        }
        if (savedChain.length > 0) await refreshChain();
    }

    // A chain stage that belongs to Rig Builder's tone (amp / pedals / racks /
    // unit-impulse trim IR / master pre-post / the RB Final Leveler), NOT
    // something the user added by hand here in the Audio menu. Rig Builder's
    // preloader is always on and loads its whole tone into the SHARED engine
    // chain; without this guard, "Save Current Chain" (and the auto-persist)
    // captured the live engine via getChainState()/savePreset() and baked
    // those stages into the user's manual chain — so on reload the user's own
    // signal chain sprouted a full Rig Builder amp/pedal/rack rig they never
    // added.
    function aeIsRigBuilderStage(s) {
        if (!s) return false;
        const path = String(s.path || s.file || '');
        if (/[\\/]rig_builder[\\/]/i.test(path)) return true;   // bundled RB amp/pedal/rack/leveler VST3
        const name = String(s.name || '');
        // Leveler + the 1-sample unit-impulse trim IR match by name or path so
        // copies living outside the plugin dir are still recognized.
        if (/RB Final Leveler|_rb_unit_impulse/i.test(name)
            || /RB Final Leveler|_rb_unit_impulse/i.test(path)) return true;
        const gear = String(s.rs_gear || s.rsGear || '');
        if (gear.indexOf('__rb') === 0) return true;            // __rb_final_leveler__ / master sentinels
        const slot = String(s.slot || '');
        if (slot === 'master_pre' || slot === 'master_post') return true;
        return false;
    }

    // Strip Rig Builder's stages out of the engine's native preset blob so a
    // saved manual preset only carries the user's own processors (with their VST
    // param state). The blob is JSON with a `chain` array; a user's manual chain
    // is flat (no positional cross-refs) so filtering it is safe.
    function aeStripRigBuilderFromNativePreset(nativePreset) {
        try {
            const isStr = typeof nativePreset === 'string';
            const obj = isStr ? JSON.parse(nativePreset) : nativePreset;
            if (obj && Array.isArray(obj.chain)) {
                obj.chain = obj.chain.filter(s => !aeIsRigBuilderStage(s));
            }
            return isStr ? JSON.stringify(obj) : obj;
        } catch (_) {
            return nativePreset;   // unparseable — leave untouched
        }
    }

    function saveChainStateFromChain(chain) {
        // Persist only the USER's stages. Rig Builder reloads its default tone
        // into the engine on its own schedule (song stop, screen leave), so it
        // is routinely the ambient live chain while the user is in this panel;
        // snapshotting its stages would make the saved chain resurrect Rig
        // Builder's tone on the next restore. Filtering (rather than skipping
        // the save entirely) still captures processors the user stacked on top
        // of a live Rig Builder tone — e.g. "add NAM while RB's amp is loaded"
        // persists just the NAM.
        const typeMap = { 0: 'VST', 1: 'NAM', 2: 'IR' };
        const items = chain
            .filter(s => (s.type === 0 || s.type === 1 || s.type === 2) && !aeIsRigBuilderStage(s))
            .map(s => ({
                type: typeMap[s.type] || 'VST',
                path: s.path || '',
                name: s.name || '',
            }));
        try { localStorage.setItem('slopsmith-signal-chain', JSON.stringify(items)); } catch (_) {}
    }

    function saveChainState() {
        api.getChainState().then(saveChainStateFromChain).catch(() => {});
    }

    function captureCurrentGainLevels() {
        const inDb = parseFloat(inputGainSlider?.value ?? '0');
        const outDb = parseFloat(outputGainSlider?.value ?? '0');
        return {
            inputGain: dbToLinearGain(inDb),
            outputGain: dbToLinearGain(outDb),
        };
    }

    function applyPresetGainLevels(preset) {
        const inputLin = Number.isFinite(Number(preset?.inputGain)) ? Number(preset.inputGain) : 1;
        const outputLin = Number.isFinite(Number(preset?.outputGain)) ? Number(preset.outputGain) : 1;

        const inDb = linearGainToDb(inputLin);
        const outDb = linearGainToDb(outputLin);

        // Round to 0.1 dB before updating the UI and engine so they always agree.
        const inDbR = parseFloat(inDb.toFixed(1));
        const outDbR = parseFloat(outDb.toFixed(1));
        if (inputGainSlider) inputGainSlider.value = inDbR;
        if (outputGainSlider) outputGainSlider.value = outDbR;
        if (inputGainLabel) inputGainLabel.textContent = formatGainDbLabel(inDbR);
        if (outputGainLabel) outputGainLabel.textContent = formatGainDbLabel(outDbR);

        // Round-trip through the clamped dB value so the engine sees the same gain
        // the slider shows — prevents out-of-range preset values from bypassing the
        // [-60, +12] dB clamp applied by linearGainToDb/dbToLinearGain.
        // Output gain routes to 'chain' (guitar-only, applied before the
        // backing track is mixed) so a tone-preset switch changes the amp
        // level without moving the song volume.
        api.setGain('input', dbToLinearGain(inDbR));
        api.setGain('chain', dbToLinearGain(outDbR));
    }

    // ── Device Types ──────────────────────────────────────────────────────────
    async function loadDeviceTypes() {
        currentDeviceTypes = await api.getDeviceTypes();
        deviceTypeSelect.innerHTML = '';
        if (outputDeviceTypeSelect) outputDeviceTypeSelect.innerHTML = '';

        for (const type of currentDeviceTypes) {
            const opt = document.createElement('option');
            opt.value = type.name;
            opt.textContent = type.name;
            deviceTypeSelect.appendChild(opt);

            if (outputDeviceTypeSelect) {
                const outOpt = document.createElement('option');
                outOpt.value = type.name;
                outOpt.textContent = type.name;
                outputDeviceTypeSelect.appendChild(outOpt);
            }
        }

        if (currentDeviceTypes.length > 0) {
            updateDeviceDropdowns(currentDeviceTypes[0]);
        }

        const current = await api.getCurrentDevice();
        if (current) {
            const inputType = current.inputType || current.type;
            const outputType = current.outputType || current.type || inputType;
            if (inputType) {
                deviceTypeSelect.value = inputType;
                const inputTypeInfo = currentDeviceTypes.find(t => t.name === inputType);
                if (inputTypeInfo) updateInputDeviceDropdown(inputTypeInfo);
            }
            if (outputType && outputDeviceTypeSelect) {
                outputDeviceTypeSelect.value = outputType;
                const outputTypeInfo = currentDeviceTypes.find(t => t.name === outputType);
                if (outputTypeInfo) updateOutputDeviceDropdown(outputTypeInfo);
            }
            if (current.input) inputDeviceSelect.value = current.input;
            if (current.output) outputDeviceSelect.value = current.output;
        }

        await refreshDeviceOptions();
        registerAudioSessionInputSources();
        registerAudioSessionMixParticipants();

        // Streamer mix output section (PR1) — wires after device types are known.
        setupStreaming();
    }

    function updateInputDeviceDropdown(typeInfo) {
        inputDeviceSelect.innerHTML = '<option value="">Default</option>';
        for (const name of typeInfo.inputs) {
            const opt = document.createElement('option');
            opt.value = name;
            opt.textContent = name;
            inputDeviceSelect.appendChild(opt);
        }
    }

    function updateOutputDeviceDropdown(typeInfo) {
        outputDeviceSelect.innerHTML = '<option value="">Default</option>';
        for (const name of typeInfo.outputs) {
            const opt = document.createElement('option');
            opt.value = name;
            opt.textContent = name;
            outputDeviceSelect.appendChild(opt);
        }
    }

    function updateDeviceDropdowns(typeInfo) {
        updateInputDeviceDropdown(typeInfo);
        updateOutputDeviceDropdown(typeInfo);
    }

    // ── Streaming & Extra Outputs (PR1) ────────────────────────────────────────
    // Wires the stream-output section: a second output device carrying a game ±
    // guitar submix for OBS/Discord capture. Persists to localStorage. Desktop-only
    // — without the native bridge methods the section disables itself.
    function setupStreaming() {
        const enable = $('ae-stream-enable');
        const config = $('ae-stream-config');
        const typeSel = $('ae-stream-type');
        const devSel = $('ae-stream-device');
        const gameCb = $('ae-stream-game');
        const guitarCb = $('ae-stream-guitar');
        const gain = $('ae-stream-gain');
        const gainLabel = $('ae-stream-gain-label');
        const statusEl = $('ae-stream-status');
        streamMeterEl = $('ae-stream-meter');
        if (!enable || !config || !typeSel || !devSel) return;
        if (!api || typeof api.setStreamOutputDevice !== 'function') {
            enable.disabled = true; // no native stream support in this build
            if (statusEl) statusEl.textContent = 'Not available in this build.';
            return;
        }

        const LS = 'ae.stream';
        const load = () => { try { return JSON.parse(localStorage.getItem(LS) || '{}'); } catch (_) { return {}; } };
        const save = () => { try { localStorage.setItem(LS, JSON.stringify(st)); } catch (_) {} };
        const st = load();

        const populateTypes = () => {
            typeSel.innerHTML = '';
            for (const t of currentDeviceTypes) {
                if (!t.outputs || t.outputs.length === 0) continue;
                const o = document.createElement('option');
                o.value = t.name; o.textContent = t.name;
                typeSel.appendChild(o);
            }
            if (st.type && selectHasValue(typeSel, st.type)) typeSel.value = st.type;
        };
        const populateDevices = () => {
            devSel.innerHTML = '<option value="">Default</option>';
            const t = currentDeviceTypes.find(x => x.name === typeSel.value);
            for (const name of (t && t.outputs ? t.outputs : [])) {
                const o = document.createElement('option');
                o.value = name; o.textContent = name;
                devSel.appendChild(o);
            }
            if (st.device && selectHasValue(devSel, st.device)) devSel.value = st.device;
        };
        const gainLinear = () => dbToLinearGain(parseFloat(gain.value));
        const refreshGainLabel = () => { gainLabel.textContent = parseFloat(gain.value).toFixed(1) + ' dB'; };
        const applyBus = () => { try { api.setStreamBus(gameCb.checked, guitarCb.checked, gainLinear()); } catch (_) {} };
        const applyDevice = async () => {
            if (!enable.checked) { try { await api.clearStreamOutput(); } catch (_) {} statusEl.textContent = ''; return; }
            statusEl.textContent = 'Opening stream output…';
            try {
                const err = await api.setStreamOutputDevice(typeSel.value, devSel.value);
                statusEl.textContent = err ? ('Error: ' + err)
                    : 'Stream output active — point OBS/Discord at this device.';
                if (!err) applyBus();
            } catch (e) { statusEl.textContent = 'Error: ' + (e && e.message ? e.message : String(e)); }
        };

        populateTypes();
        populateDevices();
        if (typeof st.game === 'boolean') gameCb.checked = st.game;
        if (typeof st.guitar === 'boolean') guitarCb.checked = st.guitar;
        if (typeof st.gain === 'number') gain.value = String(st.gain);
        refreshGainLabel();
        enable.checked = !!st.enabled;
        config.style.display = enable.checked ? '' : 'none';
        if (enable.checked) applyDevice();

        enable.addEventListener('change', () => {
            config.style.display = enable.checked ? '' : 'none';
            st.enabled = enable.checked; save(); applyDevice();
        });
        typeSel.addEventListener('change', () => { st.type = typeSel.value; save(); populateDevices(); applyDevice(); });
        devSel.addEventListener('change', () => { st.device = devSel.value; save(); applyDevice(); });
        gameCb.addEventListener('change', () => { st.game = gameCb.checked; save(); applyBus(); });
        guitarCb.addEventListener('change', () => { st.guitar = guitarCb.checked; save(); applyBus(); });
        gain.addEventListener('input', () => { refreshGainLabel(); st.gain = parseFloat(gain.value); save(); applyBus(); });
    }

    // ── Signal Chain ──────────────────────────────────────────────────────────
    async function refreshChain() {
        const container = chainContainer || $('ae-chain');
        if (!container) return null;
        const chain = await api.getChainState();
        container.innerHTML = '';

        // List only the user's own processors — Rig Builder's always-on tone is
        // loaded into the same engine chain but it isn't part of the manual chain
        // the user is building here (see aeIsRigBuilderStage). Rig Builder's
        // stages are audible though, so never hide them SILENTLY: a user hearing
        // an amp while this panel claims "No processors loaded" reads as a
        // phantom tone. Surface a count note instead; the stages themselves are
        // managed from the Rig Builder screen.
        const all = Array.isArray(chain) ? chain : [];
        const visible = all.filter(s => !aeIsRigBuilderStage(s));
        const rbCount = all.length - visible.length;
        const rbNote = rbCount > 0
            ? `<div class="text-xs text-amber-500/80 italic mt-1">+ ${rbCount} Rig Builder tone stage${rbCount === 1 ? '' : 's'} active (managed in Rig Builder)</div>`
            : '';

        if (visible.length === 0) {
            container.innerHTML = '<div class="text-sm text-slate-500 italic">No processors loaded — add a VST, NAM model, or cabinet IR</div>' + rbNote;
            return chain;
        }

        const typeNames = { 0: 'VST', 1: 'NAM', 2: 'IR' };
        const typeColors = { 0: 'purple', 1: 'orange', 2: 'cyan' };

        for (const slot of visible) {
            const color = typeColors[slot.type] || 'slate';
            const div = document.createElement('div');
            div.className = `flex items-center gap-3 p-3 rounded bg-slate-800/50 border border-${color}-500/30`;
            div.innerHTML = `
                <span class="text-xs font-medium px-2 py-0.5 rounded bg-${color}-500/20 text-${color}-400">
                    ${typeNames[slot.type] || '?'}
                </span>
                <span class="flex-1 text-sm ${slot.bypassed ? 'line-through text-slate-500' : 'text-slate-200'}">${slot.name}</span>
                ${slot.hasEditor ? `<button class="text-xs px-2 py-1 rounded bg-blue-600/50 hover:bg-blue-500"
                        onclick="_aeOpenEditor(${slot.id})">Edit</button>` : ''}
                <button class="text-xs px-2 py-1 rounded ${slot.bypassed ? 'bg-yellow-600' : 'bg-slate-600'} hover:opacity-80"
                        onclick="_aeToggleBypass(${slot.id}, ${!slot.bypassed})">
                    ${slot.bypassed ? 'Enable' : 'Bypass'}
                </button>
                <button class="text-xs px-2 py-1 rounded bg-red-600/50 hover:bg-red-500"
                        onclick="_aeRemoveSlot(${slot.id})">Remove</button>
            `;
            container.appendChild(div);
        }
        if (rbNote) {
            const note = document.createElement('div');
            note.innerHTML = rbNote;
            container.appendChild(note.firstChild);
        }
        return chain;
    }

    // Global functions for inline onclick handlers
    window._aeToggleBypass = async (slotId, bypassed) => {
        await api.setBypass(slotId, bypassed);
        await refreshChain();
    };

    window._aeRemoveSlot = async (slotId) => {
        await api.closePluginEditor(slotId);
        await api.removeProcessor(slotId);
        await refreshChain();
    };

    window._aeOpenEditor = async (slotId) => {
        const ok = await api.openPluginEditor(slotId);
        // A false return means the slot id went stale — the chain was rebuilt
        // (song stop/preset load clears + reloads, assigning new ids) while
        // this list stayed on screen with the old ids baked into its buttons.
        // Re-render so the buttons pick up the live ids instead of silently
        // doing nothing ("Edit no longer opens the VST window").
        if (ok === false) {
            console.warn('[audio-engine] openPluginEditor rejected slot', slotId, '— refreshing chain (stale slot id?)');
            await refreshChain();
        }
    };

    // ── VST Browser ───────────────────────────────────────────────────────────
    function renderVSTList(filter = '') {
        vstList.innerHTML = '';
        const filtered = filter
            ? knownPlugins.filter(p => (p.name + p.manufacturer + p.category).toLowerCase().includes(filter.toLowerCase()))
            : knownPlugins;

        if (filtered.length === 0) {
            vstList.innerHTML = '<div class="text-sm text-slate-500 italic">No plugins found</div>';
            return;
        }

        for (const plugin of filtered) {
            const div = document.createElement('div');
            div.className = 'flex items-center gap-3 p-2 rounded hover:bg-slate-700/50 cursor-pointer';
            div.innerHTML = `
                <div class="flex-1">
                    <div class="text-sm text-slate-200">${plugin.name}</div>
                    <div class="text-xs text-slate-400">${plugin.manufacturer} · ${plugin.format}</div>
                </div>
            `;
            div.addEventListener('click', async () => {
                const slotId = await api.loadVST(plugin.path);
                if (slotId >= 0) {
                    vstBrowser.classList.add('hidden');
                    await refreshChain();
                }
            });
            vstList.appendChild(div);
        }
    }

    // ── Metering ──────────────────────────────────────────────────────────────
    let meterPollInterval = null;

    // ── Engine load + Magic Retune delay ────────────────────────────────────
    // ES-PURE-BEGIN — pure helper, loaded by tests/engine-stats.test.js.
    // Display text for audio.getEngineStats() (null when the addon lacks it).
    // `recentPeak`: the worst load the caller saw over its last few polls (the
    // engine reports the worst block since the previous poll). Load is the
    // busier of the two device callbacks; the output one only runs in split mode.
    function engineStatsView(st, recentPeak) {
        // The separate figures (cpuNow, cpuPeak, peakFrac, delayMs, attackMs)
        // are for the large stats panel in the player.
        const view = { cpu: '', level: 'ok', delay: '', delayShort: '',
            cpuNow: '', cpuPeak: '', peakFrac: 0, delayMs: '', attackMs: '' };
        if (!st || !st.running) return view;
        const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
        const load = Math.max(num(st.inputLoad), num(st.outputLoad));
        const peak = Math.max(load, num(st.inputPeak), num(st.outputPeak), num(recentPeak));
        // One decimal below 10 %, so a light chain doesn't read as a flat 0 %.
        const pct = (v) => (v < 0.1 ? `${(v * 100).toFixed(1)}%` : `${Math.round(v * 100)}%`);
        view.cpuNow = pct(load);
        view.cpuPeak = pct(peak);
        view.peakFrac = Math.min(1, peak);
        view.cpu = `CPU ${view.cpuNow} · peak ${view.cpuPeak}`;
        view.level = peak >= 0.8 ? 'high' : peak >= 0.5 ? 'warn' : 'ok';
        const dt = st.dropTune || {};
        if (dt.shifting) {
            view.delayMs = num(dt.averageMs).toFixed(1);
            view.delayShort = `+${view.delayMs} ms`;
            view.delay = `Magic Retune ${view.delayShort}`;
            if (num(dt.plucks) > 0 && num(dt.attackMs) > 0) {
                view.attackMs = num(dt.attackMs).toFixed(1);
                view.delay += ` (attack ${view.attackMs} ms)`;
            }
        }
        return view;
    }
    // The player HUD line under the song's tuning: only when something needs
    // attention, so it stays clear of the chord names there. The CPU load once
    // it is high (peak 80 % or more), and the input-leak warning. The setting
    // and the delay are in the Magic Retune panel and the large stats panel.
    function engineHudText(view, leak) {
        const parts = [];
        if (view && view.cpu && view.level === 'high') parts.push(view.cpu);
        if (leak && leak.text) parts.push(leak.text);
        return parts.join(' · ');
    }
    // A warning when something besides the engine may be playing the raw,
    // unshifted input while Magic Retune is on: then every note sounds twice
    // (original + shifted). `nam`: NAM Tone runs its browser (WASM) amp on a
    // live input stream, so it certainly plays it; `streams`: live raw input
    // streams opened in the page by anything (a plugin may only analyse them).
    function vtInputLeakWarning(vtOn, nam, streams) {
        if (!vtOn) return { level: '', text: '' };
        if (nam) {
            return { level: 'high', text: '⚠ NAM Tone plays your input unshifted (browser mode): '
                + 'you hear every note twice. Settings → NAM Tone → Engine: Desktop Native, or turn NAM Tone off.' };
        }
        if (streams > 0) {
            return { level: 'warn', text: `⚠ ${streams} raw input stream${streams === 1 ? '' : 's'} open in the app `
                + '(a plugin listening to your instrument directly). If you hear notes twice, that plugin is playing it.' };
        }
        return { level: '', text: '' };
    }
    // ES-PURE-END

    // Live raw input streams opened in the page (getUserMedia with audio), to
    // spot a plugin that plays the unshifted input. Wrapped once per page.
    const vtStreams = hookState.vtStreams || (hookState.vtStreams = new Set());
    (function trackInputStreams() {
        const md = navigator.mediaDevices;
        if (hookState.vtStreamsPatched || !md || typeof md.getUserMedia !== 'function') return;
        hookState.vtStreamsPatched = true;
        const original = md.getUserMedia.bind(md);
        md.getUserMedia = async function (constraints, ...rest) {
            const stream = await original(constraints, ...rest);
            try { if (stream && stream.getAudioTracks().length) vtStreams.add(stream); } catch (_) { /* ignore */ }
            return stream;
        };
    })();
    function vtLiveInputStreams() {
        let n = 0;
        for (const st of vtStreams) {
            const live = st.active && st.getAudioTracks().some((t) => t.readyState === 'live' && t.enabled);
            if (live) n++; else vtStreams.delete(st);
        }
        return n;
    }
    // NAM Tone's browser amp. Its state is top-level `let`s in its classic
    // script (global lexical scope, not window properties), so read them by
    // name, guarded: absent plugin or a renamed variable → false.
    function vtNamBrowserAmpActive() {
        try {
            // eslint-disable-next-line no-undef
            return typeof _namNativeMode !== 'undefined' && !_namNativeMode
                // eslint-disable-next-line no-undef
                && typeof _namStream !== 'undefined' && !!_namStream && _namStream.active === true;
        } catch (_) { return false; }
    }
    let vtLeakLogged = '';
    function vtCurrentLeak() {
        const mode = typeof vtMode === 'function' ? vtMode() : 0;
        const leak = vtInputLeakWarning(mode !== 0, vtNamBrowserAmpActive(), vtLiveInputStreams());
        // Once per change into the terminal log too (the renderer console is
        // forwarded there), so a report can be matched to it afterwards.
        if (leak.text !== vtLeakLogged) {
            vtLeakLogged = leak.text;
            if (leak.text) console.warn('[audio-engine] Magic Retune:', leak.text);
        }
        return leak;
    }

    const engineCpuEl = $('ae-engine-cpu');
    const engineDelayEl = $('ae-engine-delay');
    const enginePanelEl = $('audio-engine-panel');
    const ENGINE_STATS_POLL_MS = 500;
    const ENGINE_PEAK_POLLS = 6;                  // "peak" covers the last 3 s
    let engineView = null;
    function engineStatsVisible() {
        const hud = document.getElementById('ae-hud-vt');
        return (enginePanelEl && enginePanelEl.offsetParent !== null)
            || !!document.getElementById('ae-vt-panel-float')
            || !!document.getElementById('ae-stats-big')
            // The HUD line is hidden until there's a warning, so poll while it
            // sits in the open player, not only while it shows.
            || !!(hud && hud.closest('#player.active'));
    }
    function renderEngineStats() {
        const v = engineView || { cpu: '', level: 'ok', delay: '' };
        if (engineCpuEl) {
            engineCpuEl.textContent = v.cpu;
            engineCpuEl.classList.toggle('hidden', !v.cpu);
            engineCpuEl.classList.toggle('text-slate-500', v.level === 'ok');
            engineCpuEl.classList.toggle('text-amber-400', v.level === 'warn');
            engineCpuEl.classList.toggle('text-red-400', v.level === 'high');
        }
        if (engineDelayEl) {
            engineDelayEl.textContent = v.delay;
            engineDelayEl.classList.toggle('hidden', !v.delay);
        }
        const hud = document.getElementById('ae-hud-vt');
        if (hud) {
            const leak = vtCurrentLeak();
            hud.textContent = engineHudText(v, leak);
            hud.classList.toggle('hidden', !hud.textContent);
            const level = leak.level === 'high' || v.level === 'high' ? 'high'
                : leak.level === 'warn' || v.level === 'warn' ? 'warn' : 'ok';
            hud.classList.toggle('text-gray-500', level === 'ok');
            hud.classList.toggle('text-amber-400', level === 'warn');
            hud.classList.toggle('text-red-400', level === 'high');
        }
        const panelStats = document.querySelector('#ae-vt-panel-float [data-vt="stats"]');
        if (panelStats) {
            panelStats.textContent = [v.delay || (v.cpu ? 'Magic Retune: not shifting' : ''), v.cpu,
                vtCurrentLeak().text].filter(Boolean).join(' · ');
        }
        renderStatsPanel(v);
    }

    // ── Large delay + CPU panel in the player ─────────────────────────────────
    // Optional (off by default): the setting, delay and load, in large
    // type, for recording a video or checking a tone. Toggled on the Audio
    // screen or in the player's Magic Retune panel; × also turns it off.
    // Drag it by its title; the position is kept.
    const STATS_PANEL_KEY = 'feedBack.vtStatsPanel';
    const STATS_PANEL_POS_KEY = 'feedBack.vtStatsPanel.pos';
    const statsPanelCheckbox = $('ae-stats-panel');
    function statsPanelEnabled() {
        try { return localStorage.getItem(STATS_PANEL_KEY) === '1'; } catch (_) { return false; }
    }
    function setStatsPanelEnabled(on) {
        try { localStorage.setItem(STATS_PANEL_KEY, on ? '1' : '0'); } catch (_) { /* ignore */ }
        if (statsPanelCheckbox) statsPanelCheckbox.checked = on;
        const inVt = document.querySelector('#ae-vt-panel-float [data-vt="bigstats"]');
        if (inVt) inVt.checked = on;
        ensureStatsPanel();
    }
    if (statsPanelCheckbox) {
        statsPanelCheckbox.checked = statsPanelEnabled();
        statsPanelCheckbox.addEventListener('change', () => setStatsPanelEnabled(statsPanelCheckbox.checked));
    }
    function statsPanelRow(label, valueStyle) {
        const row = document.createElement('div');
        const lab = document.createElement('div');
        lab.textContent = label;
        lab.style.cssText = 'font-size:11px;letter-spacing:0.08em;text-transform:uppercase;color:#94a3b8;';
        const val = document.createElement('div');
        val.style.cssText = valueStyle;
        const sub = document.createElement('div');
        sub.style.cssText = 'font-size:13px;color:#cbd5e1;min-height:18px;';
        row.append(lab, val, sub);
        return { row, val, sub };
    }
    function ensureStatsPanel() {
        const existing = document.getElementById('ae-stats-big');
        const player = document.getElementById('player');
        if (!statsPanelEnabled() || !player) {
            if (existing) existing.remove();
            return;
        }
        if (existing) {
            if (existing.parentElement !== player) player.appendChild(existing);
            return;
        }
        const panel = document.createElement('div');
        panel.id = 'ae-stats-big';
        panel.style.cssText = 'position:absolute;top:80px;right:16px;z-index:100;width:250px;padding:12px 16px 14px;'
            + 'background:rgba(15,23,42,0.88);border:1px solid #334155;border-radius:14px;'
            + 'box-shadow:0 10px 30px rgba(0,0,0,0.5);color:#e2e8f0;user-select:none;';
        try {
            const pos = JSON.parse(localStorage.getItem(STATS_PANEL_POS_KEY) || 'null');
            if (pos && Number.isFinite(pos.left) && Number.isFinite(pos.top)) {
                panel.style.left = `${Math.max(0, pos.left)}px`;
                panel.style.top = `${Math.max(0, pos.top)}px`;
                panel.style.right = 'auto';
            }
        } catch (_) { /* default spot */ }
        const head = document.createElement('div');
        head.style.cssText = 'display:flex;justify-content:space-between;align-items:center;cursor:move;margin-bottom:6px;';
        const title = document.createElement('span');
        title.dataset.sp = 'title';
        title.style.cssText = 'font-size:14px;font-weight:600;color:#6ee7b7;';
        const close = document.createElement('button');
        close.type = 'button';
        close.textContent = '×';
        close.title = 'Hide (turn it back on in the Magic Retune panel or on the Audio screen)';
        close.style.cssText = 'font-size:20px;line-height:1;color:#64748b;background:none;border:0;cursor:pointer;';
        close.onclick = () => setStatsPanelEnabled(false);
        head.append(title, close);
        const delay = statsPanelRow('Added delay', 'font-size:40px;font-weight:700;line-height:1.1;color:#34d399;font-variant-numeric:tabular-nums;');
        delay.row.dataset.sp = 'delay';
        const cpu = statsPanelRow('Audio CPU', 'font-size:34px;font-weight:700;line-height:1.1;font-variant-numeric:tabular-nums;');
        cpu.row.dataset.sp = 'cpu';
        cpu.row.style.marginTop = '10px';
        const bar = document.createElement('div');
        bar.style.cssText = 'height:6px;border-radius:3px;background:#1e293b;margin-top:4px;overflow:hidden;';
        const fill = document.createElement('div');
        fill.dataset.sp = 'bar';
        fill.style.cssText = 'height:100%;width:0;background:#34d399;transition:width 0.3s;';
        bar.appendChild(fill);
        cpu.row.appendChild(bar);
        const warn = document.createElement('div');
        warn.dataset.sp = 'warn';
        warn.style.cssText = 'margin-top:8px;max-width:260px;font-size:12px;line-height:1.35;color:#fbbf24;';
        warn.hidden = true;
        panel.append(head, delay.row, cpu.row, warn);
        panel._sp = { title, delay, cpu, fill, warn };
        // A click (not a drag, not ×) opens the Magic Retune panel, like the
        // Tuning button: change the mode or re-fret without leaving the song.
        panel.style.cursor = 'pointer';
        panel.title = 'Click for the Magic Retune panel; drag the title to move';
        let dragged = false;
        panel.addEventListener('click', (e) => {
            if (e.target === close || dragged) { dragged = false; return; }
            vtTogglePanel();
        });
        // Drag by the title row; keep it inside the player.
        head.addEventListener('pointerdown', (e) => {
            if (e.target === close) return;
            e.preventDefault();
            const startX = e.clientX, startY = e.clientY;
            const startLeft = panel.offsetLeft, startTop = panel.offsetTop;
            dragged = false;
            const move = (ev) => {
                if (Math.abs(ev.clientX - startX) + Math.abs(ev.clientY - startY) > 3) dragged = true;
                const maxL = Math.max(0, player.clientWidth - panel.offsetWidth);
                const maxT = Math.max(0, player.clientHeight - panel.offsetHeight);
                panel.style.left = `${Math.min(maxL, Math.max(0, startLeft + ev.clientX - startX))}px`;
                panel.style.top = `${Math.min(maxT, Math.max(0, startTop + ev.clientY - startY))}px`;
                panel.style.right = 'auto';
            };
            const up = () => {
                window.removeEventListener('pointermove', move);
                window.removeEventListener('pointerup', up);
                try {
                    localStorage.setItem(STATS_PANEL_POS_KEY,
                        JSON.stringify({ left: panel.offsetLeft, top: panel.offsetTop }));
                } catch (_) { /* ignore */ }
            };
            window.addEventListener('pointermove', move);
            window.addEventListener('pointerup', up);
        });
        // #player.active is position:fixed (the whole window), which already
        // anchors absolute children. Never set an inline position on it: a
        // relative #player drops into the page flow next to the sidebar.
        if (player.style.position === 'relative') player.style.position = '';
        player.appendChild(panel);
        renderStatsPanel(engineView);
    }
    function renderStatsPanel(view) {
        const panel = document.getElementById('ae-stats-big');
        if (!panel || !panel._sp) return;
        const v = view || engineView || {};
        const { title, delay, cpu, fill, warn } = panel._sp;
        const mode = typeof vtMode === 'function' ? vtMode() : 0;
        const leak = vtCurrentLeak();
        warn.textContent = leak.text;
        warn.hidden = !leak.text;
        warn.style.color = leak.level === 'high' ? '#f87171' : '#fbbf24';
        const label = mode === 0 ? 'off' : (vtShortLabel || (mode === 'auto' ? 'match song' : `${vtFmtSemis(mode)} fixed`));
        title.textContent = `Magic Retune ${label}`;
        if (!audioRunning || !v.cpuNow) {
            delay.val.textContent = '—';
            delay.sub.textContent = 'Audio engine not running';
            cpu.val.textContent = '—';
            cpu.sub.textContent = '';
            fill.style.width = '0';
            return;
        }
        if (v.delayMs) {
            delay.val.textContent = `+${v.delayMs} ms`;
            delay.sub.textContent = v.attackMs ? `attack ${v.attackMs} ms` : 'average while shifting';
        } else {
            delay.val.textContent = '0 ms';
            delay.sub.textContent = mode === 0 ? 'Magic Retune off' : 'nothing to shift';
        }
        const colour = v.level === 'high' ? '#f87171' : v.level === 'warn' ? '#fbbf24' : '#e2e8f0';
        cpu.val.textContent = v.cpuNow;
        cpu.val.style.color = colour;
        cpu.sub.textContent = `peak ${v.cpuPeak} (last 3 s)`;
        fill.style.width = `${Math.round((v.peakFrac || 0) * 100)}%`;
        fill.style.background = v.level === 'high' ? '#f87171' : v.level === 'warn' ? '#fbbf24' : '#34d399';
    }
    hookState.statsPanelEnsure = ensureStatsPanel;
    hookState.statsPanelSet = setStatsPanelEnabled;
    hookState.statsPanelEnabled = statsPanelEnabled;
    // Callable from the Magic Retune code above, which can run before this
    // part of the script has (song events): only once it's defined.
    hookState.engineStatsRender = renderEngineStats;
    function startEngineStats() {
        if (typeof api.getEngineStats !== 'function') return;
        if (hookState.engineStatsInterval) clearInterval(hookState.engineStatsInterval);
        const peaks = [];
        hookState.engineStatsInterval = setInterval(async () => {
            // Only while someone can see it: the Audio screen, the player (HUD line or panels).
            if (!engineStatsVisible()) return;
            if (!audioRunning) {
                engineView = null;              // the panels show the engine is off
                renderEngineStats();
                return;
            }
            try {
                const st = await api.getEngineStats();
                peaks.push(Math.max(Number(st?.inputPeak) || 0, Number(st?.outputPeak) || 0));
                if (peaks.length > ENGINE_PEAK_POLLS) peaks.shift();
                engineView = engineStatsView(st, Math.max(0, ...peaks));
                renderEngineStats();
            } catch (_) { /* ignore polling errors */ }
        }, ENGINE_STATS_POLL_MS);
    }

    function startMetering() {
        // Use setInterval at ~30fps instead of rAF to avoid overwhelming IPC
        if (meterPollInterval) clearInterval(meterPollInterval);

        meterPollInterval = setInterval(async () => {
            if (!audioRunning) {
                meterInput.style.width = '0%';
                meterOutput.style.width = '0%';
                return;
            }

            try {
                const levels = await api.getLevels();
                // Convert linear amplitude to dB-like scale for better visibility
                // Maps 0.001 (-60dB) to 0%, 1.0 (0dB) to 100%
                const toMeterPct = (v) => Math.max(0, Math.min(100, (1 + Math.log10(Math.max(v, 0.001)) / 3) * 100));
                const inPct = toMeterPct(levels.inputLevel);
                const outPct = toMeterPct(levels.outputLevel);
                meterInput.style.width = inPct + '%';
                meterOutput.style.width = outPct + '%';

                // Stream-output meter (PR1): mirrors what OBS/Discord receives.
                if (streamMeterEl && typeof api.getStreamSinkLevel === 'function') {
                    try { streamMeterEl.style.width = toMeterPct(await api.getStreamSinkLevel()) + '%'; }
                    catch (_) { /* ignore */ }
                }

                // Clipping indicator
                meterInput.className = levels.inputLevel > 0.95
                    ? 'h-full bg-red-500 transition-all duration-75'
                    : 'h-full bg-emerald-500 transition-all duration-75';

                // Pitch detection
                const pitch = await api.getPitchDetection();
                if (pitch.midiNote >= 0) {
                    pitchNote.textContent = pitch.noteName;
                    pitchFreq.textContent = pitch.frequency.toFixed(1) + ' Hz';
                    const pos = 50 + (pitch.cents / 50) * 50;
                    pitchCentsBar.style.left = Math.max(0, Math.min(100, pos)) + '%';
                    pitchCentsBar.className = Math.abs(pitch.cents) < 10
                        ? 'absolute top-1 bottom-1 w-2 bg-emerald-400 rounded transition-all duration-75'
                        : 'absolute top-1 bottom-1 w-2 bg-yellow-400 rounded transition-all duration-75';
                } else {
                    pitchNote.textContent = '--';
                    pitchFreq.textContent = '-- Hz';
                }
            } catch (e) { /* ignore polling errors */ }
        }, 33); // ~30fps

        startEngineStats();

        // Latency: poll less frequently
        setInterval(async () => {
            if (!audioRunning) return;
            try {
                const device = await api.getCurrentDevice();
                if (device?.latencyMs) latencyEl.textContent = device.latencyMs.toFixed(1) + 'ms';
            } catch (e) { /* ignore */ }
        }, 1000);
    }

    // ── Events ────────────────────────────────────────────────────────────────
    function setupEvents() {
        // Start/Stop audio
        toggleBtn.addEventListener('click', async () => {
            if (audioRunning) {
                await api.stopAudio();
                audioRunning = false;
                toggleBtn.textContent = 'Start';
                statusDot.className = 'w-3 h-3 rounded-full bg-yellow-500';
                statusText.textContent = 'Audio stopped';
            } else {
                await api.startAudio();
                audioRunning = true;
                toggleBtn.textContent = 'Stop';
                statusDot.className = 'w-3 h-3 rounded-full bg-emerald-500';
                statusText.textContent = 'Audio running';
                aeApplyNoiseGateToEngine();
                aeApplyTonePolishToEngine();
            }
        });

        deviceTypeSelect.addEventListener('change', async () => {
            const typeInfo = currentDeviceTypes.find(t => t.name === deviceTypeSelect.value);
            if (typeInfo) {
                updateInputDeviceDropdown(typeInfo);
                // When the output-type select is absent (legacy single-type
                // UI), the output dropdown must follow the input type or it
                // stays pinned to the previous backend and Apply would target
                // a different output device than the user expects.
                if (!outputDeviceTypeSelect) updateOutputDeviceDropdown(typeInfo);
            }
            await refreshDeviceOptions();
            registerAudioSessionInputSources();
        });

        if (outputDeviceTypeSelect) {
            outputDeviceTypeSelect.addEventListener('change', async () => {
                const typeInfo = currentDeviceTypes.find(t => t.name === outputDeviceTypeSelect.value);
                if (typeInfo) updateOutputDeviceDropdown(typeInfo);
                await refreshDeviceOptions();
                registerAudioSessionInputSources();
            });
        }

        inputDeviceSelect.addEventListener('change', async () => {
            await refreshDeviceOptions();
            registerAudioSessionInputSources();
        });

        outputDeviceSelect.addEventListener('change', async () => {
            await refreshDeviceOptions();
            registerAudioSessionInputSources();
        });

        sampleRateSelect.addEventListener('change', () => {
            renderBufferSizeOptions(
                Array.from(bufferSizeSelect.options).map(opt => Number(opt.value)),
                bufferSizeSelect.value
            );
        });

        applyDeviceBtn.addEventListener('click', async () => {
            statusText.textContent = 'Configuring device...';
            if (audioRunning) {
                await api.stopAudio();
                audioRunning = false;
                // Reflect the stopped state in the UI immediately so a
                // subsequent setDevice failure doesn't leave the label
                // saying "Stop" while audioRunning is already false —
                // the next click would otherwise *start* audio despite
                // the label.
                toggleBtn.textContent = 'Start';
            }
            const inputType = deviceTypeSelect.value;
            const outputType = outputDeviceTypeSelect?.value || inputType;
            const result = await api.setDevice({
                inputType,
                inputDevice: inputDeviceSelect.value,
                outputType,
                outputDevice: outputDeviceSelect.value,
                sampleRate: parseFloat(sampleRateSelect.value),
                bufferSize: parseInt(bufferSizeSelect.value),
            });
            const ok = typeof result === 'boolean' ? result : !!result?.ok;
            const errMsg = (typeof result === 'object' && result?.error) ? String(result.error) : '';
            if (ok) {
                const inputChannel = parseInt(inputChannelSelect.value);
                if (Number.isFinite(inputChannel)) await api.setInputChannel(inputChannel);
                await api.setMonitorMute(monitorMuteCheckbox.checked);
                await api.setMonitorKill?.(monitorKillCheckbox.checked);
                await applyDropTuneSetting();
                await api.startAudio();
                audioRunning = true;
                toggleBtn.textContent = 'Stop';
                statusDot.className = 'w-3 h-3 rounded-full bg-emerald-500';
                const modeLabel = (typeof result === 'object' && result?.duplex === false)
                    ? ' (split mode)' : '';
                statusText.textContent = 'Audio running' + modeLabel;
                aeApplyNoiseGateToEngine();
                aeApplyTonePolishToEngine();
                syncSelectedInputSource(inputType, inputDeviceSelect.value);
                const applied = rememberAppliedDeviceSettings();
                await saveDeviceSettings(applied);
            } else {
                statusText.textContent = errMsg
                    ? `Failed to configure device: ${errMsg}`
                    : 'Failed to configure device';
                statusDot.className = 'w-3 h-3 rounded-full bg-red-500';
            }
        });

        // Input channel
        inputChannelSelect.addEventListener('change', async () => {
            const inputChannel = parseInt(inputChannelSelect.value);
            if (!Number.isFinite(inputChannel)) return;
            if (!isDeviceFormApplied()) {
                statusText.textContent = 'Apply device settings to use this input channel';
                return;
            }
            await api.setInputChannel(inputChannel);
            await saveAppliedDeviceSettings({ inputChannel: inputChannelSelect.value });
        });

        // Monitor mute
        monitorMuteCheckbox.addEventListener('change', async () => {
            await api.setMonitorMute(monitorMuteCheckbox.checked);
            await saveAppliedDeviceSettings({ monitorMute: monitorMuteCheckbox.checked });
        });

        // Disable input monitoring (full kill) — for playing through an external
        // rig. Applies live; the dry-only "Mute direct monitoring" can't silence a
        // loaded amp sim, this can.
        monitorKillCheckbox.addEventListener('change', async () => {
            await api.setMonitorKill?.(monitorKillCheckbox.checked);
            await saveAppliedDeviceSettings({ monitorKill: monitorKillCheckbox.checked });
        });

        // Magic Retune — shifts the instrument before the detectors and the
        // tone chain (see src/audio/DropTuner.h). Applies live. "auto" = match
        // each song: the shift follows the loaded song's tuning.
        dropTuneSelect?.addEventListener('change', async () => {
            const auto = dropTuneSelect.value === 'auto';
            const semitones = auto ? 0 : Number(dropTuneSelect.value) || 0;
            await applyDropTuneSetting();
            await saveAppliedDeviceSettings({ dropTuneSemitones: semitones, dropTuneAuto: auto });
        });
        songOutputCheckbox?.addEventListener('change', async () => {
            await songOutputApply((lastAppliedDeviceSettings && lastAppliedDeviceSettings.output) || outputDeviceSelect.value);
            await saveAppliedDeviceSettings({ songFollowsOutput: songOutputCheckbox.checked });
        });
        dropTuneRefretSelect?.addEventListener('change', async () => {
            await applyDropTuneSetting();
            await saveAppliedDeviceSettings({ dropTuneRefretMode: vtRefretSetting(), dropTuneRefret: vtRefretEnabled() });
        });

        // Use in-app amp sims (feedBack-desktop#46) — persists the opt-in to core
        // /api/settings (shared with the onboarding choice). Default OFF / own-rig.
        // Applies LIVE so the checkbox is truthful this session, not just next
        // launch:
        //   ON  — clear then (re)load the saved tone chain so the user hears their
        //         tone now without duplicating processors onto an existing chain.
        //   OFF — clear the live engine chain so monitoring actually goes silent
        //         (with no processors, the default-on dry mute silences the bus).
        //         The SAVED chain in localStorage is left intact so re-enabling
        //         restores the same tone — so we deliberately do NOT saveChainState().
        ampSimsCheckbox.addEventListener('change', async () => {
            const on = ampSimsCheckbox.checked;
            try {
                const r = await fetch('/api/settings', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ use_amp_sims: on }),
                });
                if (!r.ok) console.warn('[audio-engine] use_amp_sims persist HTTP', r.status);
            } catch (e) { console.warn('[audio-engine] use_amp_sims persist failed:', e); }
            try {
                if (on) {
                    // loadDefaultPreset → replaceChainWithPresetBlob clears first; if
                    // there's no default preset it returns false WITHOUT clearing, so
                    // clear explicitly before the saved-chain restore to avoid stacking
                    // a duplicate chain on top of whatever is already loaded.
                    let _loaded = false;
                    try { _loaded = await loadDefaultPreset('amp-sims-optin'); }
                    catch (e) { console.error('[audio-engine] default preset load failed on opt-in:', e); }
                    if (!_loaded) {
                        await api.clearChain();
                        await aeRestoreSavedChain();
                    }
                } else {
                    // Silence the live monitor now. Keep localStorage so ON restores it.
                    await api.clearChain();
                    // Render the empty chain directly — do NOT call refreshChain()/
                    // getChainState() right after clearChain(); some JUCE bridges crash
                    // on that sequence (see clearChainForNewSong).
                    const _c = chainContainer || $('ae-chain');
                    if (_c) _c.innerHTML = '<div class="text-sm text-slate-500 italic">No processors loaded — add a VST, NAM model, or cabinet IR</div>';
                }
            } catch (e) { console.error('[audio-engine] amp-sim toggle apply failed:', e); }
        });

        // Gain sliders (UI dB → linear amplitude for engine)
        inputGainSlider.addEventListener('input', () => {
            const db = parseFloat(inputGainSlider.value);
            api.setGain('input', dbToLinearGain(db));
            inputGainLabel.textContent = formatGainDbLabel(db);
            registerAudioSessionMixParticipants();
        });

        outputGainSlider.addEventListener('input', () => {
            const db = parseFloat(outputGainSlider.value);
            // 'chain' = guitar-only amp output (see applyPresetGainLevels).
            api.setGain('chain', dbToLinearGain(db));
            outputGainLabel.textContent = formatGainDbLabel(db);
            registerAudioSessionMixParticipants();
        });

        if (noiseGateEnable) {
            noiseGateEnable.addEventListener('change', () => {
                // aeSyncNoiseGatePanelVisibility() internally no-ops when noiseGateThresholdWrap is missing.
                aeSyncNoiseGatePanelVisibility();
                aeApplyNoiseGateToEngine();
            });
        }
        if (noiseGateThresholdSlider) {
            noiseGateThresholdSlider.addEventListener('input', () => {
                aeSyncNoiseGateThresholdLabel();
                aeApplyNoiseGateToEngine();
            });
        }
        if (noiseGateReleaseSlider) {
            noiseGateReleaseSlider.addEventListener('input', () => {
                aeSyncNoiseGateReleaseLabel();
                aeApplyNoiseGateToEngine();
            });
        }
        if (noiseGateDepthSlider) {
            noiseGateDepthSlider.addEventListener('input', () => {
                aeSyncNoiseGateDepthLabel();
                aeApplyNoiseGateToEngine();
            });
        }
        if (tonePolishEnable) {
            tonePolishEnable.addEventListener('change', () => {
                aeApplyTonePolishToEngine();
            });
        }

        // Add VST
        addVstBtn.addEventListener('click', () => {
            vstBrowser.classList.toggle('hidden');
            if (!vstBrowser.classList.contains('hidden') && knownPlugins.length > 0) {
                renderVSTList();
            }
        });

        // Add NAM model
        addNamBtn.addEventListener('click', async () => {
            const filePath = await window.feedBackDesktop.pickFile([
                { name: 'NAM Models', extensions: ['nam'] }
            ]);
            if (filePath) {
                const slotId = await api.loadNAMModel(filePath);
                if (slotId >= 0) { await refreshChain(); saveChainState(); }
            }
        });

        // Add IR
        addIrBtn.addEventListener('click', async () => {
            console.error('[audio-engine] IR button clicked, opening picker...');
            const filePath = await window.feedBackDesktop.pickFile([
                { name: 'Impulse Responses', extensions: ['wav', 'aif', 'ir'] },
                { name: 'All Files', extensions: ['*'] }
            ]);
            console.error('[audio-engine] IR picker returned:', filePath);
            if (filePath) {
                const slotId = await api.loadIR(filePath);
                console.error('[audio-engine] loadIR returned slotId:', slotId);
                if (slotId >= 0) { await refreshChain(); saveChainState(); }
            }
        });

        // Clear chain
        clearChainBtn.addEventListener('click', async () => {
            await api.clearChain();
            await refreshChain();
            saveChainState();
        });

        // Scan VSTs
        scanVstsBtn.addEventListener('click', async () => {
            scanVstsBtn.disabled = true;
            scanVstsBtn.textContent = 'Scanning...';
            try {
                knownPlugins = await api.scanPlugins();
                await api.savePluginList();
                renderVSTList();
                scanVstsBtn.textContent = `Scan (${knownPlugins.length} found)`;
            } catch (e) {
                scanVstsBtn.textContent = 'Scan Failed';
            }
            scanVstsBtn.disabled = false;
        });

        // VST search
        vstSearch.addEventListener('input', () => {
            renderVSTList(vstSearch.value);
        });

        // Save preset with name
        savePresetBtn.addEventListener('click', async () => {
            // Show inline name input
            const existing = $('ae-preset-name-input');
            if (existing) { existing.focus(); return; }
            const wrapper = document.createElement('div');
            wrapper.id = 'ae-preset-name-input';
            wrapper.className = 'flex gap-2 mt-2';
            wrapper.innerHTML = `
                <input type="text" placeholder="Preset name..." class="flex-1 bg-slate-700 border border-slate-600 rounded px-3 py-1.5 text-sm text-slate-200" autofocus>
                <button class="px-3 py-1.5 rounded bg-emerald-600 hover:bg-emerald-500 text-sm">Save</button>
                <button class="px-3 py-1.5 rounded bg-slate-600 hover:bg-slate-500 text-sm">Cancel</button>
            `;
            savePresetBtn.parentElement.after(wrapper);
            const input = wrapper.querySelector('input');
            const [saveBtn, cancelBtn] = wrapper.querySelectorAll('button');
            input.focus();

            const doSave = async () => {
                const name = input.value.trim();
                if (!name) return;
                const nativePresetRaw = await api.savePreset();
                if (!nativePresetRaw) return;
                // Keep Rig Builder's always-on tone out of the user's manual
                // preset (see aeIsRigBuilderStage) — both the native blob and the
                // item list.
                const nativePreset = aeStripRigBuilderFromNativePreset(nativePresetRaw);
                const chain = await api.getChainState();
                const items = chain
                    .filter(s => !aeIsRigBuilderStage(s))
                    .map(s => ({
                        type: s.type === 0 ? 'VST' : s.type === 1 ? 'NAM' : 'IR',
                        path: s.path || '',
                        name: s.name || '',
                    }));
                const gains = captureCurrentGainLevels();
                const noiseGate = captureCurrentNoiseGateState();
                const tonePolish = captureCurrentTonePolishState();
                const presets = getPresets();
                presets[name] = { nativePreset, items, ...gains, noiseGate, tonePolish, created: Date.now() };
                localStorage.setItem('slopsmith-chain-presets', JSON.stringify(presets));
                wrapper.remove();
                renderPresetList();
                renderToneAutomationTargets();
                // Refresh floating panel if open
                if (document.getElementById('ae-tone-panel-float')) {
                    closeTonePanel();
                    void toggleTonePanel();
                }
            };

            saveBtn.addEventListener('click', doSave);
            input.addEventListener('keydown', (e) => { if (e.key === 'Enter') doSave(); });
            cancelBtn.addEventListener('click', () => wrapper.remove());
        });

        // Sync offset (in settings panel — innerHTML doesn't run scripts, so we bind here)
        const syncSlider = document.getElementById('ae-sync-offset');
        const syncLabel = document.getElementById('ae-sync-offset-label');
        if (syncSlider && syncLabel) {
            const saved = localStorage.getItem('slopsmith-sync-offset');
            if (saved !== null) {
                syncSlider.value = parseFloat(saved);
                window._slopsmithSyncOffset = parseFloat(saved);
                syncLabel.textContent = Math.round(parseFloat(saved) * 1000) + 'ms';
            }
            syncSlider.addEventListener('input', () => {
                const val = parseFloat(syncSlider.value);
                window._slopsmithSyncOffset = val;
                syncLabel.textContent = Math.round(val * 1000) + 'ms';
                localStorage.setItem('slopsmith-sync-offset', String(val));
            });
        }

        setupAudioQualityControls();
        setupToneAutomationSettingsEvents();
        setupMaintenanceControls();
    }

    // ── Reset / repair configuration (Maintenance) ────────────────────────────
    // Replaces the old "delete the config folder before upgrading" instruction.
    // Talks to the main process via window.feedBackDesktop.maintenance, which
    // enumerates the correct per-OS paths and performs the delete. Binds fresh on
    // each settings render (the panel is injected via innerHTML, recreating the
    // DOM), mirroring setupAudioQualityControls. Degrades gracefully when the
    // maintenance IPC namespace is absent (browser / older build).
    function setupMaintenanceControls() {
        const api = window.feedBackDesktop?.maintenance;
        const section = document.getElementById('maint-section');
        if (!section) return;

        const resetAppBtn = document.getElementById('maint-reset-app');
        const resetPluginsBtn = document.getElementById('maint-reset-plugins');
        const resetFullBtn = document.getElementById('maint-reset-full');
        const optPlugins = document.getElementById('maint-opt-plugins');
        const optLibrary = document.getElementById('maint-opt-library');
        const optMl = document.getElementById('maint-opt-ml');
        const configDirEl = document.getElementById('maint-config-dir');
        const sharedWarn = document.getElementById('maint-shared-warning');
        const libraryPathEl = document.getElementById('maint-library-path');
        const statusEl = document.getElementById('maint-status');
        const restartBtn = document.getElementById('maint-restart');

        const actionButtons = [resetAppBtn, resetPluginsBtn, resetFullBtn].filter(Boolean);

        if (!api) {
            if (configDirEl) configDirEl.textContent = 'Configuration reset is only available in the desktop app.';
            actionButtons.forEach((b) => { b.disabled = true; });
            return;
        }

        function setStatus(text, kind) {
            if (!statusEl) return;
            statusEl.textContent = text;
            statusEl.classList.remove('hidden', 'text-slate-400', 'text-emerald-400', 'text-amber-300', 'text-red-400');
            const cls = kind === 'error' ? 'text-red-400'
                : kind === 'success' ? 'text-emerald-400'
                    : kind === 'warn' ? 'text-amber-300' : 'text-slate-400';
            statusEl.classList.add(cls);
        }

        // Show the resolved CONFIG_DIR + library path + shared-Docker warning.
        (async () => {
            try {
                const info = await api.getPaths();
                if (configDirEl) configDirEl.textContent = `Active config: ${info.configDir}`;
                if (libraryPathEl && info.dlcDir) libraryPathEl.textContent = `(${info.dlcDir})`;
                if (sharedWarn && info.sharedDockerConfig) {
                    sharedWarn.textContent = 'Heads up: this config is shared with a Docker Slopsmith install — a full reset affects both.';
                    sharedWarn.classList.remove('hidden');
                }
            } catch (e) {
                console.warn('[maintenance] getPaths failed:', e);
            }
        })();

        // The authoritative confirmation is a NATIVE main-process dialog raised by
        // the maintenance:reset handler — that's the real gate (this bridge is
        // reachable by plugin scripts, so a renderer-only confirm isn't enough).
        // We just kick the request; a canceled summary comes back if the user
        // dismisses the native prompt.
        async function doReset(selection) {
            actionButtons.forEach((b) => { b.disabled = true; });
            setStatus('Awaiting confirmation…', 'warn');
            if (restartBtn) restartBtn.classList.add('hidden');
            try {
                const summary = await api.reset(selection);
                if (summary?.canceled) {
                    setStatus('Reset canceled.', 'default');
                    return;
                }
                const removed = summary.deleted.filter((d) => d.existed && d.ok).length;
                const failed = summary.deleted.filter((d) => !d.ok);
                if (failed.length) {
                    console.warn('[maintenance] some paths could not be deleted:', failed);
                    setStatus(`Removed ${removed} item(s); ${failed.length} could not be deleted (see console). Restart to finish.`, 'warn');
                } else {
                    setStatus(`Removed ${removed} item(s). Restart to finish.`, 'success');
                }
                if (restartBtn) restartBtn.classList.remove('hidden');
            } catch (e) {
                console.warn('[maintenance] reset failed:', e);
                setStatus(`Reset failed: ${e?.message || e}`, 'error');
            } finally {
                actionButtons.forEach((b) => { b.disabled = false; });
            }
        }

        resetAppBtn?.addEventListener('click', () => doReset({ appSettings: true }));
        resetPluginsBtn?.addEventListener('click', () => doReset({ pluginState: true }));
        resetFullBtn?.addEventListener('click', () => doReset({
            fullReset: true,
            alsoInstalledPlugins: !!optPlugins?.checked,
            alsoSongLibrary: !!optLibrary?.checked,
            alsoMlCaches: !!optMl?.checked,
        }));

        restartBtn?.addEventListener('click', () => {
            setStatus('Restarting…', 'warn');
            try { void api.restart(); } catch (e) { console.warn('[maintenance] restart failed:', e); }
        });
    }

    // ── Audio Quality (soundfont) ─────────────────────────────────────────────
    function setupAudioQualityControls() {
        const api = window.feedBackDesktop?.soundfont;
        const defaultRadio = document.getElementById('ae-sf-default');
        const highRadio = document.getElementById('ae-sf-high');
        const highStatus = document.getElementById('ae-sf-high-status');
        const downloadBtn = document.getElementById('ae-sf-download');
        const cancelBtn = document.getElementById('ae-sf-cancel');
        const progress = document.getElementById('ae-sf-progress');
        const progressLabel = document.getElementById('ae-sf-progress-label');
        const msg = document.getElementById('ae-sf-message');

        if (!api || !defaultRadio || !highRadio || !downloadBtn) return;

        function fmtMB(bytes) {
            return (bytes / (1024 * 1024)).toFixed(1);
        }

        function showMessage(text, kind) {
            msg.textContent = text;
            msg.classList.remove('hidden', 'text-slate-400', 'text-green-400', 'text-red-400');
            msg.classList.add(kind === 'error' ? 'text-red-400' : kind === 'success' ? 'text-green-400' : 'text-slate-400');
        }

        async function refresh() {
            const status = await api.getStatus();
            defaultRadio.checked = status.activeQuality === 'default';
            highRadio.checked = status.activeQuality === 'high';
            highRadio.disabled = !status.highDownloaded;

            if (status.highDownloaded) {
                highStatus.textContent = `Downloaded. ${status.activeQuality === 'high' ? 'Active.' : 'Select to activate.'}`;
                downloadBtn.textContent = 'Redownload';
            } else {
                highStatus.textContent = 'Not downloaded yet.';
                downloadBtn.textContent = `Download ${status.expectedSizeMB} MB`;
            }

            downloadBtn.disabled = status.downloadInProgress;
            cancelBtn.classList.toggle('hidden', !status.downloadInProgress);
            progress.classList.toggle('hidden', !status.downloadInProgress);
            progressLabel.classList.toggle('hidden', !status.downloadInProgress);
        }

        downloadBtn.addEventListener('click', async () => {
            downloadBtn.disabled = true;
            cancelBtn.classList.remove('hidden');
            progress.classList.remove('hidden');
            progressLabel.classList.remove('hidden');
            progress.value = 0;
            progressLabel.textContent = 'Starting download…';
            msg.classList.add('hidden');

            const result = await api.downloadHighQuality();
            cancelBtn.classList.add('hidden');
            if (result.success) {
                showMessage('Download complete. Select "High" to activate.', 'success');
            } else {
                progress.classList.add('hidden');
                progressLabel.classList.add('hidden');
                showMessage(result.message, 'error');
            }
            await refresh();
        });

        cancelBtn.addEventListener('click', async () => {
            await api.cancelDownload();
            showMessage('Download cancelled.', 'info');
            await refresh();
        });

        async function handleQualityChange(quality) {
            const result = await api.setQuality(quality);
            if (result.success) {
                showMessage(result.message, 'info');
            } else {
                showMessage(result.message, 'error');
                await refresh();
            }
        }

        defaultRadio.addEventListener('change', () => {
            if (defaultRadio.checked) handleQualityChange('default');
        });
        highRadio.addEventListener('change', () => {
            if (highRadio.checked) handleQualityChange('high');
        });

        api.onDownloadProgress(({ bytesDownloaded, totalBytes, percent }) => {
            progress.value = percent;
            const total = totalBytes > 0 ? `${fmtMB(bytesDownloaded)} / ${fmtMB(totalBytes)} MB` : `${fmtMB(bytesDownloaded)} MB`;
            progressLabel.textContent = `${total} (${percent.toFixed(0)}%)`;
        });

        refresh();
    }

    // ── Settings path pickers ──────────────────────────────────────────────────
    function setupPathPickers() {
        const pickers = [
            { btn: 'ae-pick-dlc', input: 'ae-dlc-path', key: 'dlcDir' },
            { btn: 'ae-pick-nam', input: 'ae-nam-path', key: 'namDir' },
            { btn: 'ae-pick-ir', input: 'ae-ir-path', key: 'irDir' },
        ];
        for (const { btn, input, key } of pickers) {
            const btnEl = $(btn);
            const inputEl = $(input);
            if (!btnEl || !inputEl) continue;

            // Load saved value
            const saved = localStorage.getItem('slopsmith-' + key);
            if (saved) inputEl.value = saved;

            btnEl.addEventListener('click', async () => {
                const dir = await window.feedBackDesktop.pickDirectory();
                if (dir) {
                    inputEl.value = dir;
                    localStorage.setItem('slopsmith-' + key, dir);
                    // If it's the DLC dir, also update the server
                    if (key === 'dlcDir') {
                        await fetch('/api/settings', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ dlc_dir: dir }),
                        });
                    }
                }
            });
        }
    }
    setupPathPickers();

    // ── Preset Management ──────────────────────────────────────────────────────
    function getPresets() {
        try {
            const parsed = JSON.parse(localStorage.getItem('slopsmith-chain-presets') || '{}');
            if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
            return parsed;
        } catch (e) {
            return {};
        }
    }

    function getDefaultPresetName() {
        return localStorage.getItem('slopsmith-default-preset-name') || '';
    }

    function setDefaultPresetName(name) {
        if (!name) localStorage.removeItem('slopsmith-default-preset-name');
        else localStorage.setItem('slopsmith-default-preset-name', name);
    }

    /** Older saved presets may omit `items`; iterating undefined throws and can crash the embedded UI. */
    function getPresetItems(preset) {
        const items = preset?.items;
        return Array.isArray(items) ? items : [];
    }

    /** Load every item in a preset and re-apply each VST's saved state blob.
     *  Returns the slot IDs in load order.
     *
     *  Per-slot VST state (parameters + loaded model/preset) lives ONLY in the
     *  native preset blob (savePreset's chain[].state), parallel to `items`.
     *  NAM/IR are fully defined by their path, but a VST loaded via loadVST()
     *  alone comes up on its DEFAULT preset — its getStateInformation() blob
     *  must be re-applied via setSlotState(). This helper is the single place
     *  that does both, so the tone-switching preload restores the user's saved
     *  tone instead of the plugin default. IIFE 2's toneAutoImpl path has the
     *  same logic inline (the two IIFEs deliberately don't share scope); keep
     *  them in sync if you touch the alignment rules. */
    async function loadPresetItemsWithState(preset) {
        const slotIds = [];
        const chainItems = getPresetItems(preset);
        let nativeChain = [];
        try {
            const parsed = JSON.parse(preset?.nativePreset || '{}').chain;
            if (Array.isArray(parsed)) nativeChain = parsed;
        } catch (_) { nativeChain = []; }
        for (let ci = 0; ci < chainItems.length; ci++) {
            const item = chainItems[ci];
            // Legacy polluted presets: skip Rig Builder stages a pre-fix build
            // baked in (see aeIsRigBuilderStage). Skipping by index keeps the
            // items ↔ nativeChain alignment intact for the remaining pairs.
            if (aeIsRigBuilderStage(item) || aeIsRigBuilderStage(nativeChain[ci])) continue;
            let slotId = -1;
            if (item.type === 'NAM' && item.path) slotId = await api.loadNAMModel(item.path);
            else if (item.type === 'IR' && item.path) slotId = await api.loadIR(item.path);
            else if (item.type === 'VST' && item.path) slotId = await api.loadVST(item.path);
            if (slotId < 0) continue;
            slotIds.push(slotId);
            // Apply the parallel native-chain state only when it exists, is a
            // VST entry (type 0), and refers to the same plugin (path match) —
            // guards against items/nativePreset drift writing a wrong blob to a
            // mismatched slot even when both positions happen to be VSTs.
            const nativeEntry = nativeChain[ci];
            const entryAligned = nativeEntry
                && Number(nativeEntry.type) === 0
                && (!nativeEntry.path || !item.path || nativeEntry.path === item.path);
            const st = entryAligned && nativeEntry.state;
            if (item.type === 'VST' && st) {
                try {
                    const supported = await api.setSlotState(slotId, st);
                    if (supported === false) {
                        console.warn('[tone-switcher] setSlotState unsupported by native addon');
                    }
                } catch (e) { console.warn('[tone-switcher] setSlotState failed:', e); }
            }
        }
        return slotIds;
    }

    function markSongTransition(durationMs = 7000) {
        const until = Date.now() + Math.max(1000, Number(durationMs) || 7000);
        window._aeSongTransitionUntil = until;
        return until;
    }

    function isSongTransitioning() {
        return Date.now() < (window._aeSongTransitionUntil || 0);
    }

    window._aeMarkSongTransition = markSongTransition;

    /** Replace the entire native chain with a saved preset blob. Always clears first so
     *  the previous menu/player chain is fully torn down and sounds cannot stack.
     *  On loadPreset failure the previous chain is restored (best-effort). */
    async function replaceChainWithPresetBlob(preset, logCtx = '', { snapshot = true } = {}) {
        if (!preset?.nativePreset) return false;
        const tag = '[audio-engine] replaceChainWithPresetBlob' + (logCtx ? ` (${logCtx})` : '');

        // Snapshot via savePreset() before clearing so rollback restores full plugin
        // state (parameters, not just paths) if loadPreset fails.
        // Pass snapshot:false for automated/frequent callers (tone automation, preload)
        // to avoid the IPC overhead of serializing the full chain on every tone switch.
        let snapshotBlob = null;
        if (snapshot) {
            try { snapshotBlob = await api.savePreset(); } catch (_) { /* best-effort */ }
        }

        try {
            await api.clearChain();
            // Clean any Rig Builder stages a pre-fix build baked into this saved
            // preset (see aeIsRigBuilderStage). A preset that empties completely
            // was 100% Rig Builder's tone (saved while only RB stages were live)
            // — loading it empty is CORRECT: that tone belongs to Rig Builder,
            // which reloads it on its own schedule, and falling back to the
            // polluted blob would resurrect RB stages into the manual chain.
            // Empty-chain presets are a supported shape (see
            // songShouldRebuildChain's loadability notes).
            const _nativeToLoad = aeStripRigBuilderFromNativePreset(preset.nativePreset);
            try {
                const before = JSON.parse(typeof preset.nativePreset === 'string' ? preset.nativePreset : '{}');
                const after = JSON.parse(typeof _nativeToLoad === 'string' ? _nativeToLoad : '{}');
                if (Array.isArray(before?.chain) && before.chain.length && Array.isArray(after?.chain) && after.chain.length === 0) {
                    console.warn(tag + ': preset contained only Rig Builder stages — loading it as an empty chain.');
                }
            } catch (_) { /* diagnostics only */ }
            const result = await api.loadPreset(_nativeToLoad);
            // Some JUCE bridges return {success:false} or bare false instead of throwing.
            if (result === false || (result && result.success === false)) {
                console.error(tag + ': loadPreset failed:', result?.error || 'unknown error');
                await _restorePresetBlob(snapshotBlob, tag);
                if (!snapshotBlob) {
                    // No rollback available; chain is now empty — sync localStorage and UI to match.
                    try { localStorage.setItem('slopsmith-signal-chain', '[]'); } catch (_) {}
                    _renderEmptyChain();
                }
                return false;
            }
            applyPresetGainLevels(preset);
            applyPresetNoiseGate(preset);
            applyPresetTonePolish(preset);
            // Share the single getChainState() result between refreshChain and saveChainState
            // to avoid two back-to-back native bridge round-trips.
            const chain = await refreshChain();
            if (Array.isArray(chain)) saveChainStateFromChain(chain);
            else saveChainState();
            return true;
        } catch (e) {
            console.error(tag + ':', e);
            await _restorePresetBlob(snapshotBlob, tag);
            if (!snapshotBlob) {
                // No rollback available; chain is now empty — sync localStorage and UI to match.
                try { localStorage.setItem('slopsmith-signal-chain', '[]'); } catch (_) {}
                _renderEmptyChain();
            }
            return false;
        }
    }

    function _renderEmptyChain() {
        const container = chainContainer || $('ae-chain');
        if (container) container.innerHTML = '<div class="text-sm text-slate-500 italic">No processors loaded — add a VST, NAM model, or cabinet IR</div>';
    }

    async function _restorePresetBlob(snapshotBlob, tag) {
        if (!snapshotBlob) return;
        try {
            await api.clearChain();
            const result = await api.loadPreset(snapshotBlob);
            // Some JUCE bridges return {success:false} or bare false instead of throwing.
            if (result === false || (result && result.success === false)) {
                console.warn((tag || '[audio-engine]') + ' snapshot rollback loadPreset failed:', result?.error || 'unknown');
                try { localStorage.setItem('slopsmith-signal-chain', '[]'); } catch (_) {}
                _renderEmptyChain();
                return;
            }
            await refreshChain();
        } catch (e) {
            console.warn((tag || '[audio-engine]') + ' snapshot rollback failed:', e);
        }
    }

    async function loadDefaultPreset(reason = 'manual') {
        if ((reason === 'player-exit' || reason === 'song-stop') && isSongTransitioning()) {
            console.log('[audio-engine] Skipping default preset during song transition:', reason);
            return false;
        }
        const presets = getPresets();
        // Only load when the user has explicitly set a default preset via the Default button.
        // Saving a preset no longer auto-promotes it, so this is always intentional.
        const defaultName = getDefaultPresetName();
        if (!defaultName || !presets[defaultName]) return false;
        const preset = presets[defaultName];
        if (!(await replaceChainWithPresetBlob(preset, `default:${defaultName}`))) return false;
        console.log('[audio-engine] Loaded default preset:', defaultName, 'reason:', reason);
        if (reason === 'player-exit' || reason === 'song-stop') {
            window._toneMappingsDirty = true;
            window._toneSwitcher = null;
        }
        return true;
    }

    window._aeGetPresets = getPresets;
    window._aeApplyPresetGainLevels = applyPresetGainLevels;
    window._aeApplyPresetNoiseGate = applyPresetNoiseGate;
    window._aeApplyPresetTonePolish = applyPresetTonePolish;
    window._aeLoadDefaultPreset = loadDefaultPreset;
    window._aeReplaceChainWithPresetBlob = replaceChainWithPresetBlob;
    // Shared with IIFE 2's inline preload copy (the two IIFEs deliberately
    // don't share scope) so its legacy-preset load skips Rig Builder stages too.
    window._aeIsRigBuilderStage = aeIsRigBuilderStage;

    /** True when the song has tone-switching configured — a resolvable
     *  global / per-song bypass mapping, or Tone Automation with a resolvable
     *  `idle` target — that will actually rebuild the FX chain by loading
     *  processors. MIDI-PC mappings are deliberately NOT a rebuild trigger:
     *  they only send program changes to an existing VST slot and load no
     *  processors. When this returns false, song start must NOT clear the FX
     *  chain — there is nothing to rebuild in its place, and a hand-built
     *  chain (e.g. a VST loaded in the Audio Engine panel) would be
     *  destroyed, leaving the guitar silent. */
    function songShouldRebuildChain() {
        try {
            // A mapping/target only counts when it points at a preset that
            // still exists: the preset-delete flow scrubs Tone Automation
            // targets but NOT slopsmith-tone-mappings, so a stale mapping
            // (e.g. {"solo":"DeletedPreset"}) would otherwise force a clear
            // that the preload then can't rebuild — back to a silent chain.
            const presets = getPresets();
            // A preset counts as resolvable only when it carries a
            // `nativePreset` blob. That blob is what the no-timeline preload,
            // manual load, TA's loadPresetByName, and the bypass path's VST
            // state-restore all consume, and the normal "Save preset" flow
            // always writes it. A mapping naming a preset with no blob would
            // pass a bare existence check yet rebuild to nothing, stranding
            // the chain. `items` is intentionally NOT also required: an
            // empty-chain preset (blob, items:[]) and a legacy blob-only
            // preset are both still loadable, and the save flow never
            // produces an items-only preset.
            const isLoadablePreset = (p) => !!p && !!p.nativePreset;
            const hasResolvablePreset = (mappingSet) =>
                !!mappingSet
                && typeof mappingSet === 'object'
                && Object.values(mappingSet).some((name) => {
                    const presetName = String(name || '').trim();
                    return !!presetName && isLoadablePreset(presets[presetName]);
                });

            // Tone Automation, when enabled, takes precedence over manual
            // tone mappings at playback time (installSwitcherForSong returns
            // before the manual ToneSwitcher is built). So if TA is enabled
            // the decision MUST be based on TA targets alone — falling
            // through to the manual-mapping checks below would clear the
            // chain on stale global/per-song mappings that TA precedence
            // then never rebuilds, leaving an empty chain.
            if (window._aeToneAutomation && window._aeToneAutomation.isEnabled
                && window._aeToneAutomation.isEnabled()) {
                const taCfg = (window._aeToneAutomation.getConfig
                    && window._aeToneAutomation.getConfig()) || {};
                const taTargets = taCfg.targets || {};
                // Rebuild only when the `idle` fallback target resolves to an
                // existing preset. `idle` is what resolveTaPreset() returns
                // whenever the classifier does not match the current song —
                // so an `idle` target guarantees TA loads *something* after a
                // clear. With only unrelated-category targets and no `idle`,
                // a clear could strand the chain empty, so keep it instead
                // (a category target still rebuilds on its tone change, just
                // without the destructive pre-clear).
                const idleName = String(taTargets.idle || '').trim();
                return !!idleName && isLoadablePreset(presets[idleName]);
            }
            const raw = JSON.parse(localStorage.getItem('slopsmith-tone-mappings') || '{}') || {};
            const key = window._aeGetCurrentSongKey ? window._aeGetCurrentSongKey() : '';
            // Global / per-song bypass mappings: rebuild only when the
            // mapping resolves to a loadable preset. Evaluate the MERGED
            // mapping that playback actually consumes — getToneMappings()
            // returns {...global, ...songs[key]}, per-song entries overriding
            // globals — not global and per-song independently. Checking them
            // separately would pass a resolvable global that is shadowed by a
            // stale per-song entry for the same key, letting the clear run
            // while the preload then resolves to the stale preset.
            const mergedMappings = Object.assign(
                {}, raw.global || {}, (raw.songs && raw.songs[key]) || {});
            if (hasResolvablePreset(mergedMappings)) return true;
            // Note: a slopsmith-tone-mappings midiPC entry is intentionally
            // NOT a rebuild trigger. A valid MIDI-PC config (mode 'midi' +
            // vstSlotId >= 0) only sends program changes to an existing VST
            // slot — no processors are loaded, so a clear would just delete
            // that slot. An invalid/legacy midiPC entry provides no rebuild
            // path either: the playback path falls through to bypass
            // mappings, already covered by the global/per-song checks above.
        } catch (_) { /* ignore — fall through to false */ }
        return false;
    }
    window._aeSongShouldRebuildChain = songShouldRebuildChain;

    /** Clears the native FX chain when a new song starts. Avoid calling getChainState right after
     *  clearChain — some JUCE bridges crash on that sequence; persist empty chain locally instead.
     *  @returns {Promise<boolean>} true only when the native chain was actually
     *  cleared. The caller uses this to set window._aeDidClearChainForNewSong —
     *  which must never be set on a path that preserved the chain, or a later
     *  preload would treat the preserved chain as already cleared. */
    async function clearChainForNewSong() {
        if (!api?.clearChain) return false;
        const providerChainActive = window._aeHasProviderManagedChain && window._aeHasProviderManagedChain();
        if (providerChainActive) {
            console.log('[audio-engine] Provider-managed audio-effects chain active — keeping current chain');
            return false;
        }
        // Don't wipe a hand-built chain when the song has no tone-switching to
        // replace it with — that would silence the guitar (empty chain + monitor mute).
        if (!songShouldRebuildChain()) {
            console.log('[audio-engine] Song has no rebuildable tone-switching — keeping current chain');
            return false;
        }
        // A rebuild is happening: keep the dry guitar audible through the
        // empty-chain window the preload's rebuild opens. resolveChainRebuildGuard()
        // lifts this once the chain settles (or leaves it on if the rebuild
        // produced nothing). Only after the songShouldRebuildChain() gate — the
        // preserve-chain path above neither clears nor opens a rebuild window.
        if (window._aeBeginChainRebuildGuard) window._aeBeginChainRebuildGuard();
        try {
            await api.clearChain();
        } catch (e) {
            console.warn('[audio-engine] clearChain (native):', e);
            return false;
        }
        try {
            localStorage.setItem('slopsmith-signal-chain', '[]');
        } catch (e) {
            console.warn('[audio-engine] persist empty chain:', e);
        }
        // Do NOT call refreshChain() here — it calls api.getChainState() which can crash
        // some JUCE bridges immediately after clearChain. Render the empty state directly.
        const container = chainContainer || $('ae-chain');
        if (container) {
            container.innerHTML = '<div class="text-sm text-slate-500 italic">No processors loaded — add a VST, NAM model, or cabinet IR</div>';
        }
        return true;
    }
    window._aeClearChainForNewSong = clearChainForNewSong;

    function renderPresetList() {
        const container = $('ae-preset-list');
        if (!container) return;
        const presets = getPresets();
        const names = Object.keys(presets);
        // Read-only — don't use ensureDefaultPresetName() here; that persists an auto-selected
        // default and would cause loadDefaultPreset to apply it silently on the next startup.
        const defaultPresetName = getDefaultPresetName();
        if (names.length === 0) {
            container.innerHTML = '<div class="text-xs text-slate-500 italic">No saved presets</div>';
            return;
        }
        container.innerHTML = '';
        for (const name of names) {
            const div = document.createElement('div');
            div.className = 'flex items-center gap-2 p-2 rounded bg-slate-800/50 text-sm';
            const eName = escHtml(name);
            div.innerHTML = `
                <span class="flex-1 text-slate-300">${eName}${name === defaultPresetName ? ' <span class="text-xs text-slate-500">(default)</span>' : ''}</span>
                <span class="text-xs text-slate-500">${getPresetItems(presets[name]).length} processors</span>
                <button class="text-xs px-2 py-1 rounded ${name === defaultPresetName ? 'bg-blue-700/60 text-slate-300 cursor-not-allowed' : 'bg-blue-600/50 hover:bg-blue-500'}" data-preset="${eName}" data-action="default" ${name === defaultPresetName ? 'disabled' : ''}>Default</button>
                <button class="text-xs px-2 py-1 rounded bg-emerald-600/50 hover:bg-emerald-500" data-preset="${eName}" data-action="load">Load</button>
                <button class="text-xs px-2 py-1 rounded bg-red-600/50 hover:bg-red-500" data-preset="${eName}" data-action="delete">Del</button>
            `;
            div.querySelector('[data-action="default"]').addEventListener('click', () => {
                setDefaultPresetName(name);
                renderPresetList();
            });
            div.querySelector('[data-action="load"]').addEventListener('click', async () => {
                const p = getPresets()[name];
                if (!p) return;
                if (await replaceChainWithPresetBlob(p, `settings-load:${name}`)) {
                    console.log('[audio-engine] Preset loaded:', name);
                }
            });
            div.querySelector('[data-action="delete"]').addEventListener('click', () => {
                const ps = getPresets();
                delete ps[name];
                localStorage.setItem('slopsmith-chain-presets', JSON.stringify(ps));
                const deletedWasDefault = getDefaultPresetName() === name;
                if (deletedWasDefault) {
                    // Clear rather than auto-promote — the default should only be set explicitly.
                    setDefaultPresetName('');
                }
                // Scrub any Tone Automation targets that reference the deleted preset so
                // automation doesn't silently resolve to a non-existent preset.
                const taCfg = readTaStore();
                let taDirty = false;
                for (const [cat, presetRef] of Object.entries(taCfg.targets)) {
                    if (presetRef === name) { delete taCfg.targets[cat]; taDirty = true; }
                }
                if (taDirty) writeTaStore(taCfg);
                renderPresetList();
                renderToneAutomationTargets();
            });
            container.appendChild(div);
        }
    }

    // ── Tone Switching ───────────────────────────────────────────────────────────
    let toneSwitcher = null;
    let autoSwitchEnabled = localStorage.getItem('slopsmith-tone-auto-switch') === 'true';
    const originalToneNamesCache = new Map();
    let midiAmpSongTonesUnavailable = false;
    const midiAmpSongTonesPending = new Map();

    class ToneSwitcher {
        constructor() {
            this.toneSlotMap = {};      // { toneName: [slotId, ...] }
            this.tonePresetMap = {};    // { toneName: preset }
            this.tonePresetNameMap = {}; // { toneName: presetName } — parallel map for O(1) name lookup
            this.activeTone = null;
        }

        async preloadForSong(toneChanges, toneBase, mappings) {
            const changes = Array.isArray(toneChanges) ? toneChanges : [];
            const rawBase = String(toneBase || '').trim();
            const toneNames = new Set();
            if (rawBase) toneNames.add(rawBase);
            for (const tc of changes) {
                const n = String(tc?.name || '').trim();
                if (n) toneNames.add(n);
            }
            let effectiveBase = rawBase;
            if (!effectiveBase && changes.length > 0) {
                const sorted = [...changes]
                    .filter(tc => String(tc?.name || '').trim())
                    .sort((a, b) => getToneChangeTime(a) - getToneChangeTime(b));
                if (sorted.length) effectiveBase = String(sorted[0].name).trim();
            }
            if (!effectiveBase && toneNames.size > 0) {
                effectiveBase = toneNames.values().next().value;
            }

            const presets = getPresets();
            this.toneSlotMap = {};
            this.tonePresetMap = {};
            this.tonePresetNameMap = {};
            this.activeTone = null;

            // Clear chain first
            await api.clearChain();

            if (toneNames.size === 0) {
                console.warn('[tone-switcher] preloadForSong: no valid tone names; chain cleared only');
                // Sync localStorage to reflect the now-empty chain so a restart won't
                // restore stale plugin state that no longer matches the engine.
                try { localStorage.setItem('slopsmith-signal-chain', '[]'); } catch (_) {}
                // Do NOT call refreshChain() — it calls api.getChainState() which can crash some
                // JUCE bridges immediately after clearChain. Render empty state directly instead.
                const container = chainContainer || $('ae-chain');
                if (container) {
                    container.innerHTML = '<div class="text-sm text-slate-500 italic">No processors loaded — add a VST, NAM model, or cabinet IR</div>';
                }
                return;
            }

            for (const toneName of toneNames) {
                const presetName = resolveTonePresetName(mappings, toneName);
                if (!presetName || !presets[presetName]) continue;

                const preset = presets[presetName];
                // Load each item AND re-apply its saved VST state. Previously
                // this loop called loadVST(path) only, so every VST came up on
                // its default preset when a tone change fired mid-song. The
                // saved tone (params + loaded model) lives in the native preset
                // blob and is restored per-slot by loadPresetItemsWithState.
                const slotIds = await loadPresetItemsWithState(preset);
                this.toneSlotMap[toneName] = slotIds;
                this.tonePresetMap[toneName] = preset;
                this.tonePresetNameMap[toneName] = presetName;

                // Bypass everything except the initial tone
                if (toneName !== effectiveBase) {
                    const bypassChanges = slotIds.map(id => ({ slotId: id, bypassed: true }));
                    if (bypassChanges.length > 0) await api.setMultiBypass(bypassChanges);
                }
            }

            this.activeTone = effectiveBase;
            const initialPreset = this.tonePresetMap[effectiveBase];
            if (initialPreset) {
                applyPresetGainLevels(initialPreset);
                applyPresetNoiseGate(initialPreset);
                applyPresetTonePolish(initialPreset);
            }
            await refreshChain();
            console.log('[tone-switcher] Preloaded tones:', Object.keys(this.toneSlotMap));
        }

        switchToTone(toneName) {
            if (toneName === this.activeTone) return;
            if (!this.toneSlotMap[toneName]) return;

            const changes = [];
            // Bypass old tone
            if (this.activeTone && this.toneSlotMap[this.activeTone]) {
                for (const id of this.toneSlotMap[this.activeTone])
                    changes.push({ slotId: id, bypassed: true });
            }
            // Unbypass new tone
            for (const id of this.toneSlotMap[toneName])
                changes.push({ slotId: id, bypassed: false });

            if (changes.length > 0) api.setMultiBypass(changes);
            this.activeTone = toneName;
            const newPreset = this.tonePresetMap[toneName];
            if (newPreset) {
                applyPresetGainLevels(newPreset);
                applyPresetNoiseGate(newPreset);
                applyPresetTonePolish(newPreset);
            }
            console.log('[tone-switcher] Switched to:', toneName);
        }

        async teardown() {
            this.toneSlotMap = {};
            this.tonePresetMap = {};
            this.tonePresetNameMap = {};
            this.activeTone = null;
        }
    }

    function readToneMappingsStore() {
        let raw = {};
        try {
            raw = JSON.parse(localStorage.getItem('slopsmith-tone-mappings') || '{}') || {};
        } catch (e) {
            raw = {};
        }
        if (typeof raw !== 'object' || Array.isArray(raw)) raw = {};
        if (!raw.global || typeof raw.global !== 'object' || Array.isArray(raw.global)) raw.global = {};
        if (!raw.songs || typeof raw.songs !== 'object' || Array.isArray(raw.songs)) raw.songs = {};
        if (!raw.midiPC || typeof raw.midiPC !== 'object' || Array.isArray(raw.midiPC)) raw.midiPC = {};
        return raw;
    }

    function getToneMappings(songKey) {
        const all = readToneMappingsStore();
        const songMappings = songKey ? (all.songs[songKey] || {}) : {};
        return { ...all.global, ...songMappings };
    }

    const AUDIO_EFFECTS_PROVIDER_LABELS = {
        'rig_builder.effects': 'Rig Builder',
        'rig-builder': 'Rig Builder',
        'nam-tone': 'NAM Tone',
    };

    function audioEffectsProviderId(row) {
        return String(row?.provider_id || row?.providerId || '').trim();
    }

    function audioEffectsProviderLabel(providerId) {
        const id = String(providerId || '').trim();
        if (!id) return 'Audio Effects Provider';
        return AUDIO_EFFECTS_PROVIDER_LABELS[id] || id.replace(/[._-]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
    }

    async function fetchAudioEffectMappingsForSong(songKey) {
        const key = normalizeSongKey(songKey);
        const filename = normalizeSongKey(window._currentSongFile || window.__rbPlaybackSettingsFilename);
        if (!key && !filename) return [];
        const params = new URLSearchParams();
        if (key) params.set('song_key', key);
        if (filename && filename !== key) params.set('filename', filename);
        try {
            const resp = await fetch(`/api/audio-effects/mappings?${params.toString()}`);
            if (!resp.ok) return [];
            const data = await resp.json().catch(() => ({}));
            return Array.isArray(data?.mappings) ? data.mappings : [];
        } catch (e) {
            console.warn('[audio-engine] audio-effects mappings read failed:', e);
            return [];
        }
    }

    function activeProviderManagedMappings(rows) {
        return (Array.isArray(rows) ? rows : [])
            .filter(row => row && row.active && audioEffectsProviderId(row));
    }

    function summarizeProviderManagedMappings(rows) {
        const active = activeProviderManagedMappings(rows);
        if (active.length === 0) return null;
        const providerId = audioEffectsProviderId(active.find(row => audioEffectsProviderId(row) === 'rig_builder.effects') || active[0]);
        const providerRows = active.filter(row => audioEffectsProviderId(row) === providerId);
        return {
            providerId,
            providerLabel: audioEffectsProviderLabel(providerId),
            rows: providerRows,
            toneCount: new Set(providerRows.map(row => String(row?.tone_key || row?.toneKey || '').trim()).filter(Boolean)).size,
        };
    }

    function rigBuilderToneOwnershipState() {
        const rb = window.RbMegaChain;
        let state = null;
        try {
            if (rb && typeof rb.state === 'function') state = rb.state();
        } catch (_) { state = null; }
        const active = !!(state?.active || (rb && typeof rb.isActive === 'function' && rb.isActive()));
        const pending = !!(state?.pending || (rb && typeof rb.isPending === 'function' && rb.isPending()));
        const failed = !!state?.failed;
        const enabled = !!(state?.enabled || window.__rbMegaChainSetting === true || (rb && typeof rb.settingOn === 'function' && rb.settingOn()));
        if (!active && !pending && !failed && !enabled) return null;
        return {
            active,
            pending,
            failed,
            enabled,
            state: pending ? 'selected' : failed ? 'fallback' : active ? 'loaded' : 'selected',
        };
    }

    function inspectProviderManagedAudioEffectsRoute() {
        const api = window.slopsmith?.audioEffects;
        const rigBuilderOwner = rigBuilderToneOwnershipState();
        const rigBuilderManaged = !!rigBuilderOwner;
        const rigBuilderState = rigBuilderOwner?.state || 'selected';
        if (!api || typeof api.inspectRoute !== 'function') {
            return rigBuilderManaged ? { route: { state: rigBuilderState }, provider: null, providerId: 'rig_builder.effects', state: rigBuilderState } : null;
        }
        let route = null;
        let provider = null;
        try {
            const result = api.inspectRoute({ routeKey: 'desktop-main' });
            route = result && result.payload && result.payload.route;
            provider = result && result.payload && result.payload.provider;
        } catch (_) {
            route = null;
            provider = null;
        }
        const providerId = String(route?.providerId || provider?.providerId || '').trim();
        const state = String(route?.state || '').trim();
        if ((!providerId || providerId === 'nam-tone') && rigBuilderManaged) {
            return { route: route || { state: rigBuilderState }, provider, providerId: 'rig_builder.effects', state: rigBuilderState };
        }
        if (!providerId || providerId === 'nam-tone' || !['selected', 'resolving', 'resolved', 'loaded', 'degraded', 'loading', 'fallback'].includes(state)) return null;
        return { route, provider, providerId, state };
    }

    window._aeInspectProviderManagedChain = inspectProviderManagedAudioEffectsRoute;

    function summarizeActiveProviderManagedRoute() {
        const inspected = inspectProviderManagedAudioEffectsRoute();
        if (!inspected) return null;
        const route = inspected.route || {};
        const planSummary = route.planSummary || {};
        const stageCount = Number(planSummary.stageCount || 0);
        let label = inspected.state;
        if (inspected.state === 'fallback') label = 'Chain failed';
        else if (inspected.state === 'degraded') label = 'Chain degraded';
        else if (['selected', 'resolving', 'loading'].includes(inspected.state)) label = 'Loading chain';
        else if (stageCount > 0) label = `${stageCount} loaded stage${stageCount === 1 ? '' : 's'}`;
        return {
            providerId: inspected.providerId,
            providerLabel: String(inspected.provider?.label || '').trim() || audioEffectsProviderLabel(inspected.providerId),
            rows: [{ tone_key: route.activeSegmentId || 'Active chain', label }],
            toneCount: 1,
            routeManaged: true,
        };
    }

    function hasProviderManagedAudioEffectsChain() {
        return !!inspectProviderManagedAudioEffectsRoute();
    }

    window._aeHasProviderManagedChain = hasProviderManagedAudioEffectsChain;

    function shouldShowPlayerChainButton() {
        const inspected = inspectProviderManagedAudioEffectsRoute();
        return String(inspected?.providerId || '').trim() === 'nam-tone';
    }

    window._aeShouldShowPlayerChainButton = shouldShowPlayerChainButton;

    function cloneToneMappingBucket(value) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
        return JSON.parse(JSON.stringify(value));
    }

    function isEmptyToneMappingBucket(value) {
        return !value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length === 0;
    }

    function migrateToneMappingsToPlaybackSettingsKey(settingsKey, legacySongKey) {
        const newKey = normalizeSongKey(settingsKey);
        const oldKey = normalizeSongKey(legacySongKey);
        if (!newKey || !oldKey || newKey === oldKey) return false;

        const all = readToneMappingsStore();
        let migrated = false;
        const migrateBucket = (section) => {
            const src = cloneToneMappingBucket(all[section]?.[oldKey]);
            if (!src || !isEmptyToneMappingBucket(all[section]?.[newKey])) return;
            all[section][newKey] = src;
            migrated = true;
        };

        migrateBucket('songs');
        migrateBucket('midiPC');
        if (!migrated) return false;

        try {
            localStorage.setItem('slopsmith-tone-mappings', JSON.stringify(all));
            window._toneMappingsDirty = true;
            console.log('[tone-switcher] Migrated tone mappings to playback settings key:', oldKey, '→', newKey);
            return true;
        } catch (e) {
            console.warn('[tone-switcher] Failed to persist migrated tone mappings:', e);
            return false;
        }
    }
    window._aeMigrateToneMappingsToPlaybackSettingsKey = migrateToneMappingsToPlaybackSettingsKey;

    function saveToneMappings(songKey, mappings) {
        const all = readToneMappingsStore();
        if (songKey) {
            all.songs[songKey] = mappings || {};
        } else {
            all.global = mappings || {};
        }
        localStorage.setItem('slopsmith-tone-mappings', JSON.stringify(all));
    }

    function getMidiPCConfig(songKey) {
        const all = readToneMappingsStore();
        return all.midiPC?.[songKey] || null;
    }

    function saveMidiPCConfig(songKey, config) {
        const all = readToneMappingsStore();
        if (config == null) delete all.midiPC[songKey];
        else all.midiPC[songKey] = config;
        localStorage.setItem('slopsmith-tone-mappings', JSON.stringify(all));
    }

    function normalizeSongKey(raw) {
        return String(raw || '')
            .replace(/\\/g, '/')
            .trim();
    }

    function getCurrentSongKey() {
        const playbackKey = normalizeSongKey(window._slopsmithPlaybackSettingsKey);
        if (playbackKey) {
            window._slopsmithSongKey = playbackKey;
            return playbackKey;
        }
        const current = normalizeSongKey(window._currentSongFile);
        if (current) {
            window._slopsmithSongKey = current;
            return current;
        }
        return normalizeSongKey(window._slopsmithSongKey || document.title || '');
    }

    function getToneChangeTime(tc) {
        const t = tc?.t ?? tc?.time ?? tc?.timestamp ?? tc?.at;
        return Number.isFinite(t) ? t : Infinity;
    }

    function _toneMatchKey(value) {
        return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    }

    function findMappingForTone(mappings, toneName) {
        if (!mappings || typeof mappings !== 'object') return null;
        if (mappings[toneName]) return mappings[toneName];
        const target = _toneMatchKey(toneName);
        if (!target) return null;
        for (const key of Object.keys(mappings)) {
            if (key === '$default') continue;
            const k = _toneMatchKey(key);
            if (!k) continue;
            if (k === target || k.includes(target) || target.includes(k)) {
                return mappings[key];
            }
        }
        return null;
    }

    /** Chain preset name for a tone: explicit/fuzzy mapping → tone-mapping `$default` → app default preset (-- none --). */
    function resolveTonePresetName(mappings, toneName) {
        if (!mappings || typeof mappings !== 'object') mappings = {};
        const mapped = findMappingForTone(mappings, toneName);
        if (mapped) return mapped;
        if (mappings['$default']) return mappings['$default'];
        // Use getDefaultPresetName (non-mutating) — ensureDefaultPresetName writes to
        // localStorage and would silently create an implicit default just because tone
        // mappings were evaluated during playback, then apply it on the next startup.
        return getDefaultPresetName() || null;
    }

    window._aeFindMappingForTone = findMappingForTone;
    window._aeResolveTonePresetName = resolveTonePresetName;
    window._aeGetOriginalToneNamesForCurrentArrangement = getOriginalToneNamesForCurrentArrangement;
    window._aeNormalizeSongKey = normalizeSongKey;
    window._aeGetCurrentSongKey = getCurrentSongKey;
    window._aeGetToneChangeTime = getToneChangeTime;

    function hasMidiAmpSongTonesEndpoint() {
        if (midiAmpSongTonesUnavailable) return false;
        return !!document.querySelector('[data-plugin-id="midi_amp"]');
    }

    async function fetchMidiAmpSongTones(key) {
        if (!key || !hasMidiAmpSongTonesEndpoint()) return [];
        if (midiAmpSongTonesPending.has(key)) return midiAmpSongTonesPending.get(key);
        const pending = (async () => {
        try {
            const resp = await fetch(`/api/plugins/midi_amp/song-tones/${encodeURIComponent(key)}`);
            if (resp.status === 404) {
                midiAmpSongTonesUnavailable = true;
                return [];
            }
            if (!resp.ok) return [];
            const data = await resp.json();
            return Array.isArray(data?.tones) ? data.tones : [];
        } catch (_) {
            return [];
        }
        })();
        midiAmpSongTonesPending.set(key, pending);
        try {
            return await pending;
        } finally {
            midiAmpSongTonesPending.delete(key);
        }
    }

    async function getOriginalToneNamesForCurrentArrangement(songKey) {
        const key = normalizeSongKey(songKey);
        if (!key) return [];
        const tones = await fetchMidiAmpSongTones(key);
        const arr = String(window.slopsmith?.currentSong?.arrangement || '').trim().toLowerCase();
        const filtered = arr
            ? tones.filter(t => String(t?.arrangement || '').trim().toLowerCase() === arr)
            : tones;
        return Array.from(new Set(filtered.map(t => (t?.name || t?.key || '').trim()).filter(Boolean)));
    }

    function getCurrentArrangementName() {
        return String(window.slopsmith?.currentSong?.arrangement || '').trim();
    }

    async function getOriginalToneNames(songKey, arrangementName = '') {
        const key = normalizeSongKey(songKey);
        const arr = String(arrangementName || '').trim().toLowerCase();
        if (!key) return [];
        const cacheKey = `${key}::${arr}::v2`;
        if (originalToneNamesCache.has(cacheKey)) return originalToneNamesCache.get(cacheKey);
        try {
            const tones = await fetchMidiAmpSongTones(key);
            const filtered = arr
                ? tones.filter(t => String(t?.arrangement || '').trim().toLowerCase() === arr)
                : tones;
            const names = filtered
                .map(t => (t?.name || t?.key || '').trim())
                .filter(Boolean);
            // When an arrangement is set, never mix in tones from other tracks (e.g. Bass vs Rhythm).
            const finalNames = arr
                ? names
                : (names.length > 0
                    ? names
                    : tones.map(t => (t?.name || t?.key || '').trim()).filter(Boolean));
            const deduped = Array.from(new Set(finalNames));
            if (originalToneNamesCache.size >= 200) {
                originalToneNamesCache.delete(originalToneNamesCache.keys().next().value);
            }
            originalToneNamesCache.set(cacheKey, deduped);
            return deduped;
        } catch (e) {
            return [];
        }
    }

    async function normalizeTimelineToneData(songKey, toneChanges, toneBase, arrangementName = '') {
        const originalNames = await getOriginalToneNames(songKey, arrangementName);
        if (originalNames.length === 0) {
            return {
                toneChanges: Array.isArray(toneChanges) ? toneChanges : [],
                toneBase: toneBase || '',
                originalNames,
            };
        }
        const toneKey = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        const keys = originalNames.map(toneKey).filter(Boolean);
        const matchesOriginal = (name) => {
            const k = toneKey(name);
            if (!k) return false;
            return keys.some(ok => ok === k || ok.includes(k) || k.includes(ok));
        };
        const baseOk = !!toneBase && matchesOriginal(toneBase);
        const changes = Array.isArray(toneChanges) ? toneChanges : [];
        const hasMatchingChange = changes.some(tc => {
            const name = String(tc?.name || '');
            return matchesOriginal(name);
        });
        if (baseOk || hasMatchingChange) {
            return { toneChanges: changes, toneBase: toneBase || '', originalNames };
        }
        // No overlap with active arrangement tones: treat timeline data as stale.
        return { toneChanges: [], toneBase: '', originalNames };
    }

    function escHtml(value) {
        return String(value ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function startToneMonitor() {
        // If IIFE2's startToneAutoSwitch is already running its own 50ms polling loop,
        // don't start a parallel interval — both would call switchToTone at 50ms cadence.
        if (window._toneAutoSwitchActive) return;
        if (hookState.toneMonitorInterval) clearInterval(hookState.toneMonitorInterval);
        hookState.toneMonitorInterval = setInterval(() => {
            if (!toneSwitcher || !autoSwitchEnabled) return;
            const hw = window.highway || window._slopsmithHighway;
            if (!hw || !hw.getTime) return;
            const t = hw.getTime();
            const changes = hw.getToneChanges ? hw.getToneChanges() : [];
            const base = hw.getToneBase ? hw.getToneBase() : '';

            let activeTone = String(base || '').trim();
            for (const tc of changes) {
                if (getToneChangeTime(tc) <= t) {
                    const n = String(tc?.name || '').trim();
                    if (n) activeTone = n;
                } else break;
            }
            if (activeTone) toneSwitcher.switchToTone(activeTone);
        }, 50);
    }

    function getActiveToneAtTime(timeSec, toneChanges, toneBase) {
        let activeTone = String(toneBase || '').trim();
        for (const tc of toneChanges) {
            if (getToneChangeTime(tc) <= timeSec) {
                const n = String(tc?.name || '').trim();
                if (n) activeTone = n;
            } else break;
        }
        return activeTone;
    }

    let _applyToneMappingsLock = Promise.resolve();
    function applyToneMappingsNow(songKey, options = {}) {
        const next = _applyToneMappingsLock
            .catch(() => {})
            .then(() => _applyToneMappingsImpl(songKey, options));
        _applyToneMappingsLock = next.catch(() => {});
        return next;
    }

    async function _applyToneMappingsImpl(songKey, options = {}) {
        const forceBypass = !!options.forceBypass;
        const changedTone = String(options.changedTone || '').trim();
        const hw = window.highway || window._slopsmithHighway;
        if (!hw) return;

        // Tone Automation overrides manual tone mappings: it owns the chain
        // while enabled and reacts to song/tone events through its own switcher.
        if (!options.force && window._aeToneAutomation?.isEnabled?.()) {
            let rawToneChanges = [], rawToneBase = '';
            try {
                rawToneChanges = hw.getToneChanges ? hw.getToneChanges() : [];
                rawToneBase = hw.getToneBase ? hw.getToneBase() : '';
            } catch (e) {
                console.warn('[tone-switcher] Failed to read highway tone data (TA path):', e);
            }
            await installTaSwitcherForSong(songKey, rawToneChanges, rawToneBase);
            return;
        }

        let rawToneChanges = [], rawToneBase = '';
        try {
            rawToneChanges = hw.getToneChanges ? hw.getToneChanges() : [];
            rawToneBase = hw.getToneBase ? hw.getToneBase() : '';
        } catch (e) {
            console.warn('[tone-switcher] Failed to read highway tone data:', e);
        }
        const arrangementName = getCurrentArrangementName();
        const normalized = await normalizeTimelineToneData(songKey, rawToneChanges, rawToneBase, arrangementName);
        const toneChanges = normalized.toneChanges;
        const toneBase = normalized.toneBase;
        const mappings = getToneMappings(songKey);
        if (Object.keys(mappings).length === 0) {
            // No mappings for this song — tear down any switcher/monitor left over from a
            // previous arrangement so it doesn't keep acting on stale tone-change data.
            window._toneSwitcher = null;
            window._aeStopToneMonitor?.();
            return;
        }
        if (toneChanges.length === 0 && !toneBase) {
            // Songs without tone automation: apply the selected tone mapping directly.
            const arrangementToneNames = normalized.originalNames.length > 0
                ? normalized.originalNames
                : await getOriginalToneNames(songKey, arrangementName);
            const targetTone =
                changedTone ||
                arrangementToneNames.find(n => !!findMappingForTone(mappings, n)) ||
                Object.keys(mappings).filter(k => k !== '$default')[0] ||
                '';
            const presetName = resolveTonePresetName(mappings, targetTone);
            const presets = getPresets();
            const preset = presetName ? presets[presetName] : null;
            if (preset?.nativePreset) {
                await replaceChainWithPresetBlob(preset, `tone-map:${songKey}`, { snapshot: false });
            } else {
                await loadDefaultPreset('tone-none');
            }
            return;
        }

        const currentTime = hw.getTime ? hw.getTime() : 0;
        const activeNow = getActiveToneAtTime(currentTime, toneChanges, toneBase);

        if (!forceBypass) {
            const midiConfig = getMidiPCConfig(songKey);
            if (midiConfig?.mode === 'midi' && midiConfig.vstSlotId >= 0) {
                const midiMappings = midiConfig.mappings || {};
                toneSwitcher = null;
                window._toneSwitcher = {
                    activeTone: null,
                    midiMode: true,
                    switchToTone(name) {
                        if (name === this.activeTone) return;
                        const program = midiMappings[name];
                        if (program !== undefined && api?.sendMidiToSlot) {
                            api.sendMidiToSlot(midiConfig.vstSlotId, 0, midiConfig.channel || 1, program);
                        }
                        this.activeTone = name;
                    }
                };
                if (activeNow) window._toneSwitcher.switchToTone(activeNow);
                return;
            }
        }

        toneSwitcher = new ToneSwitcher();
        window._toneSwitcher = toneSwitcher;
        await toneSwitcher.preloadForSong(toneChanges, toneBase, mappings);
        if (activeNow) toneSwitcher.switchToTone(activeNow);
        if (autoSwitchEnabled) startToneMonitor();
    }

    function stopToneMonitor() {
        if (hookState.toneMonitorInterval) { clearInterval(hookState.toneMonitorInterval); hookState.toneMonitorInterval = null; }
    }

    // ── Floating Tone Panel in Player ──────────────────────────────────────────
    function removePlayerChainButton() {
        const existing = document.getElementById('btn-chain-switch');
        if (existing) existing.remove();
        closeTonePanel();
    }

    function injectPlayerToneButton() {
        const controls = document.getElementById('player-controls');
        if (!shouldShowPlayerChainButton()) {
            removePlayerChainButton();
            return;
        }
        if (!controls || document.getElementById('btn-chain-switch')) return;

        // Add button before the close button
        const closeBtn = controls.querySelector('button[onclick*="showScreen"]');
        if (closeBtn && !closeBtn.dataset.chainPanelCloseBound) {
            closeBtn.addEventListener('click', () => {
                closeTonePanel();
                void loadDefaultPreset('player-exit');
            }, { capture: true });
            closeBtn.dataset.chainPanelCloseBound = '1';
        }
        const btn = document.createElement('button');
        btn.id = 'btn-chain-switch';
        btn.className = 'px-3 py-1.5 bg-orange-900/40 hover:bg-orange-900/60 rounded-lg text-xs text-orange-300 transition';
        btn.textContent = 'Chain';
        btn.onclick = () => toggleTonePanel();
        if (closeBtn) controls.insertBefore(btn, closeBtn);
        else controls.appendChild(btn);
    }
    window._aeInjectPlayerToneButton = injectPlayerToneButton;

    window._toggleChainPanel = toggleTonePanel;
    function closeTonePanel() {
        const panel = document.getElementById('ae-tone-panel-float');
        if (panel?._aeActiveToneInterval) {
            clearInterval(panel._aeActiveToneInterval);
            panel._aeActiveToneInterval = null;
        }
        if (panel) panel.remove();
    }
    window._closeChainPanel = closeTonePanel;
    async function refreshTonePanelIfOpen() {
        const panel = document.getElementById('ae-tone-panel-float');
        if (!panel) return;
        closeTonePanel();
        await toggleTonePanel();
    }
    window._refreshChainPanel = refreshTonePanelIfOpen;

    async function toggleTonePanel() {
        if (!shouldShowPlayerChainButton()) {
            removePlayerChainButton();
            return;
        }
        let panel = document.getElementById('ae-tone-panel-float');
        if (panel) { closeTonePanel(); return; }

        const player = document.getElementById('player');
        if (!player) return;

        // Show panel immediately with loading state
        panel = document.createElement('div');
        panel.id = 'ae-tone-panel-float';
        panel.style.cssText = 'position:absolute;bottom:60px;right:12px;z-index:100;width:320px;max-height:400px;overflow-y:auto;';
        panel.className = 'bg-slate-900 border border-slate-700 rounded-xl p-4 shadow-2xl';
        panel.innerHTML = `<div class="flex items-center justify-between mb-3">
            <span class="text-sm font-semibold text-slate-200">Tone Switching</span>
            <button type="button" onclick="window._closeChainPanel && window._closeChainPanel()" class="text-slate-500 hover:text-white text-lg leading-none">&times;</button>
        </div><div class="text-xs text-slate-400 animate-pulse">Loading...</div>`;
        // #player.active is position:fixed (the whole window), which already
        // anchors absolute children. Never set an inline position on it: a
        // relative #player drops into the page flow next to the sidebar.
        if (player.style.position === 'relative') player.style.position = '';
        player.appendChild(panel);

        let toneChanges = [];
        let toneBase = '';
        let presets = {};
        let presetNames = [];
        let songKey = '';
        let mappings = {};
        let providerManaged = null;
        let midiConfig = null;
        let isMidiMode = false;
        const toneNamesOrdered = [];
        const addToneUnique = (name) => {
            const n = String(name || '').trim();
            if (!n || toneNamesOrdered.includes(n)) return;
            toneNamesOrdered.push(n);
        };

        try {
            const hw = window.highway || window._slopsmithHighway;
            try {
                toneChanges = hw?.getToneChanges ? hw.getToneChanges() : [];
            } catch (e) {
                console.warn('[audio-engine] getToneChanges failed:', e);
            }
            let rawToneBaseFromHw = '';
            try {
                toneBase = hw?.getToneBase ? hw.getToneBase() : '';
                rawToneBaseFromHw = toneBase;
            } catch (e) {
                console.warn('[audio-engine] getToneBase failed:', e);
            }
            try {
                presets = getPresets();
            } catch (e) {
                console.warn('[audio-engine] slopsmith-chain-presets JSON invalid, using {}:', e);
                presets = {};
            }
            presetNames = Object.keys(presets);
            songKey = getCurrentSongKey();
            try {
                mappings = getToneMappings(songKey);
            } catch (e) {
                console.warn('[audio-engine] tone mappings JSON invalid:', e);
                mappings = {};
            }
            providerManaged = summarizeProviderManagedMappings(await fetchAudioEffectMappingsForSong(songKey)) || summarizeActiveProviderManagedRoute();
            try {
                midiConfig = getMidiPCConfig(songKey);
            } catch (e) {
                console.warn('[audio-engine] MIDI PC config read failed:', e);
                midiConfig = null;
            }
            isMidiMode = midiConfig?.mode === 'midi';

            const arrangementName = getCurrentArrangementName();
            const normalized = await normalizeTimelineToneData(songKey, toneChanges, toneBase, arrangementName);
            toneChanges = normalized.toneChanges;
            toneBase = normalized.toneBase;
            toneNamesOrdered.length = 0;
            // Timeline has only a base tone (no tone_changes): show one row — do not list tones from other arrangements.
            if (toneChanges.length === 0 && (toneBase || rawToneBaseFromHw)) {
                addToneUnique(toneBase || rawToneBaseFromHw);
            } else {
                if (toneBase) addToneUnique(toneBase);
                for (const tc of toneChanges) {
                    if (tc && tc.name) addToneUnique(tc.name);
                }
                if (toneNamesOrdered.length === 0) {
                    for (const n of normalized.originalNames) addToneUnique(n);
                }
            }
        } catch (err) {
            console.error('[audio-engine] Failed to read tone / preset data:', err);
            const stillThere = document.getElementById('ae-tone-panel-float');
            if (stillThere) {
                stillThere.innerHTML = `<div class="flex items-center justify-between mb-3">
                    <span class="text-sm font-semibold text-slate-200">Tone Switching</span>
                    <button type="button" onclick="window._closeChainPanel && window._closeChainPanel()" class="text-slate-500 hover:text-white text-lg leading-none">&times;</button>
                </div>
                <div class="text-xs text-red-400">Failed to load: ${escHtml((err && err.message) || 'unknown error')}</div>`;
            }
            return;
        }

        if (!document.getElementById('ae-tone-panel-float')) return;

        try {

        // VST list is filled after first paint. Calling getChainState() before
        // innerHTML can freeze the UI forever if the native bridge blocks the JS
        // thread synchronously (timers then never run).
        const midiMappings = midiConfig?.mappings || {};
        const taCfg = readTaStore();
        /** Which switching UI is active: provider-managed chains win over legacy local mappings. */
        const panelMode = providerManaged ? 'provider' : (taCfg.enabled ? 'automation' : (isMidiMode ? 'midi' : 'bypass'));

        let html = `<div class="flex items-center justify-between mb-3">
            <span class="text-sm font-semibold text-slate-200">Tone Switching</span>
            <button type="button" onclick="window._closeChainPanel && window._closeChainPanel()" class="text-slate-500 hover:text-white text-lg leading-none">&times;</button>
        </div>`;

        if (toneNamesOrdered.length === 0) {
            const arrangementName = getCurrentArrangementName();
            const originalNames = await getOriginalToneNames(songKey, arrangementName);
            for (const n of originalNames) addToneUnique(n);
        }

        if (providerManaged) {
            html += `<div id="ae-provider-mode" class="mb-3">
                <div class="border-l-2 border-emerald-400 pl-3 mb-3">
                    <div class="text-[10px] uppercase tracking-wider text-slate-500 font-semibold mb-1">Chain Provider</div>
                    <div class="text-sm font-semibold text-slate-200">${escHtml(providerManaged.providerLabel)}</div>
                    <div class="text-[11px] text-slate-500">${providerManaged.toneCount || providerManaged.rows.length} mapped tone${(providerManaged.toneCount || providerManaged.rows.length) === 1 ? '' : 's'} for this song</div>
                </div>
                <div class="space-y-1 mb-3">${providerManaged.rows.map(row => {
                    const tone = String(row?.tone_key || row?.toneKey || '').trim() || 'Song default';
                    const rawLabel = String(row?.label || '').trim();
                    const label = providerManaged.providerId === 'rig_builder.effects' ? 'Full chain' : (rawLabel || providerManaged.providerLabel);
                    return `<div class="flex items-center gap-2 text-xs">
                        <span class="text-slate-400 w-24 truncate" title="${escHtml(tone)}">${escHtml(tone)}</span>
                        <span class="flex-1 text-emerald-300 truncate" title="${escHtml(label)}">${escHtml(label)}</span>
                    </div>`;
                }).join('')}</div>
                ${providerManaged.providerId === 'rig_builder.effects' ? '<button type="button" id="ae-open-rig-builder" class="px-3 py-1.5 rounded bg-emerald-600/50 hover:bg-emerald-500 text-xs text-slate-200">Open Rig Builder</button>' : ''}
            </div>`;
        } else {
            // Mode selector — Preset Switch | MIDI PC | Tone Automation (keyword routing from settings)
            html += `<div class="flex items-center gap-2 mb-3">
                <label class="text-xs text-slate-400">Mode:</label>
                <select id="ae-tone-mode" class="flex-1 bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs text-slate-300">
                    <option value="bypass" ${panelMode === 'bypass' ? 'selected' : ''}>Preset Switch</option>
                    <option value="midi" ${panelMode === 'midi' ? 'selected' : ''}>MIDI Program Change</option>
                    <option value="automation" ${panelMode === 'automation' ? 'selected' : ''}>Tone Automation</option>
                </select>
            </div>`;
        }

        if (!providerManaged && toneNamesOrdered.length > 0) {

            // Bypass mode — manual preset mapping per tone name
            html += `<div id="ae-bypass-mode" class="${panelMode === 'bypass' ? '' : 'hidden'}">`;
            html += '<div class="space-y-2 mb-3">';
            for (const tone of toneNamesOrdered) {
                if (!tone) continue;
                const mappedPreset = findMappingForTone(mappings, tone) || mappings[tone] || null;
                html += `<div class="flex items-center gap-2">
                    <span class="text-xs text-slate-400 w-24 truncate" title="${escHtml(tone)}">${escHtml(tone)}</span>
                    <select class="flex-1 bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs text-slate-300" data-tone="${escHtml(tone)}">
                        <option value="">-- none --</option>
                        ${presetNames.map(p => `<option value="${escHtml(p)}" ${mappedPreset === p ? 'selected' : ''}>${escHtml(p)}</option>`).join('')}
                    </select>
                </div>`;
            }
            html += '</div></div>';

            // Tone Automation — classifier defaults + optional session-only overrides (see *)
            html += `<div id="ae-automation-mode" class="${panelMode === 'automation' ? '' : 'hidden'}">`;
            html += `<p class="text-[11px] text-slate-500 mb-2 leading-snug">Targets from keywords (configure in audio settings). You may override presets per tone for this play only; <span class="text-slate-400">*</span> means different from automation. Closing the song resets overrides.</p>`;
            html += '<div class="space-y-2 mb-3">';
            for (const tone of toneNamesOrdered) {
                if (!tone) continue;
                const eff = getTaSessionEffectivePreset(tone, taCfg);
                const effPreset = eff.effectiveName || '';
                const catUpper = String(eff.category || '').toUpperCase();
                html += `<div class="flex items-center gap-2">
                    <span class="text-xs text-slate-400 w-24 truncate" title="${escHtml(tone)}">${escHtml(tone)}</span>
                    <select data-ta-override-tone="${escHtml(tone)}" class="flex-1 bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs text-slate-300">
                        <option value="">-- none --</option>
                        ${presetNames.map(p => `<option value="${escHtml(p)}" ${effPreset === p ? 'selected' : ''}>${escHtml(p)}</option>`).join('')}
                    </select>
                    <span data-ta-override-star class="text-amber-400 w-4 shrink-0 text-center text-sm font-bold leading-none" title="Preset differs from automation (this session only)">${eff.showStar ? '*' : ''}</span>
                    <span class="text-[10px] text-emerald-400/90 w-11 shrink-0 text-right font-medium" title="Classifier bucket">${escHtml(catUpper)}</span>
                </div>`;
            }
            html += '</div></div>';

            // MIDI PC mode — VST dropdown is filled after first paint (see hydrateChainVstOptions)
            html += `<div id="ae-midi-mode" class="${panelMode === 'midi' ? '' : 'hidden'}">`;
            html += `<div class="space-y-2 mb-3">
                <div class="flex items-center gap-2">
                    <span class="text-xs text-slate-400 w-20">VST:</span>
                    <select id="ae-midi-vst" class="flex-1 bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs text-slate-300">
                        <option value="">Loading plug-in list…</option>
                    </select>
                </div>
                <div class="flex items-center gap-2">
                    <span class="text-xs text-slate-400 w-20">Channel:</span>
                    <input type="number" id="ae-midi-ch" min="1" max="16" value="${midiConfig?.channel || 1}" class="w-16 bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs text-slate-300">
                </div>
            </div>`;
            html += '<div id="ae-midi-vst-hint" class="text-xs text-slate-500 mb-2"></div>';
            html += '<div class="space-y-1 mb-3">';
            for (const tone of toneNamesOrdered) {
                if (!tone) continue;
                html += `<div class="flex items-center gap-2">
                    <span class="text-xs text-slate-400 w-24 truncate" title="${escHtml(tone)}">${escHtml(tone)}</span>
                    <input type="number" min="0" max="127" value="${midiMappings[tone] ?? ''}" placeholder="PC#"
                        data-midi-tone="${escHtml(tone)}" class="w-16 bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs text-slate-300">
                </div>`;
            }
            html += '</div>';
            html += `<button id="ae-midi-save" class="px-3 py-1.5 rounded bg-emerald-600/50 hover:bg-emerald-500 text-xs text-slate-200">Save MIDI Mapping</button>`;
            html += '</div>';
        } else if (!providerManaged) {
            // Keep mode-section ids so the Mode dropdown can show/hide bodies even
            // when this arrangement exposes no tone rows yet.
            html += `<div id="ae-bypass-mode" class="${panelMode === 'bypass' ? '' : 'hidden'}"><p class="text-xs text-slate-500 italic">No tone information found for this song.</p></div>`;
            html += `<div id="ae-automation-mode" class="${panelMode === 'automation' ? '' : 'hidden'}"><p class="text-xs text-slate-500 italic mb-1">No tone names listed for this arrangement.</p><p class="text-[11px] text-slate-600">Automation still classifies from the song title when you play.</p></div>`;
            html += `<div id="ae-midi-mode" class="${panelMode === 'midi' ? '' : 'hidden'}"><p class="text-xs text-slate-500 italic">No tones to assign MIDI program numbers.</p></div>`;
        }

        if (!providerManaged) {
            html += `<label class="flex items-center gap-2 text-xs text-slate-400 cursor-pointer mb-2 mt-2">
                <input type="checkbox" class="accent-blue-500" id="ae-float-auto-switch" ${autoSwitchEnabled ? 'checked' : ''}>
                Auto-switch during playback
            </label>`;
        }
        html += `<div class="mt-3 pt-2 border-t border-slate-700/60">
            <div class="text-[10px] uppercase tracking-wider text-slate-500 font-semibold mb-1">Active Indicator</div>
            <div class="text-xs text-slate-300 font-medium min-h-[1rem]" id="ae-active-tone">Active: —</div>
        </div>`;

        panel.innerHTML = html;
        // #player.active is position:fixed (the whole window), which already
        // anchors absolute children. Never set an inline position on it: a
        // relative #player drops into the page flow next to the sidebar.
        if (player.style.position === 'relative') player.style.position = '';
        player.appendChild(panel);

        // Active indicator — shows the live tone state resolved through whichever
        // engine is currently driving `_toneSwitcher` (Tone Automation, manual
        // bypass mappings, or MIDI PC). When a preset is known, it's rendered as
        // `tone → preset` so users can verify their classification visually.
        const updateActiveToneLabel = () => {
            const el = document.getElementById('ae-active-tone');
            if (!el) return;
            const hw = window.highway || window._slopsmithHighway;
            const switcher = window._toneSwitcher;
            // Read the TA store once per tick and derive taOn from it so the 200ms
            // interval doesn't call readTaStore() (JSON.parse) more than once.
            const taCfg = readTaStore();
            const taOn = !!taCfg.enabled;

            let tNum = 0, changes = [], base = '';
            try {
                tNum = (hw && typeof hw.getTime === 'function') ? hw.getTime() : 0;
                changes = (hw && hw.getToneChanges) ? hw.getToneChanges() : [];
                base = (hw && hw.getToneBase) ? hw.getToneBase() : '';
            } catch (e) {
                // Highway not ready or threw; use empty tone data for this tick
            }
            const timelineTone = getActiveToneAtTime(tNum, changes, base);
            const switcherTone = String(switcher?.activeTone || '').trim();
            const activeTone = switcherTone || timelineTone || '';

            let presetName = '';
            if (switcher) {
                if (switcher.activePreset) {
                    presetName = String(switcher.activePreset);
                } else if (switcher.tonePresetNameMap && activeTone && switcher.tonePresetNameMap[activeTone]) {
                    // Use the name map directly — getPresets() re-parses JSON on every call so
                    // object-reference equality against tonePresetMap entries never matches.
                    presetName = switcher.tonePresetNameMap[activeTone];
                }
            }
            if (!presetName && taOn && activeTone) {
                const eff = getTaSessionEffectivePreset(activeTone, taCfg);
                if (eff.effectiveName) presetName = eff.effectiveName;
            }

            const prefix = taOn ? 'Active (TA):' : 'Active:';
            if (activeTone && presetName) {
                el.innerHTML = `<span class="text-slate-500">${prefix}</span> <span>${escHtml(activeTone)}</span> <span class="text-slate-500">→</span> <span class="text-blue-300">${escHtml(presetName)}</span>`;
            } else if (activeTone) {
                el.innerHTML = `<span class="text-slate-500">${prefix}</span> <span>${escHtml(activeTone)}</span>`;
            } else if (presetName) {
                el.innerHTML = `<span class="text-slate-500">${prefix}</span> <span class="text-blue-300">${escHtml(presetName)}</span>`;
            } else {
                el.innerHTML = `<span class="text-slate-500">${prefix}</span> <span class="text-slate-500">—</span>`;
            }
        };
        updateActiveToneLabel();
        panel._aeActiveToneInterval = setInterval(updateActiveToneLabel, 200);

        const openRigBuilder = panel.querySelector('#ae-open-rig-builder');
        if (openRigBuilder) {
            openRigBuilder.addEventListener('click', () => {
                window._closeChainPanel && window._closeChainPanel();
                if (typeof window.showScreen === 'function') window.showScreen('plugin-rig_builder');
            });
        }

        // Wire up select changes
        panel.querySelectorAll('select[data-tone]').forEach(sel => {
            sel.addEventListener('change', async (e) => {
                // Read the per-song bucket directly — getToneMappings() returns a merged
                // {global, ...song} object, and writing it back would bake global entries
                // into the song bucket, silently shadowing future global-mapping edits.
                const songBucket = { ...(readToneMappingsStore().songs[songKey] || {}) };
                if (e.target.value) songBucket[e.target.dataset.tone] = e.target.value;
                else delete songBucket[e.target.dataset.tone];
                saveToneMappings(songKey, songBucket);
                // Force bypass preloader to rebuild mapping during current playback
                window._toneMappingsDirty = true;
                try {
                    await applyToneMappingsNow(songKey, { forceBypass: true, changedTone: e.target.dataset.tone });
                } catch (err) {
                    console.error('[tone-switcher] Failed to apply mapping live:', err);
                }
            });
        });

        panel.querySelectorAll('select[data-ta-override-tone]').forEach(sel => {
            sel.addEventListener('change', async (e) => {
                const tone = e.target.dataset.taOverrideTone;
                const val = e.target.value;
                const cfg = readTaStore();
                const { presetName: autoP } = resolveTaPreset(tone, cfg);
                window._aeTaSessionOverrides = window._aeTaSessionOverrides || {};
                if (!val || val === autoP) delete window._aeTaSessionOverrides[tone];
                else window._aeTaSessionOverrides[tone] = val;

                const starEl = e.target.parentElement?.querySelector('[data-ta-override-star]');
                if (starEl) {
                    const eff = getTaSessionEffectivePreset(tone, readTaStore());
                    starEl.textContent = eff.showStar ? '*' : '';
                }

                const switcher = window._toneSwitcher;
                if (!switcher?.taSwitcher) return;
                const hw = window.highway || window._slopsmithHighway;
                const tNum = hw?.getTime ? hw.getTime() : 0;
                const changes = hw?.getToneChanges ? hw.getToneChanges() : [];
                const base = hw?.getToneBase ? hw.getToneBase() : '';
                const timelineTone = getActiveToneAtTime(tNum, changes, base);
                const switcherTone = String(switcher.activeTone || '').trim();
                const activeToneNow = switcherTone || timelineTone || '';
                if (String(activeToneNow) !== String(tone)) return;

                const eff = getTaSessionEffectivePreset(tone, readTaStore());
                const toLoad = eff.effectiveName;
                if (!toLoad) return;
                const ok = await loadPresetByName(toLoad);
                if (ok) switcher.activePreset = toLoad;
            });
        });

        // Mode dropdown — Preset Switch / MIDI Program Change / Tone Automation.
        // Tone Automation mode toggles `slopsmith-tone-automation.enabled` (settings UI has no duplicate toggle).
        const modeSelect = panel.querySelector('#ae-tone-mode');
        if (modeSelect) {
            modeSelect.addEventListener('change', async () => {
                const v = modeSelect.value;
                const bypassDiv = panel.querySelector('#ae-bypass-mode');
                const midiDiv = panel.querySelector('#ae-midi-mode');
                const autoDiv = panel.querySelector('#ae-automation-mode');

                if (v === 'midi') {
                    bypassDiv?.classList.add('hidden');
                    autoDiv?.classList.add('hidden');
                    midiDiv?.classList.remove('hidden');
                    const cur = readTaStore();
                    if (cur.enabled) {
                        cur.enabled = false;
                        writeTaStore(cur);
                        // Reuse deactivateToneAutomation() so the loadDefaultPreset fallback
                        // is conditional on whether manual mappings exist — avoids overwriting
                        // a chain that applyToneMappingsNow just configured for MIDI mode.
                        await deactivateToneAutomation();
                    }
                    window._toneMappingsDirty = true;
                } else if (v === 'automation') {
                    bypassDiv?.classList.add('hidden');
                    midiDiv?.classList.add('hidden');
                    autoDiv?.classList.remove('hidden');
                    saveMidiPCConfig(songKey, null);
                    const cur = readTaStore();
                    cur.enabled = true;
                    writeTaStore(cur);
                    window._toneMappingsDirty = true;
                    await activateToneAutomationForCurrentSong();
                    // Ensure the IIFE2 tone-change poller is running so TA reacts to
                    // subsequent tone changes immediately when enabled mid-song.
                    window._aeStartToneAutoSwitch?.();
                } else {
                    // Preset Switch (bypass)
                    bypassDiv?.classList.remove('hidden');
                    midiDiv?.classList.add('hidden');
                    autoDiv?.classList.add('hidden');
                    saveMidiPCConfig(songKey, null);
                    const cur = readTaStore();
                    if (cur.enabled) {
                        cur.enabled = false;
                        writeTaStore(cur);
                        await deactivateToneAutomation();
                    }
                    window._toneMappingsDirty = true;
                }
            });
        }

        // Wire MIDI save button
        const midiSaveBtn = panel.querySelector('#ae-midi-save');
        if (midiSaveBtn) {
            midiSaveBtn.addEventListener('click', () => {
                const vstSelect = panel.querySelector('#ae-midi-vst');
                const chInput = panel.querySelector('#ae-midi-ch');
                const midiInputs = panel.querySelectorAll('[data-midi-tone]');
                const mappingsObj = {};
                midiInputs.forEach(inp => {
                    if (inp.value !== '') mappingsObj[inp.dataset.midiTone] = parseInt(inp.value);
                });
                saveMidiPCConfig(songKey, {
                    mode: 'midi',
                    vstSlotId: vstSelect ? parseInt(vstSelect.value) : -1,
                    channel: chInput ? parseInt(chInput.value) : 1,
                    mappings: mappingsObj,
                });
                // Apply MIDI mode immediately
                window._toneMappingsDirty = true;
                const _liveApi = window.feedBackDesktop?.audio;
                const _midiMappings = mappingsObj;
                const _midiVstSlot = vstSelect ? parseInt(vstSelect.value) : -1;
                const _midiCh = chInput ? parseInt(chInput.value) : 1;
                window._toneSwitcher = {
                    activeTone: null,
                    midiMode: true,
                    switchToTone(name) {
                        if (name === this.activeTone) return;
                        const program = _midiMappings[name];
                        if (program !== undefined && _liveApi?.sendMidiToSlot) {
                            _liveApi.sendMidiToSlot(_midiVstSlot, 0, _midiCh, program);
                            console.log('[tone-switcher] MIDI PC:', name, '-> program', program);
                        }
                        this.activeTone = name;
                    }
                };
                console.log('[tone-switcher] Saved & activated MIDI config:', mappingsObj);
                midiSaveBtn.textContent = 'Saved!';
                setTimeout(() => { midiSaveBtn.textContent = 'Save MIDI Mapping'; }, 1500);
            });
        }

        // Wire auto-switch checkbox
        const cb = panel.querySelector('#ae-float-auto-switch');
        if (cb) cb.addEventListener('change', () => {
            autoSwitchEnabled = cb.checked;
            localStorage.setItem('slopsmith-tone-auto-switch', String(autoSwitchEnabled));
            if (!autoSwitchEnabled) stopToneMonitor();
        });

        // Fill VST dropdown after UI is visible. getChainState() may block the JS thread
        // synchronously; deferring avoids an endless "Loading..." on the whole panel.
        void (async function hydrateChainVstOptions() {
            const root = document.getElementById('ae-tone-panel-float');
            if (!root) return;
            const vstSelect = root.querySelector('#ae-midi-vst');
            const hint = root.querySelector('#ae-midi-vst-hint');
            if (!vstSelect) return;
            const apiLocal = window.feedBackDesktop?.audio;
            if (!apiLocal || typeof apiLocal.getChainState !== 'function') {
                vstSelect.innerHTML = '<option value="">(no audio bridge)</option>';
                return;
            }
            // Yield to the event loop so the browser can paint before we call into the
            // native bridge. getChainState() may block the JS thread synchronously, and
            // wrapping it in Promise.resolve() doesn't help — the call still evaluates
            // before any await. Yielding first ensures the UI is visible before the block.
            await new Promise(r => setTimeout(r, 0));
            let vstSlots = [];
            try {
                const chain = await Promise.race([
                    apiLocal.getChainState(),
                    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000))
                ]);
                if (Array.isArray(chain)) vstSlots = chain.filter(s => s.type === 0);
            } catch (e) {
                console.warn('[audio-engine] getChainState failed:', e.message || e);
                vstSelect.innerHTML = '<option value="">(unavailable)</option>';
                if (hint) hint.textContent = 'Could not load the VST list. Check the audio engine or try again.';
                return;
            }
            let cfg = null;
            try {
                cfg = getMidiPCConfig(songKey);
            } catch (e) { /* ignore */ }
            if (vstSlots.length === 0) {
                vstSelect.innerHTML = '<option value="">(no VST in chain)</option>';
                if (hint) hint.textContent = 'Load a VST in the audio panel, then reopen this panel.';
            } else {
                const esc = (t) => String(t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
                vstSelect.innerHTML = vstSlots.map(s =>
                    `<option value="${s.id}" ${cfg?.vstSlotId === s.id ? 'selected' : ''}>${esc(s.name)}</option>`
                ).join('');
                if (hint) hint.textContent = '';
            }
        })();

        } catch (err) {
            console.error('[audio-engine] Failed to render tone panel:', err);
            const stillThere = document.getElementById('ae-tone-panel-float');
            if (stillThere) {
                stillThere.innerHTML = `<div class="flex items-center justify-between mb-3">
                    <span class="text-sm font-semibold text-slate-200">Tone Switching</span>
                    <button type="button" onclick="window._closeChainPanel && window._closeChainPanel()" class="text-slate-500 hover:text-white text-lg leading-none">&times;</button>
                </div>
                <div class="text-xs text-red-400">Failed to load: ${escHtml((err && err.message) || 'unknown error')}</div>`;
            }
        }
    }

    // Playback lifecycle setup. Prefer playback:loading when available so tone
    // setup follows the redaction-safe playback domain instead of raw song ids.
    hookState.toneSetupLifecycle = {
        onLoading() {
            if (window._aeMarkSongTransition) window._aeMarkSongTransition(7000);
            stopToneMonitor();
            closeTonePanel();
        },
        onReady() {
            setTimeout(() => injectPlayerToneButton(), 500);
        },
    };
    function installToneSetupLifecycle() {
        if (hookState.toneSetupLifecycleInstalled || !window.slopsmith || typeof window.slopsmith.on !== 'function') return;
        hookState.toneSetupLifecycleInstalled = true;
        if (window.slopsmith.playback && typeof window.slopsmith.playback.registerObserver === 'function') {
            window.slopsmith.playback.registerObserver({
                observerId: 'audio_engine.tone-setup',
                kind: 'plugin',
                observes: ['loading', 'ready'],
                status: 'available',
            });
        }
        if (window.slopsmith.playback && window.slopsmith.playback.version === 1) {
            window.slopsmith.on('playback:loading', () => hookState.toneSetupLifecycle?.onLoading?.());
            window.slopsmith.on('playback:ready', () => hookState.toneSetupLifecycle?.onReady?.());
        } else {
            window.slopsmith.on('song:loading', () => hookState.toneSetupLifecycle?.onLoading?.());
            window.slopsmith.on('song:loaded', () => hookState.toneSetupLifecycle?.onReady?.());
            window.slopsmith.on('song:ready', () => hookState.toneSetupLifecycle?.onReady?.());
        }
    }
    installToneSetupLifecycle();

    // ── Tone Automation ────────────────────────────────────────────────────────
    /** Default keyword dictionaries for the Auto Classifier Filters. Each
     *  category accepts user-supplied custom keywords on top of these. */
    const TA_DEFAULT_KEYWORDS = {
        solo:     ['lead', 'solo'],
        dist:     ['dist', 'distortion', 'fuzz', 'gain', 'higain', 'highgain', 'dis'],
        od:       ['overdrive', 'od', 'drive', 'crunch', 'dirty', 'breakup', 'over'],
        clean:    ['clean', 'twang', 'chime', 'sparkle'],
        bass:     ['bass', 'bass gtr', 'bassgtr', 'bs'],
        acoustic: ['acoustic', 'acous', 'acc', 'ac'],
        mod:      ['wah', 'chorus', 'verb', 'reverb', 'delay', 'echo', 'trem', 'tremolo',
                   'phase', 'phaser', 'flange', 'flanger', 'filter', 'mod', 'fx'],
    };

    /** Highest priority wins when an input matches more than one category. */
    const TA_PRECEDENCE = ['solo', 'dist', 'od', 'clean', 'bass', 'acoustic', 'mod'];

    const TA_CATEGORY_LABELS = {
        solo: 'Solo', dist: 'Dist', od: 'OD',
        clean: 'Clean', bass: 'Bass', acoustic: 'Acoustic', mod: 'Mod',
    };

    const TA_TARGET_ROWS = [
        { key: 'clean',    label: 'Auto Clean Target' },
        { key: 'bass',     label: 'Auto Bass Target' },
        { key: 'acoustic', label: 'Auto Acoustic Target' },
        { key: 'od',       label: 'Auto OD Target' },
        { key: 'dist',     label: 'Auto Dist Target' },
        { key: 'mod',      label: 'Auto Mod Target' },
        { key: 'solo',     label: 'Auto Solo Target' },
        { key: 'idle',     label: 'Idle Target (fallback)' },
    ];

    function readTaStore() {
        try {
            const raw = JSON.parse(localStorage.getItem('slopsmith-tone-automation') || '{}') || {};
            const customKeywords = (raw.customKeywords && typeof raw.customKeywords === 'object' && !Array.isArray(raw.customKeywords)) ? raw.customKeywords : {};
            const targets = (raw.targets && typeof raw.targets === 'object' && !Array.isArray(raw.targets)) ? raw.targets : {};
            return { enabled: !!raw.enabled, customKeywords, targets };
        } catch (e) {
            return { enabled: false, customKeywords: {}, targets: {} };
        }
    }

    function writeTaStore(cfg) {
        localStorage.setItem('slopsmith-tone-automation', JSON.stringify({
            enabled: !!cfg?.enabled,
            customKeywords: cfg?.customKeywords && typeof cfg.customKeywords === 'object' ? cfg.customKeywords : {},
            targets: cfg?.targets && typeof cfg.targets === 'object' ? cfg.targets : {},
        }));
    }

    function parseTaKeywordList(value) {
        if (!value) return [];
        if (Array.isArray(value)) return value.map(v => String(v).trim()).filter(Boolean);
        return String(value).split(/[,\n;]+/).map(v => v.trim()).filter(Boolean);
    }

    function getTaCategoryKeywords(category, cfg) {
        const c = cfg || readTaStore();
        const defaults = TA_DEFAULT_KEYWORDS[category] || [];
        const custom = parseTaKeywordList(c.customKeywords?.[category]);
        return [...defaults, ...custom];
    }

    /** Builds a case-insensitive regex that matches any keyword anchored at a
     *  left word boundary (start of string or non-alphanumeric). The right side
     *  stays open so 'dist' matches 'distortion' and 'mod' matches 'modulator'.
     *  Longer keywords are tried first so 'distortion' wins over 'dist'.
     *  Results are memoized so callers on a tight interval (e.g. 200ms label update)
     *  don't re-compile identical regexes on every tick. */
    const _taRegexCache = new Map();
    function buildTaKeywordRegex(keywords) {
        const cleaned = (keywords || [])
            .map(k => String(k || '').trim().toLowerCase())
            .filter(Boolean);
        if (cleaned.length === 0) return null;
        cleaned.sort((a, b) => b.length - a.length);
        const cacheKey = cleaned.join('\x00');
        if (_taRegexCache.has(cacheKey)) return _taRegexCache.get(cacheKey);
        const escaped = cleaned.map(k => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        const re = new RegExp(`(?:^|[^a-z0-9])(?:${escaped.join('|')})`, 'i');
        if (_taRegexCache.size >= 50) _taRegexCache.delete(_taRegexCache.keys().next().value);
        _taRegexCache.set(cacheKey, re);
        return re;
    }

    function classifyTaCategory(input, cfg) {
        const text = String(input || '').toLowerCase();
        if (!text) return null;
        const c = cfg || readTaStore();
        for (const cat of TA_PRECEDENCE) {
            const re = buildTaKeywordRegex(getTaCategoryKeywords(cat, c));
            if (re && re.test(text)) return cat;
        }
        return null;
    }

    function resolveTaPreset(input, cfg) {
        const c = cfg || readTaStore();
        const cat = classifyTaCategory(input, c);
        const targets = c.targets || {};
        if (cat && targets[cat]) return { presetName: targets[cat], category: cat };
        return { presetName: targets.idle || null, category: 'idle' };
    }

    /** Session-only Chain overrides per tone (Tone Automation). Cleared on each new `playSong`. */
    if (typeof window._aeTaSessionOverrides !== 'object' || window._aeTaSessionOverrides === null) {
        window._aeTaSessionOverrides = {};
    }

    /** Effective preset for a tone name: classifier target ± optional modal override for this playback. */
    function getTaSessionEffectivePreset(toneName, cfg) {
        const t = String(toneName || '').trim();
        const c = cfg || readTaStore();
        const autoResolved = resolveTaPreset(t, c);
        const autoName = autoResolved.presetName || null;
        const ov = window._aeTaSessionOverrides;
        if (ov && Object.prototype.hasOwnProperty.call(ov, t)) {
            const m = ov[t];
            const effectiveName = (m !== undefined && m !== '') ? m : autoName;
            const showStar = effectiveName !== autoName;
            return {
                autoName,
                effectiveName,
                showStar,
                category: autoResolved.category,
            };
        }
        return {
            autoName,
            effectiveName: autoName,
            showStar: false,
            category: autoResolved.category,
        };
    }

    async function loadPresetByName(presetName) {
        if (!presetName) return false;
        const presets = getPresets();
        const preset = presets[presetName];
        if (!preset?.nativePreset) return false;
        const ok = await replaceChainWithPresetBlob(preset, `tone-automation:${presetName}`, { snapshot: false });
        if (!ok) console.error('[tone-automation] Failed to load preset:', presetName);
        return ok;
    }

    /** Drop-in replacement for `_toneSwitcher` that classifies tone names through
     *  the Tone Automation dictionaries and loads the matching target preset.
     *  Repeated calls that resolve to the same preset are no-ops to keep the
     *  audio chain stable while crossing tone-change boundaries. */
    class ToneAutomationSwitcher {
        constructor() {
            this.activeTone = null;
            this.activePreset = null;
            this.taSwitcher = true;
            this._switchLock = null;  // in-flight Promise; null when idle
            this._pendingTone = null; // latest request that arrived while locked (coalesced)
        }
        async switchToTone(name) {
            const input = String(name || '').trim();
            if (!input) return;
            this.activeTone = input;
            if (this._switchLock) {
                // A switch is already in progress — record latest request and let it drain.
                this._pendingTone = input;
                return;
            }
            // Drain: process the current request, then any coalesced pending one.
            let current = input;
            while (current) {
                this._pendingTone = null;
                this._switchLock = this._doSwitch(current);
                await this._switchLock;
                this._switchLock = null;
                current = this._pendingTone;
            }
        }
        async _doSwitch(input) {
            const cfg = readTaStore();
            const { effectiveName: presetName, autoName, category } = getTaSessionEffectivePreset(input, cfg);
            if (!presetName || presetName === this.activePreset) return;
            const ok = await loadPresetByName(presetName);
            if (ok) {
                this.activePreset = presetName;
                const tag = autoName !== presetName ? ' (session override)' : '';
                console.log('[tone-automation] tone:', input, '→', category, '→', presetName, tag);
            }
        }
    }

    /** Applies the appropriate target preset to a free-form input string (safe
     *  playback song key, tone name, or manual user text). When `force` is set, ignores
     *  the enabled toggle so the modal's "Apply" button can still trigger. */
    async function applyToneAutomationFor(input, options = {}) {
        const cfg = readTaStore();
        if (!cfg.enabled && !options.force) return false;
        const { presetName, category } = resolveTaPreset(input, cfg);
        if (!presetName) return false;
        const ok = await loadPresetByName(presetName);
        if (ok) console.log('[tone-automation] input:', input, '→', category, '→', presetName);
        return ok;
    }

    /** Installs a TA-driven `_toneSwitcher` for the loaded song. Called from
     *  playback lifecycle when Tone Automation Mode is on. Picks the initial
     *  preset from the song's base tone or falls back to the safe song key. */
    async function installTaSwitcherForSong(songKey, toneChanges, toneBase) {
        const cfg = readTaStore();
        if (!cfg.enabled) return false;
        const switcher = new ToneAutomationSwitcher();
        window._toneSwitcher = switcher;
        const initialInput = String(toneBase || songKey || '').trim();
        if (initialInput) await switcher.switchToTone(initialInput);
        return true;
    }

    function renderToneAutomationFilters() {
        const container = $('ae-ta-filters');
        if (!container) return;
        const cfg = readTaStore();
        container.innerHTML = '';
        for (const cat of TA_PRECEDENCE) {
            const defaults = TA_DEFAULT_KEYWORDS[cat] || [];
            const custom = parseTaKeywordList(cfg.customKeywords?.[cat]).join(', ');
            const wrap = document.createElement('div');
            wrap.className = 'rounded bg-slate-800/40 px-2 py-1.5';
            wrap.innerHTML = `
                <div class="flex items-baseline gap-2 mb-1">
                    <span class="text-xs font-medium text-slate-300 w-16 shrink-0">${escHtml(TA_CATEGORY_LABELS[cat])}</span>
                    <span class="text-[11px] text-slate-500 truncate" title="${escHtml(defaults.join(', '))}">defaults: ${escHtml(defaults.join(', '))}</span>
                </div>
                <input type="text"
                    data-ta-custom="${escHtml(cat)}"
                    placeholder="Custom keywords (comma-separated)"
                    value="${escHtml(custom)}"
                    class="w-full bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs text-slate-200">
            `;
            container.appendChild(wrap);
        }
        container.querySelectorAll('input[data-ta-custom]').forEach(inp => {
            inp.addEventListener('change', () => {
                const cur = readTaStore();
                cur.customKeywords = cur.customKeywords || {};
                cur.customKeywords[inp.dataset.taCustom] = inp.value;
                writeTaStore(cur);
            });
        });
    }

    function renderToneAutomationTargets() {
        const container = $('ae-ta-targets');
        if (!container) return;
        const cfg = readTaStore();
        const presetNames = Object.keys(getPresets());
        container.innerHTML = '';
        for (const row of TA_TARGET_ROWS) {
            const current = cfg.targets?.[row.key] || '';
            const div = document.createElement('div');
            div.className = 'flex items-center gap-2';
            div.innerHTML = `
                <span class="text-xs text-slate-400 w-32 shrink-0">${escHtml(row.label)}</span>
                <select data-ta-target="${escHtml(row.key)}" class="flex-1 bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs text-slate-200">
                    <option value="">-- none --</option>
                    ${presetNames.map(n => `<option value="${escHtml(n)}" ${current === n ? 'selected' : ''}>${escHtml(n)}</option>`).join('')}
                </select>
            `;
            container.appendChild(div);
        }
        container.querySelectorAll('select[data-ta-target]').forEach(sel => {
            sel.addEventListener('change', () => {
                const cur = readTaStore();
                cur.targets = cur.targets || {};
                if (sel.value) cur.targets[sel.dataset.taTarget] = sel.value;
                else delete cur.targets[sel.dataset.taTarget];
                writeTaStore(cur);
            });
        });
    }

    function renderToneAutomationSettings() {
        renderToneAutomationFilters();
        renderToneAutomationTargets();
    }

    async function activateToneAutomationForCurrentSong() {
        const songKey = getCurrentSongKey();
        const hw = window.highway || window._slopsmithHighway;
        const toneChanges = hw?.getToneChanges ? hw.getToneChanges() : [];
        const toneBase = hw?.getToneBase ? hw.getToneBase() : '';
        await installTaSwitcherForSong(songKey, toneChanges, toneBase);
    }

    async function deactivateToneAutomation() {
        window._toneSwitcher = null;
        const songKey = getCurrentSongKey();
        // Try to restore any manual tone mapping the user had configured first;
        // if there isn't one, fall back to the global default preset.
        // Check before the call — applyToneMappingsNow returns undefined regardless
        // of whether it applied a mapping, so we can't infer success after the fact.
        const hasMappings = Object.keys(getToneMappings(songKey)).length > 0;
        try { await applyToneMappingsNow(songKey, { force: true }); } catch (e) { /* ignore */ }
        if (!hasMappings) {
            await loadDefaultPreset('tone-automation-off');
        }
    }

    function setupToneAutomationSettingsEvents() {
        renderToneAutomationSettings();
    }

    /** Public hooks consumed by the playSong wrapper in IIFE 2 below and by the
     *  Chain modal toggle. */
    window._aeToneAutomation = {
        isEnabled: () => readTaStore().enabled,
        getConfig: readTaStore,
        getSessionEffectivePreset: getTaSessionEffectivePreset,
        clearSessionOverrides() {
            window._aeTaSessionOverrides = {};
        },
        setEnabled(value) {
            const cur = readTaStore();
            cur.enabled = !!value;
            writeTaStore(cur);
        },
        classify: classifyTaCategory,
        resolvePreset: resolveTaPreset,
        applyFor: applyToneAutomationFor,
        installSwitcherForSong: installTaSwitcherForSong,
        renderTargets: renderToneAutomationTargets,
        renderSettings: renderToneAutomationSettings,
        ToneAutomationSwitcher,
        TA_DEFAULT_KEYWORDS,
        TA_CATEGORY_LABELS,
        TA_TARGET_ROWS,
    };

    // ── Start ─────────────────────────────────────────────────────────────────
    init().then(() => {
        renderPresetList();
        renderToneAutomationSettings();
    }).catch(e => console.error('[audio-engine] init error:', e));

    // Install-once across re-evaluations (mirrors installToneSetupLifecycleHooks):
    // without the guard each re-evaluation stacks another listener pair, so one
    // song:ready would run N racing tone-mapping applies (each a clear+load
    // that also closes every open VST editor window).
    if (window.slopsmith?.on && !hookState.toneReapplyHooksInstalled) {
        hookState.toneReapplyHooksInstalled = true;
        let _reapplyDebounceTimer = null;
        let _reapplyFollowupTimer = null;
        const scheduleReapply = () => {
            window._toneMappingsDirty = true;
            const songKey = getCurrentSongKey();
            if (_reapplyDebounceTimer) clearTimeout(_reapplyDebounceTimer);
            if (_reapplyFollowupTimer) clearTimeout(_reapplyFollowupTimer);
            _reapplyDebounceTimer = setTimeout(() => {
                void applyToneMappingsNow(songKey).catch(e => console.warn('[tone-switcher] Reapply (debounce) failed:', e));
                void refreshTonePanelIfOpen();
            }, 600);
            _reapplyFollowupTimer = setTimeout(() => {
                void applyToneMappingsNow(songKey).catch(e => console.warn('[tone-switcher] Reapply (followup) failed:', e));
                void refreshTonePanelIfOpen();
            }, 1500);
        };
        window.slopsmith.on('arrangement:changed', scheduleReapply);
        window.slopsmith.on('song:ready', scheduleReapply);
    }
})();

// ── Chain button + tone auto-switch (runs outside IIFE so it works without audio API) ──
(function() {
    // Hook registry shared across re-evaluations; see the IIFE 1 comment for
    // why we don't preemptively clear toneAutoMonitor here.
    const hookState = window.__feedBackDesktopAudioHooks;
    let _lastTone = null;
    // Throttle the "_toneSwitcher not ready" warning — the tone monitor polls
    // at 50ms, so without this it would log every tick while the switcher is
    // unavailable. Logged once per not-ready episode; reset on a successful switch.
    let _toneSwitcherWarned = false;
    /** Song + arrangement — invalidates preload when switching Lead/Bass/etc. on the same file */
    let _preloadedToneCacheKey = null;

    // Reuse helpers from the audio-API IIFE — avoids duplicate implementations drifting apart.
    const normalizeSongKey = window._aeNormalizeSongKey || ((raw) => String(raw || '').replace(/\\/g, '/').trim());
    const getCurrentSongKey = window._aeGetCurrentSongKey || (() => normalizeSongKey(window._slopsmithPlaybackSettingsKey || window._currentSongFile || window._slopsmithSongKey || ''));
    const getToneChangeTime = window._aeGetToneChangeTime || ((tc) => { const t = tc?.t ?? tc?.time ?? tc?.timestamp ?? tc?.at; return Number.isFinite(t) ? t : Infinity; });

    function getTonePreloadCacheKey() {
        const sk = getCurrentSongKey();
        const arr = String(window.slopsmith?.currentSong?.arrangement || '').trim().toLowerCase();
        return `${sk}::${arr}`;
    }

    function showToneToast(name) {
        let toast = document.getElementById('tone-toast');
        if (!toast) {
            toast = document.createElement('div');
            toast.id = 'tone-toast';
            toast.style.cssText = 'position:fixed;top:60px;right:20px;z-index:9999;padding:8px 16px;border-radius:8px;background:rgba(234,88,12,0.9);color:white;font-size:13px;font-weight:600;pointer-events:none;transition:opacity 0.5s;opacity:0;';
            document.body.appendChild(toast);
        }
        toast.textContent = 'Tone: ' + name;
        toast.style.opacity = '1';
        clearTimeout(toast._timer);
        toast._timer = setTimeout(() => { toast.style.opacity = '0'; }, 2000);
    }

    // ── Monitor-mute suppression around song-load chain rebuilds ────────────
    // On song load the chain is emptied (clearChainForNewSong) then rebuilt by
    // the preload below. While the chain is empty the native engine's monitor
    // mute would silence the dry guitar. Suppress the mute for the rebuild
    // window so the guitar keeps sounding; resolve it once the chain settles.
    // The native side refcounts suppressions (SourceChain's monitor-mute
    // arbiter): true = acquire, false = release. This latch keeps the renderer
    // to AT MOST ONE outstanding suppression, because the guard below is
    // deliberately unpaired — resolveChainRebuildGuard() leaves the suppression
    // on when the rebuild produced an empty chain, and returns early without
    // releasing while a provider route is still resolving. Under the old latched
    // bool those were self-correcting (repeated trues were idempotent, any false
    // reset it). Against a refcount each one would leak a permanent +1, and
    // after a couple of song loads the count could never return to zero — monitor
    // mute would be silently dead for the rest of the session.
    let aeMonitorMuteSuppressionHeld = false;
    function aeSetMonitorMuteSuppressed(suppressed) {
        const want = !!suppressed;
        if (want === aeMonitorMuteSuppressionHeld) return;   // idempotent, like the old bool
        const api = window.feedBackDesktop?.audio;
        // Downlevel addon (no arbiter): nothing is ever acquired, so leave the
        // latch alone rather than recording a hold we don't have.
        if (typeof api?.setMonitorMuteSuppressed !== 'function') return;
        aeMonitorMuteSuppressionHeld = want;
        // The latch mirrors the NATIVE refcount, so it may only stay flipped if
        // the call actually landed. A rejected release that left the latch at
        // "released" would short-circuit every later release while the native
        // count stayed held — the same stuck-suppression bug, one level up. Roll
        // back on failure so the next call retries (and only if no newer call
        // has moved the latch on in the meantime).
        const rollback = () => {
            if (aeMonitorMuteSuppressionHeld === want) aeMonitorMuteSuppressionHeld = !want;
        };
        // setMonitorMuteSuppressed is async (ipcRenderer.invoke) — the sync
        // try/catch only covers a throwing call, so handle the returned
        // promise's rejection too (which also avoids an unhandled rejection).
        try {
            const r = api.setMonitorMuteSuppressed(want);
            if (r && typeof r.catch === 'function') r.catch(rollback);
        } catch (_) { rollback(); }
    }
    // Called by clearChainForNewSong (IIFE 1) and the preload below.
    window._aeBeginChainRebuildGuard = function () { aeSetMonitorMuteSuppressed(true); };

    const MONITOR_MUTE_HINT_DISMISSED_KEY = 'slopsmith-monitor-mute-hint-dismissed';
    function showMonitorMuteHint() {
        try { if (localStorage.getItem(MONITOR_MUTE_HINT_DISMISSED_KEY) === '1') return; } catch (_) {}
        let toast = document.getElementById('monitor-mute-hint');
        if (!toast) {
            toast = document.createElement('div');
            toast.id = 'monitor-mute-hint';
            toast.style.cssText = 'position:fixed;top:60px;right:20px;z-index:9999;max-width:320px;padding:10px 16px;border-radius:8px;background:rgba(180,83,9,0.95);color:white;font-size:12px;font-weight:600;transition:opacity 0.5s;pointer-events:auto;';

            const msg = document.createElement('div');
            msg.textContent = 'Monitor mute is on and no tone is loaded — add an amp/VST or load a preset to hear a processed tone.';
            msg.style.marginBottom = '8px';
            toast.appendChild(msg);

            const actions = document.createElement('div');
            actions.style.cssText = 'display:flex;justify-content:flex-end;gap:8px;';
            const mkBtn = (label, onClick) => {
                const b = document.createElement('button');
                // Explicit type='button' — HTML defaults to 'submit', which
                // would trigger form submission if this toast ever lands
                // inside a form ancestor.
                b.type = 'button';
                b.textContent = label;
                b.style.cssText = 'background:rgba(255,255,255,0.15);border:0;color:white;padding:4px 10px;border-radius:4px;cursor:pointer;font-size:11px;font-weight:600;';
                b.addEventListener('click', onClick);
                return b;
            };
            actions.appendChild(mkBtn('Dismiss', () => toast.remove()));
            actions.appendChild(mkBtn("Don't show again", () => {
                try { localStorage.setItem(MONITOR_MUTE_HINT_DISMISSED_KEY, '1'); } catch (_) {}
                toast.remove();
            }));
            toast.appendChild(actions);
            document.body.appendChild(toast);
        }
        toast.style.opacity = '1';
        toast.style.pointerEvents = 'auto';
        clearTimeout(toast._timer);
        toast._timer = setTimeout(() => {
            toast.style.opacity = '0';
            // Drop pointer-events with the fade so the invisible container can't
            // swallow clicks in the top-right corner of the app afterwards.
            toast.style.pointerEvents = 'none';
        }, 6000);
    }

    // Run once the rebuild has settled: if a real chain exists, restore normal
    // monitor-mute behaviour; if not, keep the dry guitar audible (leave the
    // suppression on) rather than silencing it, and tell the user why.
    async function resolveChainRebuildGuard() {
        const api = window.feedBackDesktop?.audio;
        if (!api) return;
        const providerRoute = window._aeInspectProviderManagedChain && window._aeInspectProviderManagedChain();
        if (providerRoute) {
            if (['selected', 'resolving', 'loading', 'fallback'].includes(providerRoute.state)) return;
            aeSetMonitorMuteSuppressed(false);
            return;
        }
        let slots = [];
        try { slots = await api.getChainState(); } catch (_) { slots = []; }
        if (Array.isArray(slots) && slots.length > 0) {
            aeSetMonitorMuteSuppressed(false);
        } else {
            let muted = true;
            try { muted = await api.isMonitorMuted(); } catch (_) { /* assume muted */ }
            if (muted) showMonitorMuteHint();
        }
    }

    // Delegate to the audio-API IIFE's implementation — avoids duplicate gain/UI logic drifting.
    // The _api parameter is accepted for call-site compatibility but ignored when delegating;
    // the first IIFE's version uses its own closure-scoped api (same underlying native object).
    function applyPresetGainLevels(_api, preset) {
        if (window._aeApplyPresetGainLevels) { window._aeApplyPresetGainLevels(preset); return; }
        // Fallback when first IIFE hasn't loaded yet (should not happen in normal flow).
        const inputLin = Number.isFinite(Number(preset?.inputGain)) ? Number(preset.inputGain) : 1;
        const outputLin = Number.isFinite(Number(preset?.outputGain)) ? Number(preset.outputGain) : 1;
        // Output gain → 'chain' (guitar-only) so a preset switch doesn't move
        // the song volume — consistent with the first IIFE's applyPresetGainLevels.
        if (_api?.setGain) { _api.setGain('input', inputLin); _api.setGain('chain', outputLin); }
    }

    function applyPresetNoiseGate(_api, preset) {
        if (window._aeApplyPresetNoiseGate) {
            window._aeApplyPresetNoiseGate(preset);
            return;
        }
        void _api;
        void preset;
    }

    function applyPresetTonePolish(_api, preset) {
        if (window._aeApplyPresetTonePolish) {
            window._aeApplyPresetTonePolish(preset);
            return;
        }
        void _api;
        void preset;
    }

    window._aeStartToneAutoSwitch = function() { startToneAutoSwitch(); };
    window._aeStopToneMonitor = function() {
        // Public teardown used by _applyToneMappingsImpl; clear both monitors so
        // the IIFE 1 toneSwitcher can't keep applying stale mappings either.
        if (hookState.toneMonitorInterval) { clearInterval(hookState.toneMonitorInterval); hookState.toneMonitorInterval = null; }
        if (hookState.toneAutoMonitor) { clearInterval(hookState.toneAutoMonitor); hookState.toneAutoMonitor = null; }
        window._toneAutoSwitchActive = false;
    };

    function startToneAutoSwitch() {
        if (hookState.toneAutoMonitor) clearInterval(hookState.toneAutoMonitor);
        _lastTone = null;
        _toneSwitcherWarned = false;  // fresh not-ready warning per monitor session
        window._toneAutoSwitchActive = true;

        hookState.toneAutoMonitor = setInterval(() => {
            const hw = window.highway || window._slopsmithHighway;
            if (!hw || !hw.getTime) return;

            const autoOn = localStorage.getItem('slopsmith-tone-auto-switch') === 'true';
            const taOn = window._aeToneAutomation?.isEnabled?.() === true;
            if (!autoOn && !taOn) {
                clearInterval(hookState.toneAutoMonitor);
                hookState.toneAutoMonitor = null;
                window._toneAutoSwitchActive = false;
                return;
            }

            const t = hw.getTime();
            const changes = hw.getToneChanges ? hw.getToneChanges() : [];
            const base = hw.getToneBase ? hw.getToneBase() : '';
            if (changes.length === 0) return;

            let activeTone = String(base || '').trim();
            for (const tc of changes) {
                if (getToneChangeTime(tc) <= t) {
                    const n = String(tc?.name || '').trim();
                    if (n) activeTone = n;
                } else break;
            }

            if (activeTone && activeTone !== _lastTone) {
                // Only mark the tone consumed once it is actually applied.
                // Updating _lastTone before the _toneSwitcher null-check would
                // permanently drop a switch that arrives during the startup
                // window before _toneSwitcher is installed — the next 50 ms
                // poll would see activeTone === _lastTone and skip it.
                if (window._toneSwitcher) {
                    _lastTone = activeTone;
                    showToneToast(activeTone);
                    window._toneSwitcher.switchToTone(activeTone);
                    _toneSwitcherWarned = false;
                } else if (!_toneSwitcherWarned) {
                    // Throttled: log once, not every 50ms poll.
                    _toneSwitcherWarned = true;
                    console.log('[tone-switcher] _toneSwitcher not ready — retrying until installed');
                }
            }
        }, 50);
    }

    hookState.toneAutoLifecycle = {
        prepare(songRef) {
            const detail = songRef && typeof songRef === 'object' ? songRef : { filename: songRef };
            const target = detail.target && typeof detail.target === 'object' ? detail.target : {};
            const settingsKey = normalizeSongKey(target.settingsKey || detail.settingsKey || '');
            const legacyFilename = detail.filename != null ? decodeURIComponent(detail.filename || '') : '';
            if (window._aeMarkSongTransition) window._aeMarkSongTransition(7000);
            if (hookState.toneAutoMonitor) { clearInterval(hookState.toneAutoMonitor); hookState.toneAutoMonitor = null; }
            window._toneAutoSwitchActive = false;
            window._aeDidClearChainForNewSong = false;
            window._aeClearingChainForNewSong = false;
            _lastTone = null;
            _toneSwitcherWarned = false;
            window._aeTaSessionOverrides = {};
            if (window._closeChainPanel) window._closeChainPanel();
            window._slopsmithPlaybackSettingsKey = settingsKey;
            window._currentSongFile = legacyFilename;
            window._slopsmithSongKey = settingsKey || normalizeSongKey(legacyFilename);
            if (settingsKey && legacyFilename && window._aeMigrateToneMappingsToPlaybackSettingsKey) {
                window._aeMigrateToneMappingsToPlaybackSettingsKey(settingsKey, legacyFilename);
            }
            hookState.toneAutoLoadGeneration = (hookState.toneAutoLoadGeneration || 0) + 1;
            hookState.toneAutoReadyGeneration = 0;
            // Reset preload tracking when the song file changes (not when only arrangement/track changes)
            const skNow = getCurrentSongKey();
            if (_preloadedToneCacheKey) {
                const cachedSongKey = _preloadedToneCacheKey.split('::')[0];
                if (cachedSongKey !== skNow) {
                    _preloadedToneCacheKey = null;
                    window._toneSwitcher = null;
                }
            }
        },

        ready() {
            const generation = hookState.toneAutoLoadGeneration || 0;
            if (!generation || hookState.toneAutoReadyGeneration === generation) return;
            hookState.toneAutoReadyGeneration = generation;

            // Tear down the menu/default chain after load (never await clearChain here — it can re-enter
            // the audio host during startup and crash). The timed preload below rebuilds song presets.
            setTimeout(() => {
            if (hookState.toneAutoLoadGeneration !== generation) return;
            if (window._aeClearChainForNewSong) {
                window._aeClearingChainForNewSong = true;
                void window._aeClearChainForNewSong().then((cleared) => {
                    // Only true when the chain was genuinely cleared — the
                    // skip path (chain preserved) must not set this flag, or
                    // a later preload would treat the preserved chain as
                    // already cleared and overlay processors onto it.
                    window._aeDidClearChainForNewSong = cleared === true;
                }).catch((e) => {
                    console.warn('[audio-engine] clearChainForNewSong failed:', e);
                }).finally(() => {
                    window._aeClearingChainForNewSong = false;
                });
            }
        }, 400);

        // Inject Chain button
        setTimeout(() => {
            if (hookState.toneAutoLoadGeneration !== generation) return;
            if (window._aeInjectPlayerToneButton) window._aeInjectPlayerToneButton();
        }, 500);

        // Start tone monitoring and preload presets after WebSocket delivers tone data
        setTimeout(async () => {
            if (hookState.toneAutoLoadGeneration !== generation) return;
            let shouldResolveChainRebuildGuard = false;
            try {
            // Only start the 50ms polling interval when at least one switching mode is on;
            // starting it unconditionally wastes cycles on localStorage + highway reads every
            // 50ms for songs where both auto-switch and Tone Automation are disabled.
            const autoOn = localStorage.getItem('slopsmith-tone-auto-switch') === 'true';
            const taOn = window._aeToneAutomation?.isEnabled?.() === true;
            if (autoOn || taOn) {
                startToneAutoSwitch();
            } else {
                if (hookState.toneAutoMonitor) { clearInterval(hookState.toneAutoMonitor); hookState.toneAutoMonitor = null; }
                window._toneAutoSwitchActive = false;
            }

            // Preload presets for tone switching
            const api = window.feedBackDesktop?.audio;
            const hw = window.highway || window._slopsmithHighway;
            if (!api || !hw) return;

            if (window._aeHasProviderManagedChain && window._aeHasProviderManagedChain()) {
                window._toneSwitcher = null;
                if (window._aeStopToneMonitor) window._aeStopToneMonitor();
                _preloadedToneCacheKey = null;
                console.log('[tone-switcher] Provider-managed audio-effects chain active — preserving chain, skipping legacy preset preload');
                return;
            }

            const songKeyPreflight = getCurrentSongKey();
            let midiPreflight = null;
            try {
                const rawMap = JSON.parse(localStorage.getItem('slopsmith-tone-mappings') || '{}') || {};
                midiPreflight = rawMap.midiPC?.[songKeyPreflight];
            } catch (e) { /* ignore */ }
            // MIDI PC mode talks to an existing VST slot — do not wipe the chain here (outer MIDI block
            // does not reload processors). Bypass / Tone Automation need a clean slate vs menu default.
            // Also skip when the 400ms clearChainForNewSong is in-flight or already completed —
            // _aeClearingChainForNewSong is set the moment the async clear begins; _aeDidClearChainForNewSong
            // is set on resolution. Checking both prevents a second clearChain racing with a slow first one,
            // which could crash some JUCE bridges. preloadForSong calls clearChain itself anyway.
            // Also skip when the song has no tone-switching configured —
            // clearing here would destroy a hand-built chain (e.g. a VST set
            // up in the Audio Engine panel) with nothing to replace it.
            const songNeedsRebuild = !window._aeSongShouldRebuildChain
                || window._aeSongShouldRebuildChain();
            const skipPreflightClear = (midiPreflight?.mode === 'midi' && Number(midiPreflight.vstSlotId) >= 0)
                || !!window._aeDidClearChainForNewSong
                || !!window._aeClearingChainForNewSong
                || !songNeedsRebuild;
            // When the song has no rebuildable tone-switching, skip the
            // bypass/no-timeline preload — not just the preflight clear.
            // That path can otherwise fall back to _aeLoadDefaultPreset(
            // 'tone-none'), which replaces the preserved hand-built chain.
            // Exemptions — must still run their own install path:
            //  - MIDI PC mode: talks to an existing VST slot, preload only
            //    sends program changes (no chain replacement).
            //  - Tone Automation enabled: installSwitcherForSong must run so
            //    category-based switching works even when
            //    songShouldRebuildChain() returned false (e.g. no `idle`
            //    target). The TA switcher loads presets itself; it does not
            //    hit the tone-none default-preset fallback below.
            const isMidiPcPreflight = midiPreflight?.mode === 'midi'
                && Number(midiPreflight.vstSlotId) >= 0;
            const taEnabled = window._aeToneAutomation?.isEnabled?.() === true;
            if (!songNeedsRebuild && !isMidiPcPreflight && !taEnabled) {
                // Tear down any switcher/monitor left over from a previous
                // song — mirrors the empty-mapping path in
                // _applyToneMappingsImpl. Nulling _toneSwitcher alone is not
                // enough: the tone monitor's 50ms interval would keep calling
                // the stale switcher against the new song's tone changes.
                window._toneSwitcher = null;
                if (window._aeStopToneMonitor) window._aeStopToneMonitor();
                _preloadedToneCacheKey = null;
                console.log('[tone-switcher] Song has no rebuildable tone-switching — keeping current chain, skipping preload');
                return;
            }
            // Track whether the chain has actually been cleared, so the bypass
            // preload below can skip a redundant clearChain. This must mean
            // "chain is in a cleared state", NOT merely "preflight was
            // skipped": when skipPreflightClear is true only because the song
            // has no rebuildable tone-switching (!songNeedsRebuild), nothing
            // cleared the chain — so a path that still reaches the bypass
            // preload (e.g. Tone Automation enabled but installSwitcherForSong
            // fails to install) must do its own clearChain rather than overlay
            // processors onto the preserved hand-built chain. The genuine
            // skip reasons (already-cleared / clearing-in-flight) only occur
            // with songNeedsRebuild true.
            const skippedBecauseExistingClear = songNeedsRebuild
                && (!!window._aeDidClearChainForNewSong || !!window._aeClearingChainForNewSong);
            shouldResolveChainRebuildGuard = skippedBecauseExistingClear;
            let chainClearedForLoad = skippedBecauseExistingClear;
            if (!skipPreflightClear) {
                try {
                    shouldResolveChainRebuildGuard = true;
                    if (window._aeBeginChainRebuildGuard) window._aeBeginChainRebuildGuard();
                    await api.clearChain();
                    chainClearedForLoad = true;
                    try {
                        localStorage.setItem('slopsmith-signal-chain', '[]');
                    } catch (e) { /* ignore */ }
                } catch (e) {
                    console.warn('[tone-switcher] preflight clearChain:', e);
                }
            }

            // Wait briefly for highway tone data to arrive (ws may still be connecting).
            let toneChanges = hw.getToneChanges ? hw.getToneChanges() : [];
            let toneBase = hw.getToneBase ? hw.getToneBase() : '';
            for (let attempt = 0; attempt < 6 && toneChanges.length === 0 && !toneBase; attempt++) {
                await new Promise(r => setTimeout(r, 500));
                toneChanges = hw.getToneChanges ? hw.getToneChanges() : [];
                toneBase = hw.getToneBase ? hw.getToneBase() : '';
            }

            const songKey = getCurrentSongKey();

            // Check for MIDI PC mode
            let allMappingsData = {};
            try { allMappingsData = JSON.parse(localStorage.getItem('slopsmith-tone-mappings') || '{}') || {}; }
            catch (e) { allMappingsData = {}; }
            const midiConfig = allMappingsData.midiPC?.[songKey];
            const wantsMidi = midiConfig?.mode === 'midi';

            // Invalidate the preload cache when mappings changed externally (MIDI save, preset change, etc.)
            if (window._toneMappingsDirty) { _preloadedToneCacheKey = null; window._toneMappingsDirty = false; }

            // Skip if already preloaded for this song+arrangement with the same mode AND timeline data is present.
            // Songs without tone_changes have a no-op switchToTone, so re-entry must force re-apply.
            const cacheKeyNow = getTonePreloadCacheKey();
            const hasTimelineForCacheCheck = (toneChanges?.length || 0) > 0 || !!toneBase;
            if (_preloadedToneCacheKey === cacheKeyNow && window._toneSwitcher && hasTimelineForCacheCheck) {
                const currentIsMidi = !!window._toneSwitcher.midiMode;
                if (currentIsMidi === wantsMidi) {
                    const tbTrim = String(toneBase || '').trim();
                    const tcArr = Array.isArray(toneChanges) ? toneChanges : [];
                    let effBase = tbTrim;
                    if (!effBase && tcArr.length > 0) {
                        const sorted = [...tcArr].filter(tc => String(tc?.name || '').trim())
                            .sort((a, b) => getToneChangeTime(a) - getToneChangeTime(b));
                        if (sorted.length) effBase = String(sorted[0].name).trim();
                    }
                    const switchKey = effBase || tbTrim;
                    window._toneSwitcher.switchToTone(switchKey);
                    const tpm = window._toneSwitcher.tonePresetMap;
                    const p = tpm && switchKey ? tpm[switchKey] : null;
                    if (p) {
                        applyPresetGainLevels(api, p);
                        applyPresetNoiseGate(api, p);
                        applyPresetTonePolish(api, p);
                    }
                    return;
                }
                // Mode changed — reset and re-preload
                _preloadedToneCacheKey = null;
                window._toneSwitcher = null;
            }
            if (_preloadedToneCacheKey === cacheKeyNow && !hasTimelineForCacheCheck) {
                _preloadedToneCacheKey = null;
                window._toneSwitcher = null;
            }

            // Tone Automation overrides both MIDI and bypass modes when enabled.
            // It installs a classifier-driven `_toneSwitcher`; the auto-switch
            // monitor above invokes it on every tone change.
            if (window._aeToneAutomation?.isEnabled?.()) {
                const installed = await window._aeToneAutomation.installSwitcherForSong(
                    getCurrentSongKey(), toneChanges, toneBase
                );
                if (installed) {
                    _preloadedToneCacheKey = getTonePreloadCacheKey();
                    startToneAutoSwitch();
                    console.log('[tone-automation] installed for song:', getCurrentSongKey());
                    return;
                }
            }

            console.log('[tone-switcher] Mode:', wantsMidi ? 'MIDI' : 'bypass', 'config:', JSON.stringify(midiConfig));

            if (midiConfig?.mode === 'midi' && midiConfig.vstSlotId >= 0) {
                // MIDI PC mode — send program changes to a single VST
                const midiMappings = midiConfig.mappings || {};
                window._toneSwitcher = {
                    activeTone: null,
                    midiMode: true,
                    switchToTone(name) {
                        console.log('[tone-switcher] switchToTone called:', name, 'current:', this.activeTone, 'midiMode:', this.midiMode);
                        if (name === this.activeTone) return;
                        const program = midiMappings[name];
                        const _api = window.feedBackDesktop?.audio;
                        console.log('[tone-switcher] program:', program, 'api:', !!_api, 'sendMidi:', !!_api?.sendMidiToSlot, 'slotId:', midiConfig.vstSlotId);
                        if (program !== undefined && _api?.sendMidiToSlot) {
                            _api.sendMidiToSlot(midiConfig.vstSlotId, 0, midiConfig.channel || 1, program);
                            console.log('[tone-switcher] MIDI PC SENT:', name, '-> program', program);
                        }
                        this.activeTone = name;
                    }
                };
                // Send initial PC for base tone
                const _apiInit = window.feedBackDesktop?.audio;
                if (midiMappings[toneBase] !== undefined && _apiInit?.sendMidiToSlot) {
                    _apiInit.sendMidiToSlot(midiConfig.vstSlotId, 0, midiConfig.channel || 1, midiMappings[toneBase]);
                }
                _preloadedToneCacheKey = getTonePreloadCacheKey();
                console.log('[tone-switcher] MIDI PC mode for:', Object.keys(midiMappings));
            } else {
                // Bypass-toggle mode — preload all presets
                const mappings = { ...(allMappingsData.global || {}), ...(allMappingsData.songs?.[songKey] || {}) };
                if (Object.keys(mappings).length === 0) return;

                const presets = window._aeGetPresets ? window._aeGetPresets() : {};
                const hasTimelineToneData = toneChanges.length > 0 || !!toneBase;
                if (!hasTimelineToneData) {
                    const toneNames = await window._aeGetOriginalToneNamesForCurrentArrangement?.(songKey) ?? [];
                    const lookup = (name) => (window._aeResolveTonePresetName
                        ? window._aeResolveTonePresetName(mappings, name)
                        : ((window._aeFindMappingForTone ? window._aeFindMappingForTone(mappings, name) : mappings[name]) || mappings['$default']));
                    const matchedTone = toneNames.find(n => !!lookup(n));
                    const selectedTone = matchedTone || '$default';
                    const firstNonDefaultKey = Object.keys(mappings).filter(k => k !== '$default')[0];
                    const presetName = lookup(selectedTone) || (firstNonDefaultKey ? mappings[firstNonDefaultKey] : null);
                    const preset = presetName ? presets[presetName] : null;
                    if (preset?.nativePreset) {
                        if (await window._aeReplaceChainWithPresetBlob?.(preset, 'preload-no-timeline', { snapshot: false })) {
                            console.log('[tone-switcher] Loaded mapped preset (no tone_changes):', selectedTone, '->', presetName);
                        }
                    } else if (window._aeLoadDefaultPreset) {
                        await window._aeLoadDefaultPreset('tone-none');
                    }
                    window._toneSwitcher = {
                        activeTone: selectedTone,
                        toneSlotMap: {},
                        switchToTone() { /* no timeline tones available for song */ }
                    };
                    _preloadedToneCacheKey = getTonePreloadCacheKey();
                    return;
                }

                const rawTc = Array.isArray(toneChanges) ? toneChanges : [];
                const tbTrim = String(toneBase || '').trim();
                const toneNameSet = new Set();
                if (tbTrim) toneNameSet.add(tbTrim);
                for (const tc of rawTc) {
                    const n = String(tc?.name || '').trim();
                    if (n) toneNameSet.add(n);
                }
                let effectiveBase = tbTrim;
                if (!effectiveBase && rawTc.length > 0) {
                    const sorted = [...rawTc]
                        .filter(tc => String(tc?.name || '').trim())
                        .sort((a, b) => getToneChangeTime(a) - getToneChangeTime(b));
                    if (sorted.length) effectiveBase = String(sorted[0].name).trim();
                }
                if (!effectiveBase && toneNameSet.size > 0) {
                    effectiveBase = toneNameSet.values().next().value;
                }

                if (toneNameSet.size === 0) {
                    console.warn('[tone-switcher] Bypass preload: no valid tone names');
                    _preloadedToneCacheKey = getTonePreloadCacheKey();
                    return;
                }

                if (!chainClearedForLoad) {
                    shouldResolveChainRebuildGuard = true;
                    if (window._aeBeginChainRebuildGuard) window._aeBeginChainRebuildGuard();
                    await api.clearChain();
                    chainClearedForLoad = true;
                }
                window._toneSwitcher = null;
                const toneSlotMap = {};
                const tonePresetMap = {};

                const lookupBypass = (name) => (window._aeResolveTonePresetName
                    ? window._aeResolveTonePresetName(mappings, name)
                    : ((window._aeFindMappingForTone ? window._aeFindMappingForTone(mappings, name) : mappings[name]) || mappings['$default']));
                for (const toneName of toneNameSet) {
                    const presetName = lookupBypass(toneName);
                    if (!presetName || !presets[presetName]) continue;
                    const preset = presets[presetName];
                    const slotIds = [];
                    const chainItems = getPresetItems(preset);
                    // Per-slot processor state lives only in the native preset
                    // blob (savePreset's chain[].state), parallel to `items`.
                    // NAM/IR are fully defined by their path; a VST also needs
                    // its getStateInformation() blob (params + loaded model)
                    // re-applied — loadVST() alone brings it up blank.
                    let nativeChain = [];
                    try {
                        const parsed = JSON.parse(preset.nativePreset || '{}').chain;
                        if (Array.isArray(parsed)) nativeChain = parsed;
                    } catch (_) { nativeChain = []; }
                    const _isRbStage = window._aeIsRigBuilderStage || (() => false);
                    for (let ci = 0; ci < chainItems.length; ci++) {
                        const item = chainItems[ci];
                        // Legacy polluted presets: skip Rig Builder stages a
                        // pre-fix build baked in. Skipping by index keeps the
                        // items ↔ nativeChain alignment for remaining pairs
                        // (mirrors loadPresetItemsWithState in IIFE 1).
                        if (_isRbStage(item) || _isRbStage(nativeChain[ci])) continue;
                        let slotId = -1;
                        if (item.type === 'NAM' && item.path) slotId = await api.loadNAMModel(item.path);
                        else if (item.type === 'IR' && item.path) slotId = await api.loadIR(item.path);
                        else if (item.type === 'VST' && item.path) slotId = await api.loadVST(item.path);
                        if (slotId >= 0) {
                            slotIds.push(slotId);
                            // Only apply the parallel native-chain entry when it
                            // exists, is a VST, and refers to the same plugin
                            // (path match) — guards against items/nativePreset
                            // blob drift applying a wrong state blob to a
                            // mismatched slot even when both positions are VSTs.
                            const nativeEntry = nativeChain[ci];
                            const entryAligned = nativeEntry
                                && Number(nativeEntry.type) === 0 // 0 = VST
                                && (!nativeEntry.path || !item.path
                                    || nativeEntry.path === item.path);
                            const st = entryAligned && nativeEntry.state;
                            if (item.type === 'VST' && st) {
                                try {
                                    // Return value is a feature-detect signal
                                    // (addon supports the call), not proof the
                                    // blob decoded/applied cleanly.
                                    const supported = await api.setSlotState(slotId, st);
                                    if (supported === false) {
                                        console.warn('[tone-switcher] setSlotState unsupported by native addon');
                                    }
                                } catch (e) { console.warn('[tone-switcher] setSlotState failed:', e); }
                            }
                        }
                    }
                    toneSlotMap[toneName] = slotIds;
                    tonePresetMap[toneName] = preset;
                    if (toneName !== effectiveBase && slotIds.length > 0) {
                        await api.setMultiBypass(slotIds.map(id => ({ slotId: id, bypassed: true })));
                    }
                }

                const initialPreset = tonePresetMap[effectiveBase];
                if (initialPreset) {
                    applyPresetGainLevels(api, initialPreset);
                    applyPresetNoiseGate(api, initialPreset);
                    applyPresetTonePolish(api, initialPreset);
                }

                window._toneSwitcher = {
                    activeTone: effectiveBase,
                    toneSlotMap,
                    tonePresetMap,
                    switchToTone(name) {
                        if (name === this.activeTone) return;
                        if (!this.toneSlotMap[name]) return;
                        const bypassList = [];
                        if (this.activeTone && this.toneSlotMap[this.activeTone]) {
                            for (const id of this.toneSlotMap[this.activeTone]) bypassList.push({ slotId: id, bypassed: true });
                        }
                        for (const id of this.toneSlotMap[name]) bypassList.push({ slotId: id, bypassed: false });
                        if (bypassList.length > 0) api.setMultiBypass(bypassList);
                        this.activeTone = name;
                        const newPreset = this.tonePresetMap?.[name];
                        if (newPreset) {
                            applyPresetGainLevels(api, newPreset);
                            applyPresetNoiseGate(api, newPreset);
                            applyPresetTonePolish(api, newPreset);
                        }
                        console.log('[tone-switcher] Switched to:', name);
                    }
                };
                _preloadedToneCacheKey = getTonePreloadCacheKey();
                console.log('[tone-switcher] Bypass mode preloaded:', Object.keys(toneSlotMap));
                if (autoOn) startToneAutoSwitch();
            }
            } catch (err) {
                console.error('[tone-switcher] Preload failed:', err);
            } finally {
                // Resolve only when this path actually started or inherited a
                // rebuild guard; skipped provider/no-rebuild paths should not
                // show an empty-chain monitor warning.
                if (shouldResolveChainRebuildGuard) await resolveChainRebuildGuard();
            }
        }, 800);
        },
    };

    function playbackEventPayload(event) {
        const detail = event && event.detail || {};
        return detail.payload || detail;
    }

    function installToneAutoLifecycle() {
        if (hookState.toneAutoLifecycleInstalled || !window.slopsmith || typeof window.slopsmith.on !== 'function') return;
        hookState.toneAutoLifecycleInstalled = true;
        if (window.slopsmith.playback && typeof window.slopsmith.playback.registerObserver === 'function') {
            window.slopsmith.playback.registerObserver({
                observerId: 'audio_engine.tone-automation',
                kind: 'plugin',
                observes: ['loading', 'ready', 'stopped', 'ended'],
                status: 'available',
            });
        }
        const onLoading = (event) => hookState.toneAutoLifecycle?.prepare?.(playbackEventPayload(event));
        const onReady = () => hookState.toneAutoLifecycle?.ready?.();
        if (window.slopsmith.playback && window.slopsmith.playback.version === 1) {
            window.slopsmith.on('playback:loading', onLoading);
            window.slopsmith.on('playback:ready', onReady);
        } else {
            window.slopsmith.on('song:loading', onLoading);
            window.slopsmith.on('song:loaded', onReady);
            window.slopsmith.on('song:ready', onReady);
        }
        const onFinished = () => {
            if (window._aeStopToneMonitor) window._aeStopToneMonitor();
            if (window._closeChainPanel) window._closeChainPanel();
            if (window._aeLoadDefaultPreset) void window._aeLoadDefaultPreset('song-stop');
        };
        if (window.slopsmith.playback && window.slopsmith.playback.version === 1) {
            window.slopsmith.on('playback:stopped', onFinished);
            window.slopsmith.on('playback:ended', onFinished);
        } else {
            window.slopsmith.on('song:stop', onFinished);
            window.slopsmith.on('song:ended', onFinished);
        }
    }
    installToneAutoLifecycle();

    // Re-run the shared Chain button owner check after startup and route changes.
    function tryInjectChainButton() {
        if (window._aeInjectPlayerToneButton) window._aeInjectPlayerToneButton();
    }
    function refreshChainButtonForRouteOwner() {
        setTimeout(tryInjectChainButton, 0);
    }
    window.addEventListener('rig-builder:tones-state', refreshChainButtonForRouteOwner);
    if (window.slopsmith && typeof window.slopsmith.on === 'function') {
        window.slopsmith.on('audio-effects:route-selected', refreshChainButtonForRouteOwner);
        window.slopsmith.on('audio-effects:changed', refreshChainButtonForRouteOwner);
        window.slopsmith.on('audio-effects:released', refreshChainButtonForRouteOwner);
        window.slopsmith.on('audio-effects:fallback', refreshChainButtonForRouteOwner);
    }
    // Allow app.js to finish initialising before querying the DOM.
    setTimeout(tryInjectChainButton, 0);
})();

// ── Update-downloaded restart banner (top-level, runs even without audio API) ──
// Subscribes to window.feedBackDesktop.update.onDownloaded and renders a
// persistent banner with a "Restart now" button. Degrades silently when the
// updater IPC namespace is unavailable (e.g. dev builds before the main slice
// lands, or unsupported platforms).
(function() {
    'use strict';
    const updateApi = window.feedBackDesktop?.update;
    if (!updateApi || typeof updateApi.onDownloaded !== 'function') return;

    const BANNER_ID = 'slopsmith-update-banner';

    // This IIFE re-runs if screen.js is re-evaluated. onDownloaded() returns an
    // unsubscribe fn — drop the listener a previous evaluation registered so
    // they don't pile up (renderUpdateBanner() de-dupes the DOM node, but the
    // listeners themselves would still leak).
    const hookState = window.__feedBackDesktopAudioHooks;
    if (typeof hookState.updateBannerUnsub === 'function') {
        try { hookState.updateBannerUnsub(); } catch (_) { /* defensive */ }
        hookState.updateBannerUnsub = null;
    }

    function renderUpdateBanner(payload) {
        // Avoid stacking duplicate banners if onDownloaded fires more than once.
        if (document.getElementById(BANNER_ID)) return;

        const banner = document.createElement('div');
        banner.id = BANNER_ID;
        banner.setAttribute('role', 'status');
        banner.style.cssText = [
            'position:fixed',
            'top:0',
            'left:0',
            'right:0',
            'z-index:99999',
            'padding:10px 16px',
            'background:linear-gradient(90deg,#1e3a8a,#4338ca)',
            'color:#fff',
            'font-size:13px',
            'font-family:system-ui,sans-serif',
            'display:flex',
            'align-items:center',
            'justify-content:space-between',
            'gap:12px',
            'box-shadow:0 2px 8px rgba(0,0,0,0.4)',
        ].join(';');

        const text = document.createElement('span');
        const version = payload && payload.version ? ` (${payload.version})` : '';
        text.textContent = `Update downloaded${version} — restart to apply.`;

        const actions = document.createElement('span');
        actions.style.cssText = 'display:flex;gap:8px;align-items:center';

        const restartBtn = document.createElement('button');
        restartBtn.textContent = 'Restart now';
        restartBtn.style.cssText = [
            'padding:4px 12px',
            'border-radius:4px',
            'background:#fff',
            'color:#1e3a8a',
            'border:none',
            'font-weight:600',
            'cursor:pointer',
            'font-size:13px',
        ].join(';');
        restartBtn.addEventListener('click', async () => {
            restartBtn.disabled = true;
            restartBtn.textContent = 'Restarting…';
            try {
                // apply() can resolve with { status: 'error' } instead of
                // throwing. On success the app quits, so reaching past this
                // with a non-error status is fine — only an error result
                // needs the button re-enabled for a retry.
                const result = await updateApi.apply();
                if (result?.status === 'error') {
                    console.warn('[updater] apply returned error:', result.message || 'unknown');
                    restartBtn.disabled = false;
                    restartBtn.textContent = 'Restart now';
                }
            } catch (e) {
                console.warn('[updater] apply failed:', e);
                restartBtn.disabled = false;
                restartBtn.textContent = 'Restart now';
            }
        });

        const dismissBtn = document.createElement('button');
        dismissBtn.textContent = 'Later';
        dismissBtn.setAttribute('aria-label', 'Dismiss update banner');
        dismissBtn.style.cssText = [
            'padding:4px 10px',
            'border-radius:4px',
            'background:transparent',
            'color:#fff',
            'border:1px solid rgba(255,255,255,0.4)',
            'cursor:pointer',
            'font-size:13px',
        ].join(';');
        dismissBtn.addEventListener('click', () => {
            banner.remove();
        });

        actions.appendChild(restartBtn);
        actions.appendChild(dismissBtn);
        banner.appendChild(text);
        banner.appendChild(actions);

        const insert = () => {
            if (document.body) document.body.appendChild(banner);
            else document.addEventListener('DOMContentLoaded', () => document.body.appendChild(banner), { once: true });
        };
        insert();
    }

    try {
        const unsub = updateApi.onDownloaded((payload) => {
            try {
                renderUpdateBanner(payload);
            } catch (e) {
                console.warn('[updater] renderUpdateBanner failed:', e);
            }
        });
        if (typeof unsub === 'function') hookState.updateBannerUnsub = unsub;
    } catch (e) {
        console.warn('[updater] onDownloaded subscribe failed:', e);
    }

    // Check on init for an already-downloaded update (e.g. the user restarted
    // the app without applying a pending update, or the update was downloaded
    // in a previous session). The onDownloaded event only fires when a download
    // completes in the *current* session, so we need an explicit status check
    // to catch pre-existing pending updates.
    try {
        void Promise.resolve(updateApi.getStatus()).then((status) => {
            if (status && status.status === 'downloaded' && status.pending && status.pending.version) {
                renderUpdateBanner({ version: status.pending.version, channel: status.channel });
            }
        }).catch((e) => {
            console.warn('[updater] getStatus on init failed:', e);
        });
    } catch (e) {
        console.warn('[updater] getStatus on init threw:', e);
    }
})();
