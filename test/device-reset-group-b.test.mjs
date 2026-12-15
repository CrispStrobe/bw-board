// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {BoardImpl} from '../src/board.js';
import {registerAllDevices} from '../src/register-all.js';

registerAllDevices();

// reset() starts a new run from rest at t = 0 (test/precision-opamp-reset.test.mjs).
// Every device model below kept part of its timeline (a last-update instant,
// a pending deadline, a pulse's rising edge, an integrator's tally) or a
// run-from-rest quantity (a spinning rotor, a hot filament, a closed relay)
// across that reset. Each test runs a board, resets it, replays the start of
// a run and compares it with a fresh board doing the same.
const net = (id, ...terminals) => ({id, terminals: terminals.map(([part, terminal]) => ({part, terminal}))});
const P = (id, kind, params, terminals) => ({id, kind, params, terminals});
const close = (a, e, tol, what) => assert.ok(Math.abs(a - e) <= tol, `${what}: ${a} vs ${e} (±${tol})`);
const closeTrace = (got, want, tol, what) => {
    assert.equal(got.length, want.length);
    got.forEach((g, i) => close(g, want[i], tol, `${what} [${i}]`));
};

/** A fresh board, and one that ran `runNs`, then was reset. */
function freshAndReset(build, runNs, beforeReset = () => {}) {
    const fresh = build();
    const board = build();
    board.advanceTo(runNs);
    beforeReset(board);
    board.reset();
    return {fresh, board};
}

// ─── Motors ─────────────────────────────────────────────────────────────

function motorOn(kind, terminals = ['a', 'b']) {
    const b = new BoardImpl(5);
    b.setNetlist([P('G', 'gnd', {}, ['gnd']), P('V', 'vsource', {volts: 5}, ['pos', 'neg']), P('M', kind, {}, terminals)],
        [net('g', ['G', 'gnd'], ['V', 'neg'], ['M', 'b']), net('p', ['V', 'pos'], ['M', 'a'])]);
    b.setPower(true);
    return b;
}
const motorTrace = (b, step = 1_000_000n, n = 6) => Array.from({length: n}, () => {
    b.advanceTo(b.timeNs + step);
    return b.getDeviceState('M').velocity;
});

for (const [kind, terminals] of [['gearmotor', ['a', 'b']], ['dc_motor_encoder', ['a', 'b', 'enc_a', 'enc_b']]]) {
    test(`${kind}: a reset rotor starts from rest on the new clock`, () => {
        const {fresh, board} = freshAndReset(() => motorOn(kind, terminals), 500_000_000n);
        const s = board.getDeviceState('M');
        assert.equal(s.velocity, 0, 'a new run starts from rest');
        assert.ok(!(s._angleAtSec * 1e9 > Number(board.timeNs)), 'shaft-angle stamp must not lie in the future');
        closeTrace(motorTrace(board), motorTrace(fresh), 1e-9, `${kind} velocity`);
    });
}

// ─── Relays ─────────────────────────────────────────────────────────────

for (const [kind, terminals] of [
    ['relay', ['coil_a', 'coil_b', 'com', 'nc', 'no']],
    ['relay_dpdt', ['coil_a', 'coil_b', 'com1', 'nc1', 'no1', 'com2', 'nc2', 'no2']],
]) {
    test(`${kind}: a reset relay pulls in again after its switch time, from rest`, () => {
        const build = () => {
            const b = new BoardImpl(5);
            b.setNetlist([P('G', 'gnd', {}, ['gnd']), P('V', 'vsource', {volts: 5}, ['pos', 'neg']), P('K', kind, {}, terminals)],
                [net('g', ['G', 'gnd'], ['V', 'neg'], ['K', 'coil_b']), net('p', ['V', 'pos'], ['K', 'coil_a'])]);
            b.setPower(true);
            return b;
        };
        const {fresh, board} = freshAndReset(build, 50_000_000n);
        const trace = b => [1_000_000n, 3_000_000n, 10_000_000n].map(t => { b.advanceTo(t); return b.getDeviceState('K').energized; });
        assert.deepEqual(trace(board), trace(fresh));
    });
}

// ─── Servo ──────────────────────────────────────────────────────────────

test('servo: a reset mid-pulse decodes the new run\'s first pulse, slewing from centre', () => {
    const build = () => {
        const b = new BoardImpl(5);
        b.setNetlist([P('VCC', 'vcc', {}, ['vcc']), P('GND', 'gnd', {}, ['gnd']),
            P('S', 'servo', {minPulseUs: 1000, maxPulseUs: 2000, maxAngle: 180}, ['signal', 'vcc', 'gnd']),
            P('MCU', 'mcu', {}, ['P1.0'])],
        [net('vcc', ['VCC', 'vcc'], ['S', 'vcc']), net('gnd', ['GND', 'gnd'], ['S', 'gnd']), net('sig', ['MCU', 'P1.0'], ['S', 'signal'])]);
        return b;
    };
    const pulse = (b, startNs, widthNs) => {
        b.advanceTo(startNs);
        b.setPin('P1.0', 'pushpull', true);
        b.advanceTo(startNs + widthNs);
        b.setPin('P1.0', 'pushpull', false);
    };
    const run = b => {
        const angles = [];
        for (let k = 0n; k < 5n; k++) {
            pulse(b, k * 20_000_000n + 1_000_000n, 1_800_000n);
            b.advanceTo((k + 1n) * 20_000_000n);
            angles.push(b.getDeviceState('S').actualAngle);
        }
        return angles;
    };
    const fresh = build();
    const board = build();
    run(board);
    board.advanceTo(600_000_000n);
    // Reset in the middle of a pulse.
    board.setPin('P1.0', 'pushpull', true);
    board.advanceTo(600_500_000n);
    board.reset();
    closeTrace(run(board), run(fresh), 1e-9, 'servo angle');
});

// ─── Stepper ────────────────────────────────────────────────────────────

test('stepper: the first phase after a reset is not a step', () => {
    const pins = ['P1.0', 'P1.1', 'P1.2', 'P1.3'];
    const build = () => {
        const b = new BoardImpl(5);
        b.setNetlist([P('VCC', 'vcc', {}, ['vcc']), P('GND', 'gnd', {}, ['gnd']),
            P('M', 'stepper', {}, ['coil1', 'coil2', 'coil3', 'coil4', 'com']), P('MCU', 'mcu', {}, pins)],
        [net('vcc', ['VCC', 'vcc'], ['M', 'com']), net('gnd', ['GND', 'gnd']),
            ...pins.map((p, i) => net(`c${i + 1}`, ['MCU', p], ['M', `coil${i + 1}`]))]);
        return b;
    };
    const phase = (b, i) => {
        pins.forEach((p, k) => b.setPin(p, 'pushpull', k !== i));
        b.advanceTo(b.timeNs + 5_000_000n);
    };
    const fresh = build();
    const board = build();
    for (const i of [0, 1, 2, 3, 0, 1]) phase(board, i);
    assert.ok(board.getDeviceState('M').stepCount > 0, 'the first run stepped');
    board.reset();
    for (const b of [board, fresh]) { phase(b, 2); phase(b, 3); }
    assert.equal(fresh.getDeviceState('M').stepCount, 1);
    assert.equal(board.getDeviceState('M').stepCount, fresh.getDeviceState('M').stepCount);
    assert.equal(board.getDeviceState('M').angle, fresh.getDeviceState('M').angle);
});

// ─── Light bulb (filament) ──────────────────────────────────────────────

test('light_bulb: a reset filament starts cold, with the switch-on inrush', () => {
    const build = () => {
        const b = new BoardImpl(5);
        b.setNetlist([P('G', 'gnd', {}, ['gnd']), P('V', 'vsource', {volts: 5}, ['pos', 'neg']),
            P('L', 'light_bulb', {filament: true, ohms: 50}, ['a', 'b'])],
        [net('g', ['G', 'gnd'], ['V', 'neg'], ['L', 'b']), net('p', ['V', 'pos'], ['L', 'a'])]);
        b.setPower(true);
        return b;
    };
    const {fresh, board} = freshAndReset(build, 500_000_000n);
    const trace = b => [1_000_000n, 5_000_000n, 20_000_000n].map(t => { b.advanceTo(t); return b.getDeviceState('L')._rNow; });
    const want = trace(fresh);
    assert.ok(want[0] < 10, `fresh filament starts cold: ${want[0]} Ohm`);
    closeTrace(trace(board), want, 1e-9, 'filament resistance');
});

// ─── 555 free-running fallback ──────────────────────────────────────────

test('timer_555: the params-frequency oscillator keeps running after a reset', () => {
    const build = () => {
        const b = new BoardImpl(5);
        b.setNetlist([P('G', 'gnd', {}, ['gnd']), P('V', 'vsource', {volts: 5}, ['pos', 'neg']),
            P('U', 'timer_555', {frequency: 1000}, ['vcc', 'gnd', 'trigger', 'threshold', 'control', 'discharge', 'output', 'reset']),
            P('R', 'resistor', {ohms: 10000}, ['a', 'b'])],
        [net('g', ['G', 'gnd'], ['V', 'neg'], ['U', 'gnd'], ['R', 'b']),
            net('p', ['V', 'pos'], ['U', 'vcc'], ['U', 'reset']), net('o', ['U', 'output'], ['R', 'a'])]);
        b.setPower(true);
        return b;
    };
    const {fresh, board} = freshAndReset(build, 50_250_000n);
    const trace = b => Array.from({length: 12}, (_, k) => { b.advanceTo(BigInt(k + 1) * 250_000n); return b.getDeviceState('U').ffOut; });
    const want = trace(fresh);
    assert.ok(want.includes(0) && want.includes(1), `fresh 555 oscillates: ${want}`);
    assert.deepEqual(trace(board), want);
});

// ─── ADP7118 soft start ─────────────────────────────────────────────────

test('adp7118: an enabled regulator soft-starts again from the reset clock', () => {
    const terminals = ['vout_1', 'vout_2', 'sense_adj', 'gnd', 'en', 'ss', 'vin_7', 'vin_8'];
    const build = () => {
        const b = new BoardImpl(5);
        b.setNetlist([
            P('VIN', 'vsource', {volts: 8}, ['pos', 'neg']), P('EN', 'vsource', {volts: 3.3}, ['pos', 'neg']),
            P('G', 'gnd', {}, ['gnd']), P('U', 'adp7118', {vOut: 5, startupModel: 'datasheet-envelope'}, terminals),
            P('RL', 'resistor', {ohms: 500}, ['a', 'b']), P('C', 'capacitor', {farads: 2.2e-6}, ['a', 'b']),
        ], [
            net('vin', ['VIN', 'pos'], ['U', 'vin_7'], ['U', 'vin_8']),
            net('en', ['EN', 'pos'], ['U', 'en']),
            net('out', ['U', 'vout_1'], ['U', 'vout_2'], ['U', 'sense_adj'], ['RL', 'a'], ['C', 'a']),
            net('gnd', ['G', 'gnd'], ['VIN', 'neg'], ['EN', 'neg'], ['U', 'gnd'], ['RL', 'b'], ['C', 'b']),
        ]);
        return b;
    };
    // Enabled late in the first run, so its startup began at 0.5 ms.
    const board = build();
    board.setControl('EN', 0);
    board.advanceTo(500_000n);
    board.setControl('EN', 3.3);
    board.advanceTo(2_000_000n);
    board.reset();
    const fresh = build();
    const trace = b => [80_000n, 380_000n, 1_200_000n].map(t => { b.advanceTo(t); return b.nodeVoltage('out'); });
    const want = trace(fresh);
    close(want[1], 4.5, 0.015, 'fresh: 90 % at 380 us');
    closeTrace(trace(board), want, 1e-6, 'regulator output');
});

// ─── Spark gap ──────────────────────────────────────────────────────────

test('spark_gap: a reset gap starts a new run with no sparks counted', () => {
    const build = () => {
        const b = new BoardImpl(9);
        b.setNetlist([
            P('G', 'gnd', {}, ['gnd']), P('I', 'isource', {amps: 1e-6}, ['pos', 'neg']),
            P('C', 'capacitor', {farads: 10e-12}, ['a', 'b']), P('S', 'spark_gap', {gapMm: 1}, ['a', 'b']),
            P('R', 'resistor', {ohms: 1000}, ['a', 'b']),
        ], [
            net('comb', ['I', 'pos'], ['C', 'a'], ['S', 'a']), net('k', ['S', 'b'], ['R', 'a']),
            net('gnd', ['G', 'gnd'], ['I', 'neg'], ['C', 'b'], ['R', 'b']),
        ]);
        b.setPower(true);
        return b;
    };
    const {fresh, board} = freshAndReset(build, 100_000_000n);
    for (const b of [board, fresh]) b.advanceTo(50_000_000n);
    assert.equal(fresh.getDeviceState('S').sparks, 1, '10 pF x 4.35 kV / 1 uA = 43.5 ms to the first spark');
    assert.equal(board.getDeviceState('S').sparks, fresh.getDeviceState('S').sparks);
    close(board.getDeviceState('S').lastCoulombs, fresh.getDeviceState('S').lastCoulombs, 1e-15, 'charge of the spark');
});

// ─── Air coil (dropped magnet) ──────────────────────────────────────────

test('air_coil: a reset coil has no magnet of the previous run in flight', () => {
    const build = () => {
        const b = new BoardImpl(5);
        b.setNetlist([P('G', 'gnd', {}, ['gnd']), P('L', 'air_coil', {turns: 1000}, ['a', 'b']), P('R', 'resistor', {ohms: 10000}, ['a', 'b'])],
            [net('g', ['G', 'gnd'], ['L', 'b'], ['R', 'b']), net('o', ['L', 'a'], ['R', 'a'])]);
        b.setPower(true);
        return b;
    };
    const board = build();
    board.advanceTo(10_000_000n);
    assert.equal(board.setDeviceControl('L', 'drop', 1), true);
    board.advanceTo(300_000_000n);
    board.reset();
    const fresh = build();
    const peak = b => {
        let m = 0;
        for (let ms = 10; ms <= 300; ms += 10) { b.advanceTo(BigInt(ms) * 1_000_000n); m = Math.max(m, Math.abs(b.nodeVoltages.get('o'))); }
        return m;
    };
    const want = peak(fresh);
    close(want, 0, 1e-9, 'fresh: no magnet, no EMF');
    close(peak(board), want, 1e-9, 'reset board: no replayed drop');
    assert.equal(board.getDeviceState('L').magnetZ, undefined, 'no magnet position from the previous drop');
});

// ─── Electrolysis cell ──────────────────────────────────────────────────

test('electrolysis_cell: the charge and gas tallies restart with the board clock', () => {
    const build = () => {
        const b = new BoardImpl(9);
        b.setNetlist([P('G', 'gnd', {}, ['gnd']), P('V', 'vsource', {volts: 9}, ['pos', 'neg']), P('T', 'electrolysis_cell', {}, ['a', 'b'])],
            [net('g', ['G', 'gnd'], ['V', 'neg'], ['T', 'b']), net('o', ['V', 'pos'], ['T', 'a'])]);
        b.setPower(true);
        return b;
    };
    const {fresh, board} = freshAndReset(build, 200_000_000n);
    for (const b of [board, fresh]) b.advanceTo(20_000_000n);
    const f = fresh.getDeviceState('T');
    const s = board.getDeviceState('T');
    assert.ok(f.chargeC > 0);
    close(s.chargeC, f.chargeC, f.chargeC * 1e-6, 'charge passed in this run');
    close(s.hydrogenMol, f.hydrogenMol, f.hydrogenMol * 1e-6, 'hydrogen made in this run');
});
