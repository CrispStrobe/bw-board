// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {BoardImpl} from '../src/board.js';
import {registerAllDevices} from '../src/register-all.js';

registerAllDevices();

// board.reset() starts a new run at t = 0. A device that keeps timestamps
// from the old run (a last-update time, an edge time, a deadline) without a
// reset hook compares them with the rewound clock and misbehaves until board
// time catches up with the previous run: the precision op-amp bug of
// bw-board #866 (test/precision-opamp-reset.test.mjs). Each case below runs
// a scenario on a fresh board, then the same scenario on a board that ran
// something else first and was reset, and expects the same observations.

const net = (id, ...terminals) => ({id, terminals: terminals.map(([part, terminal]) => ({part, terminal}))});
const hold = (board, ns) => board.advanceTo(board.timeNs + BigInt(ns));

/** Run `scenario` on a fresh rig and on a rig reset after `dirty` ran. */
function freshVsReset(rig, dirty, scenario) {
    const fresh = scenario(rig());
    const board = rig();
    dirty(board);
    // The designer's Build -> SIM toggle, then its run arming.
    board.setPower(false);
    board.setPower(true);
    board.reset();
    assert.equal(board.timeNs, 0n);
    return {fresh, reset: scenario(board), board};
}

// ─── Multi-channel precision op-amps (analog-amps.js) ──────────────────────
// registerPrecisionMultiOpAmp keeps per-channel lastUpdateNs / wakeNs / the
// secant sample: the dual and quad packages had no reset hook at all.

const MULTI = {
    lt1014: {channels: ['1', '2', '3', '4'], supply: 15},
    op747: {channels: ['1', '2', '3', '4'], supply: 15},
    adtl082: {channels: ['1', '2'], supply: 15},
    lt1678: {channels: ['1', '2'], supply: 15},
    ad8602: {channels: ['1', '2'], supply: 2.5},
};

function multiFollower(kind) {
    const {channels, supply} = MULTI[kind];
    const terminals = [...channels.flatMap(ch => [`${ch}_out`, `${ch}_neg`, `${ch}_pos`]), 'vpos', 'vneg'];
    const board = new BoardImpl(5);
    board.setNetlist([
        {id: 'VP', kind: 'vsource', params: {volts: supply}, terminals: ['pos', 'neg']},
        {id: 'VN', kind: 'vsource', params: {volts: supply}, terminals: ['pos', 'neg']},
        {id: 'VIN', kind: 'vsource', params: {volts: 1}, terminals: ['pos', 'neg']},
        {id: 'G', kind: 'gnd', params: {}, terminals: ['gnd']},
        {id: 'U1', kind, params: {}, terminals},
        ...channels.map(ch => ({id: `RL${ch}`, kind: 'resistor', params: {ohms: 100000}, terminals: ['a', 'b']})),
    ], [
        net('gnd', ['G', 'gnd'], ['VP', 'neg'], ['VN', 'pos'], ['VIN', 'neg'], ...channels.map(ch => [`RL${ch}`, 'b'])),
        net('vpos', ['VP', 'pos'], ['U1', 'vpos']),
        net('vneg', ['VN', 'neg'], ['U1', 'vneg']),
        net('inp', ['VIN', 'pos'], ...channels.map(ch => ['U1', `${ch}_pos`])),
        ...channels.map(ch => net(`out${ch}`, ['U1', `${ch}_out`], ['U1', `${ch}_neg`], [`RL${ch}`, 'a'])),
    ]);
    board.setPower(true);
    return board;
}

for (const kind of Object.keys(MULTI)) {
    test(`${kind}: a reset after a long run restarts every channel like a fresh board`, () => {
        const {channels} = MULTI[kind];
        const trace = board => Array.from({length: 8}, () => {
            hold(board, 1_000);
            return channels.map(ch => board.nodeVoltage(`out${ch}`));
        });
        const {fresh, reset, board} = freshVsReset(() => multiFollower(kind),
            board => board.advanceTo(1_000_000n), trace);
        for (const ch of channels) {
            const cs = board.getDeviceState('U1')._channels[ch];
            assert.ok(cs.lastUpdateNs === null || cs.lastUpdateNs <= board.timeNs,
                `channel ${ch} history must not lie in the future of the board clock`);
        }
        assert.deepEqual(reset, fresh);
        hold(board, 500_000);
        for (const ch of channels) {
            assert.ok(Math.abs(board.nodeVoltage(`out${ch}`) - 1) < 0.01,
                `channel ${ch} settled at ${board.nodeVoltage(`out${ch}`)} V`);
        }
    });
}

// ─── A rig of MCU pins wired to one device ────────────────────────────────

function pinRig(kind, terminals, {params = {}, supply = [], ground = []} = {}) {
    const pins = terminals.filter(t => !supply.includes(t) && !ground.includes(t));
    const board = new BoardImpl(5);
    board.setNetlist([
        {id: 'VCC', kind: 'vcc', params: {}, terminals: ['vcc']},
        {id: 'GND', kind: 'gnd', params: {}, terminals: ['gnd']},
        {id: 'MCU', kind: 'mcu', params: {}, terminals: pins},
        {id: 'D1', kind, params, terminals},
    ], [
        net('nv', ['VCC', 'vcc'], ...supply.map(t => ['D1', t])),
        net('ng', ['GND', 'gnd'], ...ground.map(t => ['D1', t])),
        ...pins.map(p => net(`n_${p}`, ['MCU', p], ['D1', p])),
    ]);
    board.setPower(true);
    return board;
}
const pin = (board, name, high) => board.setPin(name, 'pushpull', !!high);

// ─── NeoPixel (display.js) ─────────────────────────────────────────────────
// The WS2812 decoder keeps _riseNs/_fallNs and a half-received bit buffer.

const neopixel = () => pinRig('neopixel', ['din', 'dout', 'vcc', 'gnd'],
    {params: {pixels: 2}, supply: ['vcc'], ground: ['gnd']});
function sendBits(board, bits) {
    for (const bit of bits) {
        pin(board, 'din', 1); hold(board, bit ? 800 : 400);
        pin(board, 'din', 0); hold(board, bit ? 450 : 850);
    }
}
const grb = (g, r, b) => [g, r, b].flatMap(byte => Array.from({length: 8}, (_, i) => (byte >> (7 - i)) & 1));

test('neopixel: a reset mid-frame starts the decoder like a fresh board', () => {
    const {fresh, reset} = freshVsReset(neopixel, board => {
        pin(board, 'din', 0); hold(board, 100_000);
        sendBits(board, grb(0x10, 0x20, 0x30)); hold(board, 80_000);   // latched
        hold(board, 2_000_000);
        sendBits(board, grb(0xff, 0x00, 0x00).slice(0, 13));          // half a pixel in flight
    }, board => {
        const before = [...board.getDeviceState('D1').pixels];
        pin(board, 'din', 0); hold(board, 100_000);
        sendBits(board, grb(0x01, 0x02, 0x03)); hold(board, 80_000);
        return {before, after: [...board.getDeviceState('D1').pixels]};
    });
    assert.deepEqual(fresh, {before: [0, 0], after: [0x020103, 0]});
    assert.deepEqual(reset, fresh);
});

// ─── Scanned LED matrices (matrix8x8.js) ───────────────────────────────────
// _lastNs / _windowStartNs from the old run made `dt <= 0` skip every update.

for (const [kind, rows, cols] of [['matrix8x8', 8, 8], ['matrix16x8', 8, 16], ['matrix9x9', 9, 9]]) {
    const terminals = [...Array.from({length: cols}, (_, c) => `col${c}`),
        ...Array.from({length: rows}, (_, r) => `row${r}`)];
    const light = (board, col, row) => {
        for (let c = 0; c < cols; c++) pin(board, `col${c}`, c === col);
        for (let r = 0; r < rows; r++) pin(board, `row${r}`, r === row);
    };
    test(`${kind}: a reset restarts the persistence-of-vision window like a fresh board`, () => {
        const {fresh, reset} = freshVsReset(() => pinRig(kind, terminals), board => {
            light(board, 1, 1); hold(board, 50_000_000);
        }, board => {
            light(board, 0, 0); hold(board, 25_000_000);
            return [...board.getDeviceState('D1').levels];
        });
        assert.equal(fresh[0], 3);
        assert.deepEqual(reset, fresh);
    });
}

// ─── SEVENSEG8 (a2-displays.js) ────────────────────────────────────────────
// The (sel, seg) history kept the old run's timestamps; `now` was clamped to
// the newest of them, so the window did not move after a reset.

const SEGS = ['seg_a', 'seg_b', 'seg_c', 'seg_d', 'seg_e', 'seg_f', 'seg_g', 'seg_dp'];
const sevenseg8 = () => pinRig('sevenseg8', ['vcc', 'gnd', ...SEGS, 'sel_a', 'sel_b', 'sel_c'],
    {supply: ['vcc'], ground: ['gnd']});
const showByte = (board, byte) => SEGS.forEach((s, i) => pin(board, s, (byte >> i) & 1));

test('sevenseg8: a reset shows the new run, not the old one', () => {
    const {fresh, reset} = freshVsReset(sevenseg8, board => {
        // The old run scans "1" over digits 0 and 2 for 40 ms.
        for (let i = 0; i < 40; i++) { pin(board, 'sel_b', i & 1); showByte(board, 0x06); hold(board, 1_000_000); }
    }, board => {
        // A timed two-digit scan, 1 ms per digit: "0" on digit 0, "7" on 1.
        for (let i = 0; i < 25; i++) {
            pin(board, 'sel_a', i & 1);
            showByte(board, i & 1 ? 0x07 : 0x3f);
            hold(board, 1_000_000);
        }
        const s = board.getDeviceState('D1');
        return {digits: [...s.digits].slice(0, 2), selDuty: [...s.selDuty].slice(0, 2).map(d => Math.round(d * 100))};
    });
    assert.deepEqual(fresh, {digits: [0x3f, 0x07], selDuty: [50, 50]});
    assert.deepEqual(reset, fresh);
});

// ─── HD44780 (hd44780.js) ─────────────────────────────────────────────────
// busyUntilNs from the old run lay ahead of the rewound clock: every write
// was rejected as busy.

const LCD_PINS = ['vss', 'vdd', 'v0', 'rs', 'rw', 'e', 'd0', 'd1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7', 'a', 'k'];
const lcd = (kind = 'hd44780') => pinRig(kind, kind === 'hd44780' ? LCD_PINS
    : ['rs', 'rw', 'e', 'd0', 'd1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7', 'vcc', 'gnd', 'vo', 'bl_a', 'bl_k'],
{supply: ['vdd', 'vcc'], ground: ['vss', 'v0', 'rw', 'gnd', 'vo', 'k', 'bl_k']});
function lcdWrite(board, rs, byte, waitNs = 50_000) {
    pin(board, 'rs', rs);
    for (let i = 0; i < 8; i++) pin(board, `d${i}`, (byte >> i) & 1);
    hold(board, 1_000);
    pin(board, 'e', 1); hold(board, 1_000);
    pin(board, 'e', 0); hold(board, waitNs);
}
const lcdInit = board => {
    pin(board, 'e', 0); hold(board, 50_000);
    lcdWrite(board, 0, 0x38); lcdWrite(board, 0, 0x0c); lcdWrite(board, 0, 0x06);
};

for (const kind of ['hd44780', 'char_lcd']) {
    test(`${kind}: a reset right after a clear accepts the new run's writes`, () => {
        const {fresh, reset} = freshVsReset(() => lcd(kind), board => {
            lcdInit(board);
            lcdWrite(board, 1, 'Z'.charCodeAt(0));
            hold(board, 5_000_000);
            lcdWrite(board, 0, 0x01, 0);                              // clear: busy 1.52 ms
        }, board => {
            lcdInit(board);
            for (const ch of 'Hi') lcdWrite(board, 1, ch.charCodeAt(0));
            const s = board.getDeviceState('D1');
            return {text: s.text[0], displayOn: s.displayOn};
        });
        assert.equal(fresh.text.trimEnd(), 'Hi');
        assert.deepEqual(reset, fresh);
    });
}

// ─── Logic probe (bench-meters.js) ────────────────────────────────────────
// Edge times from the old run sat inside "the last 100 ms" of the new clock.

test('logic_probe: a steady level after a reset reads a level, not PULSE', () => {
    const {fresh, reset} = freshVsReset(() => pinRig('logic_probe', ['vcc', 'gnd', 'tip'],
        {supply: ['vcc'], ground: ['gnd']}), board => {
        for (let i = 0; i < 6; i++) { pin(board, 'tip', i & 1); hold(board, 500_000); }
    }, board => {
        pin(board, 'tip', 1); hold(board, 10_000_000);
        const s = board.getDeviceState('D1');
        return {level: s.level, pulsing: s.pulsing};
    });
    assert.deepEqual(fresh, {level: 'high', pulsing: false});
    assert.deepEqual(reset, fresh);
});

// ─── Piezo element (digital-ics.js) ───────────────────────────────────────
// Crossing times in _edges (board.buzzerTone()) outlived the reset.

/**
 * 1 kHz for 20 ms in the old run, then a short 2 kHz note in the new one:
 * enough crossings for a fresh element to read it, too few to push the old
 * run's crossings out of the measurement window.
 */
const oldTone = board => {
    hold(board, 1_000_000);
    for (let i = 0; i < 40; i++) { pin(board, 'a', i & 1); hold(board, 500_000); }
};
const newNote = board => {
    hold(board, 1_000_000);
    for (let i = 0; i < 6; i++) { pin(board, 'a', i & 1); hold(board, 250_000); }
    const {hz, on} = board.buzzerTone('D1');
    return {hz: Math.round(hz), on};
};

test('piezo: a note after a reset is measured from the new run only', () => {
    const {fresh, reset} = freshVsReset(() => pinRig('piezo', ['a', 'b'], {ground: ['b']}), oldTone, newNote);
    assert.deepEqual(fresh, {hz: 2000, on: true});
    assert.deepEqual(reset, fresh);
});

// ─── Loudspeaker and earphone (radio-parts.js / transducers.js) ───────────

for (const kind of ['speaker', 'earphone']) {
    test(`${kind}: a note after a reset is measured from the new run only`, () => {
        const {fresh, reset} = freshVsReset(() => pinRig(kind, ['a', 'b'], {ground: ['b']}), oldTone, newNote);
        assert.equal(fresh.on, true);
        assert.deepEqual(reset, fresh);
    });
}

// ─── 7-colour flashing LED (thirtyseven.js) ───────────────────────────────
// _nextNs from the old run held the colour until board time caught up.

test('led_7color: a reset restarts the colour cycle like a fresh board', () => {
    const {fresh, reset} = freshVsReset(() => pinRig('led_7color', ['a', 'k'], {supply: ['a'], ground: ['k']}),
        board => hold(board, 3_300_000_000), board => Array.from({length: 4}, () => {
            hold(board, 500_000_000);
            return board.getDeviceState('D1').colorIndex;
        }));
    assert.deepEqual(fresh, [1, 2, 3, 4]);
    assert.deepEqual(reset, fresh);
});
