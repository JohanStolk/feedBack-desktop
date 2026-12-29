// Engine load + Magic Retune delay readout: the pure helper in
// src/renderer/screen.js between ES-PURE-BEGIN and ES-PURE-END.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadHelper() {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'screen.js'), 'utf8')
        .replace(/\r\n/g, '\n');
    const begin = src.indexOf('// ES-PURE-BEGIN');
    const end = src.indexOf('// ES-PURE-END');
    assert.ok(begin > 0 && end > begin, 'ES-PURE markers present');
    const ctx = {};
    vm.runInNewContext(src.slice(begin, end) + '\nthis.engineStatsView = engineStatsView; this.engineHudText = engineHudText; this.vtInputLeakWarning = vtInputLeakWarning;', ctx);
    return ctx;
}

const { engineStatsView: view, engineHudText: hudText, vtInputLeakWarning: leak } = loadHelper();
const base = {
    running: true, duplex: true, inputLoad: 0.23, inputPeak: 0.31, outputLoad: 0, outputPeak: 0,
    dropTune: { shifting: false, nowMs: 0, averageMs: 0, attackMs: 0, plucks: 0 },
};

test('nothing to show without stats or while stopped', () => {
    for (const st of [null, undefined, {}, { ...base, running: false }]) {
        const v = view(st, 0.9);
        assert.equal(v.cpu, '');
        assert.equal(v.delay, '');
        assert.equal(v.level, 'ok');
    }
});

test('load as a percentage with the recent peak', () => {
    const v = view(base, 0.4);
    assert.equal(v.cpu, 'CPU 23% · peak 40%');
    assert.equal(v.level, 'ok');
    assert.equal(view(base, 0).cpu, 'CPU 23% · peak 31%', 'the poll\'s own peak counts too');
    assert.equal(view({ ...base, inputLoad: 0.0028, inputPeak: 0.0046 }, 0).cpu, 'CPU 0.3% · peak 0.5%',
        'one decimal below 10 %');
});

test('split mode: the busier device callback counts', () => {
    const v = view({ ...base, duplex: false, outputLoad: 0.55, outputPeak: 0.6 }, 0);
    assert.equal(v.cpu, 'CPU 55% · peak 60%');
    assert.equal(v.level, 'warn');
});

test('levels: amber from 50 %, red from 80 % peak', () => {
    assert.equal(view(base, 0.49).level, 'ok');
    assert.equal(view(base, 0.5).level, 'warn');
    assert.equal(view(base, 0.8).level, 'high');
    assert.equal(view({ ...base, inputLoad: 1.3, inputPeak: 1.6 }, 0).cpu, 'CPU 130% · peak 160%');
});

test('Magic Retune delay only while shifting, attack once measured', () => {
    const shifting = { ...base, dropTune: { shifting: true, nowMs: 9.8, averageMs: 11.04, attackMs: 0, plucks: 0 } };
    assert.equal(view(shifting, 0).delay, 'Magic Retune +11.0 ms');
    const primed = { ...shifting, dropTune: { ...shifting.dropTune, attackMs: 6.26, plucks: 12 } };
    assert.equal(view(primed, 0).delay, 'Magic Retune +11.0 ms (attack 6.3 ms)');
    const off = { ...base, dropTune: { shifting: false, nowMs: 0, averageMs: 11, attackMs: 6, plucks: 12 } };
    assert.equal(view(off, 0).delay, '');
});

test('shifting before a note is heard: no figure yet', () => {
    const v = view({ ...base, dropTune: { shifting: true, nowMs: 10.4, averageMs: 0, attackMs: 0, plucks: 0 } }, 0);
    assert.equal(v.delayWaiting, true);
    assert.equal(v.delayMs, '');
    assert.equal(v.delay, 'Magic Retune: play a note to measure the delay');
    assert.equal(hudText(v), '', 'no HUD line for it');
});

test('garbage values read as zero', () => {
    const v = view({ running: true, inputLoad: 'x', inputPeak: NaN, dropTune: { shifting: true, averageMs: null } }, undefined);
    assert.equal(v.cpu, 'CPU 0.0% · peak 0.0%');
    assert.equal(v.delayWaiting, true);
    assert.equal(v.delayMs, '');
});

test('HUD line: only warnings, so it stays clear of the chord names', () => {
    const shifting = view({ ...base, dropTune: { shifting: true, averageMs: 7.06, attackMs: 0, plucks: 0 } }, 0);
    assert.equal(hudText(shifting), '', 'shifting at a normal load: nothing');
    assert.equal(hudText(view(base, 0.6)), '', 'amber load: still nothing');
    assert.equal(hudText(view(base, 0.8)), 'CPU 23% · peak 80%', 'red load: the CPU figures');
    assert.equal(hudText(view(null, 0)), '', 'engine stopped');
});

test('unshifted-input warning: NAM browser amp is certain, other streams are a hint', () => {
    assert.deepEqual({ ...leak(false, true, 3) }, { level: '', text: '' }, 'Magic Retune off: nothing to warn');
    assert.deepEqual({ ...leak(true, false, 0) }, { level: '', text: '' });
    const nam = leak(true, true, 1);
    assert.equal(nam.level, 'high');
    assert.match(nam.text, /NAM Tone plays your input unshifted/);
    const other = leak(true, false, 2);
    assert.equal(other.level, 'warn');
    assert.match(other.text, /^⚠ 2 raw input streams open/);
    assert.match(leak(true, false, 1).text, /^⚠ 1 raw input stream open/);
    assert.equal(hudText(view(base, 0), nam), nam.text, 'the leak warning alone');
    assert.equal(hudText(view(base, 0.9), nam), `CPU 23% · peak 90% · ${nam.text}`);
});

test('separate figures for the large stats panel', () => {
    const empty = view(null, 0);
    assert.equal(empty.cpuNow, '');
    assert.equal(empty.delayMs, '');
    assert.equal(empty.peakFrac, 0);

    const v = view({ ...base, inputLoad: 0.0377, inputPeak: 0.05 }, 0.061);
    assert.equal(v.cpuNow, '3.8%');
    assert.equal(v.cpuPeak, '6.1%');
    assert.equal(v.peakFrac, 0.061);
    assert.equal(v.delayMs, '', 'no delay while not shifting');
    assert.equal(v.attackMs, '');

    const shifting = view({ ...base, dropTune: { shifting: true, averageMs: 7.42, attackMs: 1.31, plucks: 12 } }, 0);
    assert.equal(shifting.delayMs, '7.4');
    assert.equal(shifting.attackMs, '1.3');
    assert.equal(shifting.delay, 'Magic Retune +7.4 ms (attack 1.3 ms)', 'the HUD text is unchanged');

    const noPlucks = view({ ...base, dropTune: { shifting: true, averageMs: 8.3, attackMs: 0, plucks: 0 } }, 0);
    assert.equal(noPlucks.delayMs, '8.3');
    assert.equal(noPlucks.attackMs, '', 'no attack figure before the first pluck');

    assert.equal(view({ ...base, inputLoad: 1.4, inputPeak: 1.6 }, 0).peakFrac, 1, 'the bar stops at full');
});

test('engineStatsView: the running buffer and rate', () => {
    const base = { running: true, inputLoad: 0.03, inputPeak: 0.04 };
    assert.equal(view({ ...base, sampleRate: 48000, inputBuffer: 128 }, 0).buffer, 'Buffer 128 (2.7 ms) · 48 kHz');
    assert.equal(view({ ...base, sampleRate: 44100, inputBuffer: 64 }, 0).buffer, 'Buffer 64 (1.5 ms) · 44.1 kHz');
    assert.equal(view({ ...base, duplex: false, sampleRate: 48000, inputBuffer: 128, outputBuffer: 512 }, 0).buffer,
        'Buffer in 128 (2.7 ms) · out 512 (10.7 ms) · 48 kHz', 'split mode: both devices');
    assert.equal(view({ ...base, duplex: false, sampleRate: 48000, inputBuffer: 256, outputBuffer: 256 }, 0).buffer,
        'Buffer 256 (5.3 ms) · 48 kHz', 'the same buffer on both: one figure');
    assert.equal(view(base, 0).buffer, '', 'an older addon without the fields: no line');
    assert.equal(view({ running: false, sampleRate: 48000, inputBuffer: 128 }, 0).buffer, '', 'not running: no line');
});
