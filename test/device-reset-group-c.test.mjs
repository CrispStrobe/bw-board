// SPDX-License-Identifier: MIT
//
// board.reset() starts a new run at t = 0. A device that keeps a time stamp
// from the previous run (_lastNs, _nextReadyNs, _wakeNs, a scheduled edge
// list, a pending output) sees that stamp lie in the future of the rewound
// clock: `tNs - stamp` goes negative and the device stalls, or a stale wake
// holds the board's sub-stepping off, until board time catches up with the
// previous run. Each test below runs a board, resets it and checks that it
// then behaves like a fresh board. Template: precision-opamp-reset.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import {BoardImpl} from '../src/board.js';
import {registerAllDevices} from '../src/register-all.js';

registerAllDevices();

const net = (id, ...terminals) => ({id, terminals: terminals.map(([part, terminal]) => ({part, terminal}))});
const V = {id: 'VCC', kind: 'vcc', params: {}, terminals: ['vcc']};
const G = {id: 'GND', kind: 'gnd', params: {}, terminals: ['gnd']};
const us = n => BigInt(n) * 1000n;
const tick = (board, ns) => board.advanceTo(board.timeNs + BigInt(ns));

// ─── DHT11 / DHT22 ─────────────────────────────────────────────────────
for (const kind of ['dht11', 'dht22']) {
    test(`${kind}: a reset after a read answers the next start signal like a fresh board`, () => {
        const rig = () => {
            const board = new BoardImpl(5);
            board.setNetlist([V, G,
                {id: 'RP', kind: 'resistor', params: {ohms: 4700}, terminals: ['a', 'b']},
                {id: 'U', kind, params: {}, terminals: ['vcc', 'gnd', 'data']},
                {id: 'MCU', kind: 'mcu', params: {}, terminals: ['P1']},
            ], [
                net('nv', ['VCC', 'vcc'], ['RP', 'a'], ['U', 'vcc']),
                net('ng', ['GND', 'gnd'], ['U', 'gnd']),
                net('nd', ['MCU', 'P1'], ['RP', 'b'], ['U', 'data']),
            ]);
            return board;
        };
        // Start signal, then count the sensor's falling edges for 6 ms: an
        // answer is 41 of them (response + 40 bits), silence is none.
        const answer = board => {
            board.setPin('P1', 'pushpull', false);
            tick(board, us(18_000));
            board.setPin('P1', 'input', false);
            let falls = 0;
            let high = board.readAnalog('P1') > 2.5;
            for (let i = 0; i < 3000; i++) {
                tick(board, us(2));
                const h = board.readAnalog('P1') > 2.5;
                if (high && !h) falls++;
                high = h;
            }
            return falls;
        };
        const fresh = answer(rig());
        assert.equal(fresh, 41, 'a fresh sensor answers');
        const board = rig();
        tick(board, 1_100_000_000n);
        assert.equal(answer(board), 41, 'first run answers');
        board.reset();
        assert.equal(answer(board), fresh, 'after reset the 1 s repoll guard must not hold the old read time');
    });
}

// ─── DS3231 / DS1302 ───────────────────────────────────────────────────
test('ds3231: a reset keeps the battery-backed time and keeps counting', () => {
    const rig = () => {
        const board = new BoardImpl(5);
        board.setNetlist([V, G,
            {id: 'U', kind: 'ds3231', params: {}, terminals: ['vcc', 'gnd', 'sda', 'scl']},
            {id: 'R1', kind: 'resistor', params: {ohms: 4700}, terminals: ['a', 'b']},
            {id: 'R2', kind: 'resistor', params: {ohms: 4700}, terminals: ['a', 'b']},
        ], [
            net('v', ['VCC', 'vcc'], ['U', 'vcc'], ['R1', 'a'], ['R2', 'a']),
            net('g', ['GND', 'gnd'], ['U', 'gnd']),
            net('sda', ['U', 'sda'], ['R1', 'b']),
            net('scl', ['U', 'scl'], ['R2', 'b']),
        ]);
        return board;
    };
    const fresh = rig();
    fresh.advanceTo(2_500_000_000n);
    assert.equal(fresh.getDeviceState('U').sec, 2);
    const board = rig();
    board.advanceTo(3_200_000_000n);
    assert.equal(board.getDeviceState('U').sec, 3);
    board.reset();
    board.advanceTo(2_500_000_000n);
    assert.equal(board.getDeviceState('U').sec, 5, 'two more seconds counted, not a frozen clock');
});

test('ds1302: a reset keeps the running time and keeps counting', () => {
    const rig = () => {
        const board = new BoardImpl(5);
        board.setNetlist([V, G,
            {id: 'U', kind: 'ds1302', params: {}, terminals: ['vcc', 'gnd', 'ce', 'sclk', 'io', 'x1', 'x2', 'vcc1']},
        ], [
            net('v', ['VCC', 'vcc'], ['U', 'vcc']),
            net('g', ['GND', 'gnd'], ['U', 'gnd'], ['U', 'ce'], ['U', 'sclk']),
        ]);
        board.getDeviceState('U').ch = false;          // clock halt cleared: running
        return board;
    };
    const fresh = rig();
    fresh.advanceTo(2_500_000_000n);
    assert.equal(fresh.getDeviceState('U').sec, 2);
    const board = rig();
    board.advanceTo(3_200_000_000n);
    assert.equal(board.getDeviceState('U').sec, 3);
    board.reset();
    board.advanceTo(2_500_000_000n);
    assert.equal(board.getDeviceState('U').sec, 5, 'two more seconds counted, not a frozen clock');
});

// ─── DS18B20 ───────────────────────────────────────────────────────────
test('ds18b20: a reset inside a 0-bit read slot releases the bus like a fresh board', () => {
    const rig = () => {
        const board = new BoardImpl(5);
        board.setNetlist([V, G,
            {id: 'RP', kind: 'resistor', params: {ohms: 4700}, terminals: ['a', 'b']},
            {id: 'U', kind: 'ds18b20', params: {}, terminals: ['vcc', 'gnd', 'dq']},
            {id: 'MCU', kind: 'mcu', params: {}, terminals: ['P1']},
        ], [
            net('nv', ['VCC', 'vcc'], ['RP', 'a'], ['U', 'vcc']),
            net('ng', ['GND', 'gnd'], ['U', 'gnd']),
            net('nd', ['MCU', 'P1'], ['RP', 'b'], ['U', 'dq']),
        ]);
        return board;
    };
    const low = (b, t) => { b.setPin('P1', 'pushpull', false); tick(b, us(t)); };
    const release = (b, t) => { b.setPin('P1', 'input', false); tick(b, us(t)); };
    const writeByte = (b, byte) => {
        for (let i = 0; i < 8; i++) {
            if ((byte >> i) & 1) { low(b, 5); release(b, 60); } else { low(b, 60); release(b, 5); }
        }
    };
    const dqHigh = b => b.readAnalog('P1') > 2.5;
    const board = rig();
    tick(board, us(1000));
    low(board, 500); release(board, 500);              // bus reset + presence
    writeByte(board, 0xcc);                            // SKIP ROM
    writeByte(board, 0xbe);                            // READ SCRATCHPAD
    low(board, 2); release(board, 8);                  // read slot: LSB of 25 °C is 0
    assert.equal(dqHigh(board), false, 'the sensor holds a 0 bit');
    board.reset();
    const fresh = rig();
    for (const b of [fresh, board]) release(b, 20);
    assert.equal(dqHigh(board), dqHigh(fresh), 'no stale slot drive after reset');
    assert.equal(dqHigh(board), true);
});

// ─── HX711 ─────────────────────────────────────────────────────────────
test('hx711: a reset restarts conversion pacing like a fresh board', () => {
    const rig = () => {
        const board = new BoardImpl(5);
        board.setNetlist([V, G,
            {id: 'U', kind: 'hx711', params: {}, terminals: ['vcc', 'gnd', 'dout', 'sck']},
            {id: 'MCU', kind: 'mcu', params: {}, terminals: ['DOUT', 'SCK']},
        ], [
            net('v', ['VCC', 'vcc'], ['U', 'vcc']),
            net('g', ['GND', 'gnd'], ['U', 'gnd']),
            net('dout', ['U', 'dout'], ['MCU', 'DOUT']),
            net('sck', ['U', 'sck'], ['MCU', 'SCK']),
        ]);
        board.setPin('SCK', 'pushpull', false);
        return board;
    };
    const trace = b => Array.from({length: 30}, () => {
        tick(b, 10_000_000n);
        return b.readAnalog('DOUT') > 2.5 ? 1 : 0;
    });
    const fresh = trace(rig());
    const board = rig();
    tick(board, 60_000_000n);
    // One frame read: 25 pulses re-arm the next conversion a period ahead.
    for (let i = 0; i < 25; i++) {
        board.setPin('SCK', 'pushpull', true); tick(board, us(1));
        board.setPin('SCK', 'pushpull', false); tick(board, us(1));
    }
    tick(board, 3_000_000_000n);
    board.reset();
    board.setPin('SCK', 'pushpull', false);
    assert.deepEqual(trace(board), fresh);
});

// ─── Memsic 2125 ───────────────────────────────────────────────────────
test('memsic2125: a reset re-anchors the PWM period at the new power-on', () => {
    const rig = (on = true) => {
        const board = new BoardImpl(5);
        board.setNetlist([
            {id: 'VS', kind: 'vsource', params: {volts: 5}, terminals: ['pos', 'neg']}, G,
            {id: 'SW', kind: 'switch', params: {}, terminals: ['a', 'b']},
            {id: 'RD', kind: 'resistor', params: {ohms: 10_000}, terminals: ['a', 'b']},
            {id: 'U', kind: 'memsic2125', params: {gx: 0.5}, terminals: ['vcc', 'gnd', 'xout', 'yout']},
            {id: 'R', kind: 'resistor', params: {ohms: 100_000}, terminals: ['a', 'b']},
        ], [
            net('src', ['VS', 'pos'], ['SW', 'a']),
            net('v', ['SW', 'b'], ['U', 'vcc'], ['RD', 'a']),
            net('g', ['GND', 'gnd'], ['VS', 'neg'], ['U', 'gnd'], ['R', 'b'], ['RD', 'b']),
            net('x', ['U', 'xout'], ['R', 'a']),
        ]);
        board.setPower(true);
        if (on) board.setControl('SW', 1);
        return board;
    };
    const trace = b => Array.from({length: 40}, () => {
        tick(b, 500_000n);
        return b.nodeVoltage('x') > 2.5 ? 1 : 0;
    });
    const fresh = trace(rig());
    const board = rig(false);
    tick(board, 3_300_000n);
    board.setControl('SW', 1);          // powers up 3.3 ms in
    tick(board, 50_000_000n);
    board.reset();
    assert.deepEqual(trace(board), fresh);
});

// ─── HC-SR04 ───────────────────────────────────────────────────────────
test('ultrasonic: a reset in the middle of an echo measures like a fresh board', () => {
    const rig = () => {
        const board = new BoardImpl(5);
        board.setNetlist([V, G,
            {id: 'MCU', kind: 'mcu', params: {}, terminals: ['D7', 'D8']},
            {id: 'U', kind: 'ultrasonic', declName: 'sonar', params: {distance: 100}, terminals: ['vcc', 'gnd', 'trig', 'echo']},
        ], [
            net('v', ['VCC', 'vcc'], ['U', 'vcc']),
            net('g', ['GND', 'gnd'], ['U', 'gnd']),
            net('trig', ['MCU', 'D7'], ['U', 'trig']),
            net('echo', ['MCU', 'D8'], ['U', 'echo']),
        ]);
        board.setPower(true);
        return board;
    };
    const pins = {trig: 'D7', echo: 'D8'};
    const fresh = rig().measureUltrasonic('sonar', pins);
    assert.equal(fresh, 5800);
    const board = rig();
    tick(board, 20_000_000n);
    board.setPin('D7', 'pushpull', true); tick(board, us(10));
    board.setPin('D7', 'pushpull', false); tick(board, us(1000));
    assert.ok(board.readPin('D8'), 'echo running');
    board.reset();
    tick(board, us(10));
    assert.ok(!board.readPin('D8'), 'no stale echo after reset');
    assert.equal(board.measureUltrasonic('sonar', pins), fresh);
});

// ─── KY-040 ────────────────────────────────────────────────────────────
test('ky040: after a reset the knob turns at once, not when the old step time comes round', () => {
    const rig = () => {
        const board = new BoardImpl(5);
        board.setNetlist([V, G,
            {id: 'U', kind: 'ky040', params: {position: 0}, terminals: ['vcc', 'gnd', 'clk', 'dt', 'sw']},
            {id: 'R', kind: 'resistor', params: {ohms: 100_000}, terminals: ['a', 'b']},
        ], [
            net('v', ['VCC', 'vcc'], ['U', 'vcc']),
            net('g', ['GND', 'gnd'], ['U', 'gnd'], ['R', 'b']),
            net('clk', ['U', 'clk'], ['R', 'a']),
        ]);
        return board;
    };
    const turn = (b, to) => {
        b.setPartParam('U', 'position', to);
        const start = b.getDeviceState('U').position;
        return Array.from({length: 10}, () => { tick(b, 500_000n); return b.getDeviceState('U').position - start; });
    };
    const fresh = turn(rig(), 1);
    const board = rig();
    tick(board, 1_000_000n);
    board.setPartParam('U', 'position', 40);
    tick(board, 300_000_000n);                         // 40 detents at 4 ms each
    assert.equal(board.getDeviceState('U').position, 40);
    board.reset();
    assert.deepEqual(turn(board, 41), fresh);
});

// ─── 74C922 ────────────────────────────────────────────────────────────
test('74c922: after a reset the scan runs at once and encodes a key like a fresh board', () => {
    const KP = ['r0', 'r1', 'r2', 'r3', 'c0', 'c1', 'c2', 'c3'];
    const ENC = ['y1', 'y2', 'y3', 'y4', 'osc', 'kbm', 'x4', 'x3', 'vss', 'x2', 'x1', 'da', 'oeb', 'd', 'c', 'b', 'a', 'vcc'];
    const pins = b => {
        b.setPin('oe', 'pushpull', false);
        for (const p of ['a', 'b', 'c', 'd', 'da']) b.setPin(p, 'input', false);
    };
    const rig = () => {
        const nets = [
            net('vcc', ['VCC', 'vcc'], ['E', 'vcc']),
            net('gnd', ['GND', 'gnd'], ['E', 'vss']),
            net('oe', ['M', 'oe'], ['E', 'oeb']),
            ...['a', 'b', 'c', 'd', 'da'].map(p => net(`out-${p}`, ['M', p], ['E', p])),
        ];
        for (let i = 0; i < 4; i++) {
            nets.push(net(`row-${i}`, ['K', `r${i}`], ['E', `y${i + 1}`]));
            nets.push(net(`col-${i}`, ['K', `c${i}`], ['E', `x${i + 1}`]));
        }
        const board = new BoardImpl(5);
        board.setNetlist([V, G,
            {id: 'K', kind: 'keypad_4x4', params: {pressed: -1}, terminals: KP},
            {id: 'E', kind: '74c922', params: {}, terminals: ENC},
            {id: 'M', kind: 'mcu', params: {}, terminals: ['oe', 'a', 'b', 'c', 'd', 'da']},
        ], nets);
        pins(board);
        return board;
    };
    const press = (b, key) => {
        b.setPartParam('K', 'pressed', key);
        tick(b, 2_000_000n);
        const code = ['a', 'b', 'c', 'd'].reduce((n, p, bit) => n | (b.readAnalog(p) > 2.5 ? 1 << bit : 0), 0);
        return {code, da: b.readAnalog('da') > 2.5};
    };
    const fresh = press(rig(), 5);
    assert.deepEqual(fresh, {code: 5, da: true});
    const board = rig();
    press(board, 9);
    board.setPartParam('K', 'pressed', -1);
    tick(board, 50_000_000n);
    board.reset();
    pins(board);
    assert.deepEqual(press(board, 5), fresh);
});

// ─── CD4046 ────────────────────────────────────────────────────────────
test('cd4046: a reset restarts the VCO period measurement and edge count', () => {
    const T = ['pcp_out', 'pc1_out', 'comp_in', 'vco_out', 'inh', 'c1a', 'c1b', 'vss', 'vco_in', 'dem_out', 'r1', 'r2', 'pc2_out', 'sig_in', 'zener', 'vdd'];
    const rig = () => {
        const board = new BoardImpl(9);
        board.setNetlist([V, G,
            {id: 'U', kind: 'cd4046', params: {}, terminals: T},
            {id: 'R1', kind: 'resistor', params: {ohms: 100e3}, terminals: ['a', 'b']},
            {id: 'C1', kind: 'capacitor', params: {farads: 10e-9}, terminals: ['a', 'b']},
            {id: 'VIN', kind: 'vsource', params: {volts: 4.5}, terminals: ['pos', 'neg']},
        ], [
            net('vdd', ['VCC', 'vcc'], ['U', 'vdd']),
            net('gnd', ['GND', 'gnd'], ['U', 'vss'], ['U', 'inh'], ['R1', 'b'], ['VIN', 'neg']),
            net('r1', ['U', 'r1'], ['R1', 'a']),
            net('ca', ['U', 'c1a'], ['C1', 'a']),
            net('cb', ['U', 'c1b'], ['C1', 'b']),
            net('vco', ['U', 'vco_out'], ['U', 'comp_in']),
            net('vin', ['VIN', 'pos'], ['U', 'vco_in']),
        ]);
        board.setPower(true);
        return board;
    };
    const trace = b => Array.from({length: 6}, () => {
        tick(b, us(200));
        const s = b.getDeviceState('U');
        return [s.edges, Math.round(s.vcoHz)];
    });
    const fresh = trace(rig());
    const board = rig();
    tick(board, 20_000_000n);
    board.reset();
    assert.deepEqual(trace(board), fresh);
});

// ─── UM66T ─────────────────────────────────────────────────────────────
test('um66t: a reset restarts the tune from its first note', () => {
    const rig = (on = true) => {
        const board = new BoardImpl(5);
        board.setNetlist([
            {id: 'VS', kind: 'vsource', params: {volts: 3}, terminals: ['pos', 'neg']}, G,
            {id: 'SW', kind: 'switch', params: {}, terminals: ['a', 'b']},
            {id: 'RD', kind: 'resistor', params: {ohms: 10_000}, terminals: ['a', 'b']},
            {id: 'U', kind: 'um66t', params: {}, terminals: ['vdd', 'gnd', 'out']},
            {id: 'R', kind: 'resistor', params: {ohms: 10_000}, terminals: ['a', 'b']},
        ], [
            net('src', ['VS', 'pos'], ['SW', 'a']),
            net('v', ['SW', 'b'], ['U', 'vdd'], ['RD', 'a']),
            net('g', ['GND', 'gnd'], ['VS', 'neg'], ['U', 'gnd'], ['R', 'b'], ['RD', 'b']),
            net('out', ['U', 'out'], ['R', 'a']),
        ]);
        board.setPower(true);
        if (on) board.setControl('SW', 1);
        return board;
    };
    const startOf = b => { tick(b, us(1)); return b.getDeviceState('U')._startNs; };
    const fresh = startOf(rig());
    const board = rig(false);
    tick(board, 300_000_000n);
    board.setControl('SW', 1);          // switched on 0.3 s in
    tick(board, 100_000_000n);
    board.reset();
    const start = startOf(board);
    assert.ok(start <= board.timeNs, `tune start ${start} must not lie after the board clock ${board.timeNs}`);
    assert.equal(start, fresh);
});

// ─── ISD1820 ───────────────────────────────────────────────────────────
test('isd1820: a reset during playback stops it and keeps the recorded message', () => {
    const rig = () => {
        const board = new BoardImpl(5);
        board.setNetlist([V, G,
            {id: 'U', kind: 'isd1820', params: {}, terminals: ['vcc', 'gnd', 'rec', 'playe', 'playl', 'mic', 'sp_p', 'sp_n']},
            {id: 'MCU', kind: 'mcu', params: {}, terminals: ['REC', 'PE', 'PL', 'MIC']},
        ], [
            net('v', ['VCC', 'vcc'], ['U', 'vcc']),
            net('g', ['GND', 'gnd'], ['U', 'gnd']),
            net('rec', ['U', 'rec'], ['MCU', 'REC']),
            net('pe', ['U', 'playe'], ['MCU', 'PE']),
            net('pl', ['U', 'playl'], ['MCU', 'PL']),
            net('mic', ['U', 'mic'], ['MCU', 'MIC']),
        ]);
        for (const p of ['REC', 'PE', 'PL', 'MIC']) board.setPin(p, 'pushpull', false);
        return board;
    };
    const play = b => {
        b.setPin('PE', 'pushpull', true); tick(b, us(100));
        b.setPin('PE', 'pushpull', false);
        return Array.from({length: 6}, () => { tick(b, 10_000_000n); return b.getDeviceState('U').playbackActive; });
    };
    const board = rig();
    board.setPin('REC', 'pushpull', true); tick(board, 40_000_000n);
    board.setPin('REC', 'pushpull', false); tick(board, us(100));
    const recorded = board.getDeviceState('U').sampleCount;
    assert.ok(recorded > 300, `recorded ${recorded} samples`);
    tick(board, 500_000_000n);
    const first = play(board);
    board.setPin('PE', 'pushpull', true); tick(board, us(100));   // play again, reset mid-message
    board.setPin('PE', 'pushpull', false); tick(board, 10_000_000n);
    board.reset();
    for (const p of ['REC', 'PE', 'PL', 'MIC']) board.setPin(p, 'pushpull', false);
    tick(board, us(100));
    assert.equal(board.getDeviceState('U').playbackActive, false, 'playback stopped by the reset');
    assert.equal(board.getDeviceState('U').sampleCount, recorded, 'the message is non-volatile');
    assert.deepEqual(play(board), first, 'plays the whole message again, like before');
});

// ─── ZE08-CH2O ─────────────────────────────────────────────────────────
test('ze08_ch2o: a reset emits frames from t = 0 like a fresh board', () => {
    const rig = () => {
        const board = new BoardImpl(5);
        board.setNetlist([V, G,
            {id: 'U', kind: 'ze08_ch2o', params: {ch2o_ppb: 40}, terminals: ['vcc', 'gnd', 'tx', 'rx']},
            {id: 'MCU', kind: 'mcu', params: {}, terminals: ['RX']},
        ], [
            net('v', ['VCC', 'vcc'], ['U', 'vcc']),
            net('g', ['GND', 'gnd'], ['U', 'gnd']),
            net('tx', ['U', 'tx'], ['MCU', 'RX']),
        ]);
        return board;
    };
    const falls = b => {
        let n = 0;
        let high = b.readAnalog('RX') > 2.5;
        for (let i = 0; i < 1000; i++) {
            tick(b, us(20));
            const h = b.readAnalog('RX') > 2.5;
            if (high && !h) n++;
            high = h;
        }
        return n;
    };
    const fresh = falls(rig());
    assert.ok(fresh > 0, 'a fresh sensor talks within 20 ms');
    const board = rig();
    tick(board, 2_500_000_000n);
    board.reset();
    assert.equal(falls(board), fresh);
});

// ─── HC-05 / DFPlayer ──────────────────────────────────────────────────
test('hc05: a reset drops a reply still being sent; the line stays idle', () => {
    const rig = () => {
        const board = new BoardImpl(5);
        board.setNetlist([V, G,
            {id: 'U', kind: 'hc05', params: {air: 'reset-test'}, terminals: ['vcc', 'gnd', 'rxd', 'txd', 'key', 'state']},
            {id: 'MCU', kind: 'mcu', params: {}, terminals: ['RX', 'TX']},
        ], [
            net('v', ['VCC', 'vcc'], ['U', 'vcc']),
            net('g', ['GND', 'gnd'], ['U', 'gnd'], ['U', 'key']),
            net('txd', ['U', 'txd'], ['MCU', 'RX']),
            net('rxd', ['U', 'rxd'], ['MCU', 'TX']),
        ]);
        board.setPin('TX', 'pushpull', true);
        return board;
    };
    const falls = b => {
        let n = 0;
        let high = b.readAnalog('RX') > 2.5;
        for (let i = 0; i < 400; i++) {
            tick(b, us(50));
            const h = b.readAnalog('RX') > 2.5;
            if (high && !h) n++;
            high = h;
        }
        return n;
    };
    const fresh = falls(rig());
    assert.equal(fresh, 0);
    const board = rig();
    tick(board, 3_000_000n);
    board.setPartParam('U', 'peer', {seq: 1, text: 'hello from the far side'});
    tick(board, 2_000_000n);                           // two bytes out, twenty to go
    board.reset();
    board.setPin('TX', 'pushpull', true);
    assert.equal(falls(board), fresh, 'no stale frame edges after reset');
});

test('dfplayer_mini: a reset drops a reply still being sent; the line stays idle', () => {
    const rig = () => {
        const board = new BoardImpl(5);
        board.setNetlist([V, G,
            {id: 'U', kind: 'dfplayer_mini', params: {}, terminals: ['vcc', 'gnd', 'rx', 'tx', 'busy']},
            {id: 'MCU', kind: 'mcu', params: {}, terminals: ['RX', 'TX']},
        ], [
            net('v', ['VCC', 'vcc'], ['U', 'vcc']),
            net('g', ['GND', 'gnd'], ['U', 'gnd']),
            net('tx', ['U', 'tx'], ['MCU', 'RX']),
            net('rx', ['U', 'rx'], ['MCU', 'TX']),
        ]);
        board.setPin('TX', 'pushpull', true);
        return board;
    };
    const send = (b, bytes) => {
        const bit = 104_167n;
        for (const byte of bytes) {
            const bits = [0, ...Array.from({length: 8}, (_, i) => (byte >> i) & 1), 1];
            for (const v of bits) { b.setPin('TX', 'pushpull', !!v); tick(b, bit); }
        }
    };
    const falls = b => {
        let n = 0;
        let high = b.readAnalog('RX') > 2.5;
        for (let i = 0; i < 600; i++) {
            tick(b, us(50));
            const h = b.readAnalog('RX') > 2.5;
            if (high && !h) n++;
            high = h;
        }
        return n;
    };
    const fresh = falls(rig());
    assert.equal(fresh, 0);
    const board = rig();
    tick(board, 3_000_000n);
    // QUERY VOLUME (0x43) with feedback: the module answers with a frame.
    const sum = 0xff + 0x06 + 0x43 + 0x01;
    const chk = (-sum) & 0xffff;
    send(board, [0x7e, 0xff, 0x06, 0x43, 0x01, 0x00, 0x00, chk >> 8, chk & 0xff, 0xef]);
    tick(board, 1_500_000n);                           // reply on its way
    board.reset();
    board.setPin('TX', 'pushpull', true);
    assert.equal(falls(board), fresh, 'no stale frame edges after reset');
});

// ─── Gates with a propagation delay ────────────────────────────────────
test('gate_not with tpdNs: a change pending at reset does not hold the output for the old run', () => {
    const rig = () => {
        const board = new BoardImpl(5);
        board.setNetlist([V, G,
            {id: 'U', kind: 'gate_not', params: {tpdNs: 20}, terminals: ['in0', 'out']},
            {id: 'MCU', kind: 'mcu', params: {}, terminals: ['A']},
            {id: 'R', kind: 'resistor', params: {ohms: 100_000}, terminals: ['a', 'b']},
        ], [
            net('in', ['U', 'in0'], ['MCU', 'A']),
            net('out', ['U', 'out'], ['R', 'a']),
            net('g', ['GND', 'gnd'], ['R', 'b']),
        ]);
        board.setPin('A', 'pushpull', false);
        return board;
    };
    const trace = b => Array.from({length: 5}, () => { tick(b, 100n); return b.nodeVoltage('out') > 2.5 ? 1 : 0; });
    const fresh = trace(rig());
    const board = rig();
    board.setPin('A', 'pushpull', true);
    tick(board, 3_000_000n);                           // output settled low
    board.setPin('A', 'pushpull', false);
    tick(board, 5n);                                   // rise pending, 15 ns to go
    board.reset();
    board.setPin('A', 'pushpull', false);
    assert.deepEqual(trace(board), fresh);
});
