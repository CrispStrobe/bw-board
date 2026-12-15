// A loudspeaker on a GPIO through a series resistor (bw-board#885).
//
// An 8 Ω speaker cannot hang straight on a pin, so a tone lesson draws it the
// honest way: pin → 220 Ω → speaker → GND. Two defects made that silent or
// wrong:
//
// 1. setTone() looked only for a `buzzer` wired straight to the pin, so it
//    returned false for the speaker and buzzerTone() read {hz: 0}. The lookup
//    now follows the drawn net through series resistors to any sounder
//    (buzzer, speaker, earphone), preferring the one fewest resistors away.
//
// 2. A 440 Hz square on the pin read 1759 Hz, irregularity 0.86, noise. Every
//    pin edge runs an instantaneous (DC operating point) solve, which shorts
//    the coil inductance and so reported the final coil current at once; the
//    next accepted transient step, with the current continuous through Le, put
//    it back near zero. The speaker model fed that bogus sample to its pitch
//    tracker and got a rising, falling, rising triplet inside a microsecond at
//    every edge. The model now tracks accepted transient steps only.
//
// The direct buzzer cases are kept beside them: the wider lookup must not
// change what an unchanged bench answers.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BoardImpl } from '../src/board.js';
import { registerAllDevices } from '../src/register-all.js';

registerAllDevices();
const net = (id, ...ts) => ({ id, terminals: ts.map(([part, terminal]) => ({ part, terminal })) });
const P = (id, kind, params, terminals) => ({ id, kind, params, terminals });

/** MCU.d8 → R (220 Ω) → sounder → GND, the seat sb3-creator draws for `PIN speaker`. */
function seriesBench(kind = 'speaker', pinKind = 'mcu') {
    const b = new BoardImpl(5);
    b.setNetlist([P('G', 'gnd', {}, ['gnd']), P('MCU', pinKind, {}, ['d8', 'gnd']),
        P('R', 'resistor', { ohms: 220 }, ['a', 'b']), P('SPK', kind, {}, ['a', 'b'])],
    [net('p', ['MCU', 'd8'], ['R', 'a']), net('s', ['R', 'b'], ['SPK', 'a']),
        net('g', ['G', 'gnd'], ['SPK', 'b'], ['MCU', 'gnd'])]);
    b.setPower(true);
    return b;
}

/** VCC → buzzer → MCU.d8, the bench every tone example used before. */
function directBuzzer() {
    const b = new BoardImpl(5);
    b.setNetlist([P('VCC', 'vcc', {}, ['vcc']), P('MCU', 'mcu', {}, ['d8']), P('BZ', 'buzzer', {}, ['a', 'b'])],
        [net('n0', ['VCC', 'vcc'], ['BZ', 'a']), net('n1', ['BZ', 'b'], ['MCU', 'd8'])]);
    b.setPower(true);
    return b;
}

/** Toggle d8 at `hz` for `cycles` full periods. */
function square(b, hz, cycles) {
    const half = BigInt(Math.round(1e9 / (2 * hz)));
    let hi = false;
    let t = b.timeNs;
    for (let i = 0; i < 2 * cycles; i++) {
        hi = !hi;
        b.setPin('d8', 'pushpull', hi);
        t += half;
        b.advanceTo(t);
    }
}

describe('setTone reaches a sounder behind a series resistor (#885 bug 1)', () => {
    for (const kind of ['speaker', 'earphone', 'buzzer']) {
        it(`pin → 220 Ω → ${kind} → GND sounds the driven tone`, () => {
            const b = seriesBench(kind);
            assert.equal(b.setTone('d8', 440), true, `setTone found no ${kind} behind the resistor`);
            const tone = b.buzzerTone('SPK');
            assert.equal(tone.hz, 440);
            assert.equal(tone.on, true);
            assert.equal(tone.driven, true);
            b.setTone('d8', 0);
            assert.equal(b.buzzerTone('SPK').driven, undefined, 'zero hertz stops the driven tone');
        });
    }

    it('reaches it from a dev-board surface too', () => {
        const b = seriesBench('speaker', 'arduino_uno');
        assert.equal(b.setTone('d8', 523), true);
        assert.equal(b.buzzerTone('SPK').hz, 523);
    });

    it('a direct write takes the pin back from the timer', () => {
        const b = seriesBench('speaker');
        b.setTone('d8', 440);
        b.setPin('d8', 'pushpull', false);
        assert.notEqual(b.buzzerTone('SPK').driven, true, 'the driven tone survived a direct pin write');
    });

    it('does not cross a transistor or reach another pin', () => {
        const b = new BoardImpl(5);
        b.setNetlist([P('G', 'gnd', {}, ['gnd']), P('VCC', 'vcc', {}, ['vcc']), P('MCU', 'mcu', {}, ['d8', 'd9']),
            P('RB', 'resistor', { ohms: 1000 }, ['a', 'b']), P('Q', 'npn', {}, ['base', 'collector', 'emitter']),
            P('SPK', 'speaker', {}, ['a', 'b'])],
        [net('p', ['MCU', 'd8'], ['RB', 'a']), net('base', ['RB', 'b'], ['Q', 'base']),
            net('v', ['VCC', 'vcc'], ['SPK', 'a']), net('c', ['SPK', 'b'], ['Q', 'collector']),
            net('g', ['G', 'gnd'], ['Q', 'emitter'])]);
        assert.equal(b.setTone('d8', 440), false, 'a transistor is a driver, not a wire');
        assert.equal(seriesBench('speaker').setTone('d9', 440), false, 'd9 is not wired to the speaker');
        assert.equal(seriesBench('speaker').setTone('a', 440), false, 'a resistor terminal is not a pin');
    });

    it('a supply rail or a pull-down is not a series path', () => {
        // The speaker's return lead shares GND with the MCU's own gnd pin and
        // with a button's pull-down; neither is the pin that drives it.
        const b = new BoardImpl(5);
        b.setNetlist([P('G', 'gnd', {}, ['gnd']), P('MCU', 'arduino_uno', {}, ['d8', 'd2', 'gnd']),
            P('R', 'resistor', { ohms: 220 }, ['a', 'b']), P('SPK', 'speaker', {}, ['a', 'b']),
            P('RPD', 'resistor', { ohms: 10000 }, ['a', 'b']), P('BTN', 'button', {}, ['a', 'b'])],
        [net('p', ['MCU', 'd8'], ['R', 'a']), net('s', ['R', 'b'], ['SPK', 'a']),
            net('in', ['MCU', 'd2'], ['RPD', 'a'], ['BTN', 'a']),
            net('g', ['G', 'gnd'], ['SPK', 'b'], ['MCU', 'gnd'], ['RPD', 'b'], ['BTN', 'b'])]);
        assert.equal(b.setTone('d2', 440), false, 'a pull-down on the ground rail is not a series resistor');
        assert.equal(b.setTone('gnd', 440), false, 'the ground pin is not a tone pin');
        assert.equal(b.setTone('d8', 440), true);
        assert.equal(b.buzzerTone('SPK').hz, 440);
    });

    it('prefers the sounder fewest resistors away', () => {
        const b = new BoardImpl(5);
        b.setNetlist([P('G', 'gnd', {}, ['gnd']), P('MCU', 'mcu', {}, ['d8']),
            P('R', 'resistor', { ohms: 220 }, ['a', 'b']), P('SPK', 'speaker', {}, ['a', 'b']),
            P('BZ', 'buzzer', {}, ['a', 'b'])],
        [net('p', ['MCU', 'd8'], ['R', 'a'], ['BZ', 'a']), net('s', ['R', 'b'], ['SPK', 'a']),
            net('g', ['G', 'gnd'], ['SPK', 'b'], ['BZ', 'b'])]);
        assert.equal(b.setTone('d8', 440), true);
        assert.equal(b.buzzerTone('BZ').driven, true, 'the buzzer straight on the pin is the one sounded');
        assert.notEqual(b.buzzerTone('SPK').driven, true);
    });
});

describe('a square drive through the resistor reads its own pitch (#885 bug 2)', () => {
    for (const hz of [262, 440, 1000]) {
        it(`${hz} Hz toggles read ${hz} Hz, regular, not noise`, () => {
            const b = seriesBench('speaker');
            square(b, hz, 40);
            const tone = b.buzzerTone('SPK');
            assert.ok(Math.abs(tone.hz - hz) < hz * 0.005, `${hz} Hz square read ${tone.hz} Hz`);
            assert.equal(tone.on, true);
            assert.equal(tone.noise, false, `irregularity ${tone.irregularity}`);
            assert.ok(tone.irregularity < 0.01, `irregularity ${tone.irregularity}`);
            assert.ok(tone.level > 0, 'a driven speaker is audible');
        });
    }

    it('no two crossings closer than the audio band allows', () => {
        const b = seriesBench('speaker');
        square(b, 440, 40);
        const edges = b._deviceStates.get('SPK')._edges;
        for (let i = 1; i < edges.length; i++) {
            assert.ok(edges[i] - edges[i - 1] > 25_000n, `crossings ${edges[i - 1]} and ${edges[i]} are sub-audio-band apart`);
        }
    });
});

describe('the unchanged direct-buzzer bench answers as before', () => {
    it('setTone on a buzzer straight on the pin', () => {
        const b = directBuzzer();
        assert.equal(b.setTone('d8', 440), true);
        assert.deepEqual(b.buzzerTone('BZ'), { hz: 440, on: true, driven: true, sinceNs: b.timeNs });
    });

    it('toggling the pin reads the toggle frequency', () => {
        const b = directBuzzer();
        square(b, 440, 10);
        const tone = b.buzzerTone('BZ');
        assert.ok(Math.abs(tone.hz - 440) < 1, `440 Hz toggles read ${tone.hz}`);
        assert.equal(tone.on, true);
    });
});
