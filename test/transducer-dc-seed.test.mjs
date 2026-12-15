// A speaker or earphone driven by an ANALOGUE circuit: its pitch and loudness
// tracker must start from the coil's DC operating point.
//
// bw-board#887 (issue #885) stopped feeding the instantaneous event solve to
// the tone tracker. That solve shorts the coil inductance, so as a waveform
// sample it is wrong: at every GPIO edge it produced a bogus crossing triplet.
// But it was also the tracker's FIRST sample, and the tracker's 30 Hz
// high-pass started its DC estimate from it. That solve is exactly the coil's
// DC level. Without it the high-pass started at the first transient sample,
// a coil current at its switch-on value (0 A with the bias at 0.17-0.28 A).
// The DC estimate then lagged the bias for about 5 ms, the swing envelope
// swelled, and its hysteresis swallowed the crossings. sb3-creator's
// lab-npn-horn-follower read 0 Hz instead of 889 Hz at 6 ms;
// lab-one-transistor-radio's earphone current and lab-noise-hiss moved with it.
//
// The operating-point solve now seeds the high-pass (and nothing else). The
// GPIO case of #885 stays fixed; test/speaker-series-resistor-tone.test.mjs
// holds it.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BoardImpl } from '../src/board.js';
import { registerAllDevices } from '../src/register-all.js';

registerAllDevices();
const net = (id, ...ts) => ({ id, terminals: ts.map(([part, terminal]) => ({ part, terminal })) });
const P = (id, kind, params, terminals) => ({ id, kind, params, terminals });
const close = (a, e, tol, what) => assert.ok(Math.abs(a - e) <= tol, `${what}: ${a} vs ${e} (±${tol})`);

/** VCC → R → sounder → 900 Hz, 1 V sine → GND: a DC bias with a tone on it. */
function biased(kind, ohms) {
    const b = new BoardImpl(5);
    b.setNetlist([P('V', 'vcc', {}, ['vcc']), P('G', 'gnd', {}, ['gnd']), P('R', 'resistor', { ohms }, ['a', 'b']),
        P('S', kind, {}, ['a', 'b']), P('SIG', 'vsource', { wave: 'sine', freq: 900, amplitude: 1 }, ['pos', 'neg'])],
    [net('v', ['V', 'vcc'], ['R', 'a']), net('s', ['R', 'b'], ['S', 'a']), net('m', ['S', 'b'], ['SIG', 'pos']),
        net('g', ['SIG', 'neg'], ['G', 'gnd'])]);
    b.setPower(true);
    return b;
}

// [kind, series ohms, DC coil signal (A), |Z| at 900 Hz]: speaker 8 Ω + 0.2 mH,
// magnetic earphone 2000 Ω + 0.1 H (src/transducers.js defaults).
const CASES = [
    ['speaker', 10, 5 / 18, Math.hypot(18, 2 * Math.PI * 900 * 2e-4)],
    ['earphone', 1000, 5 / 3000, Math.hypot(3000, 2 * Math.PI * 900 * 0.1)],
];

describe('an analogue-driven transducer starts its tracker at the DC operating point', () => {
    for (const [kind, ohms, dc, z] of CASES) {
        it(`${kind}: the high-pass starts at the coil's DC level, not its switch-on current`, () => {
            const b = biased(kind, ohms);
            b.advanceTo(1000n);
            const mean = b._deviceStates.get('S')._mean;
            close(mean, dc, dc * 0.01, `${kind} DC estimate after 1 µs (A)`);
        });

        it(`${kind}: the tone's pitch and rms current on a DC bias`, () => {
            const b = biased(kind, ohms);
            b.advanceTo(80_000_000n);
            const tone = b.buzzerTone('S');
            close(tone.hz, 900, 2, `${kind} pitch (Hz)`);
            assert.equal(tone.noise, false);
            const rms = 1 / z / Math.SQRT2;
            close(tone.amps, rms, rms * 0.05, `${kind} AC current (A rms)`);
        });
    }

    it('the transistor horn (sb3-creator lab-npn-horn-follower) sounds 889 Hz at 6 ms', () => {
        const d = JSON.parse(readFileSync(new URL('./fixtures/npn-horn-follower.json', import.meta.url), 'utf8'));
        const b = new BoardImpl(5);
        b.setNetlist(d.parts, d.nets);
        b.setPower(true);
        b.setControl('button_10', 1);
        b.advanceTo(6_000_000n);
        const tone = b.buzzerTone('speaker_20');
        close(tone.hz, 889, 25, 'HIGH held: pitch (Hz)');
        assert.equal(tone.noise, false);
        close(tone.amps, 0.129, 0.01, 'speaker AC current (A rms)');
    });
});
