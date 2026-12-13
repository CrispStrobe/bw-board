import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DigitalCircuit, bitPins, bitDrives, readBits} from '../src/experimental/digital-circuit.js';
import {I80386DXBus} from '../src/experimental/i80386dx-bus.js';

const ADDRESS = bitPins('a', 32).slice(2);
const DATA = bitPins('d', 32);
const ENABLE = bitPins('be', 4).map(pin => `${pin}_n`);
const RELEASED = Object.fromEntries(DATA.map(pin => [pin, 'Z']));
const INACTIVE = {reset: 0, ready_n: 1, bs16_n: 1};
const ROM_WORD = 0x561234eb;
const RESET_VECTOR = 0xfffffff0;
const wire = (part, pin) => ({from: part, fromTerminal: pin, to: 'cpu', toTerminal: pin});

function fixture({disconnect} = {}) {
    const bus = new I80386DXBus({enabled: true});
    const controlPins = Object.keys(INACTIVE);
    const romInputs = [...ADDRESS, ...ENABLE, 'w_r', 'm_io', 'd_c'];
    const rom = {
        id: 'rom', pins: [...romInputs, ...DATA], outputs: DATA,
        evaluate(read) {
            const addressWord = readBits(ADDRESS, read);
            const enabled = addressWord === RESET_VECTOR / 4 &&
                read('m_io') === 1 && read('w_r') === 0;
            return enabled ? bitDrives(DATA, ROM_WORD) : RELEASED;
        }
    };
    const circuit = new DigitalCircuit({
        enabled: true,
        parts: [bus.part(), {id: 'control', pins: controlPins, outputs: controlPins}, rom],
        wires: [
            ...controlPins.filter(pin => pin !== disconnect).map(pin => wire('control', pin)),
            ...[...romInputs, ...DATA].filter(pin => pin !== disconnect).map(pin => wire('rom', pin))
        ]
    });
    const read = pin => circuit.require('cpu', pin);
    const set = values => {
        circuit.drive('control', values);
        circuit.settle();
    };
    const begin = (values = {}) => {
        set(values);
        const drive = bus.beginPhase(read);
        circuit.drive('cpu', drive);
        circuit.settle();
        return drive;
    };
    const end = () => bus.endPhase(read);
    const phase = values => {
        begin(values);
        return end();
    };
    set(INACTIVE);
    return {
        bus, begin, end, phase, set,
        reset() {
            phase({reset: 1});
            phase({reset: 0});
            phase();
        }
    };
}

test('the first code read recovers data from wired ROM after READY# at the end of T2', () => {
    const f = fixture();
    f.reset();
    f.bus.submit({kind: 'code-read', address: RESET_VECTOR, width: 4});
    const t1 = f.begin({ready_n: 0});
    assert.equal(readBits(ADDRESS, pin => t1[pin]), RESET_VECTOR / 4);
    assert.deepEqual([t1.ads_n, t1.w_r, t1.m_io, t1.d_c], [0, 0, 1, 0]);
    assert.deepEqual(ENABLE.map(pin => t1[pin]), [0, 0, 0, 0]);
    assert.equal(f.end(), null);
    assert.equal(f.phase(), null);
    const t2 = f.begin();
    assert.equal(t2.ads_n, 1);
    assert.equal(readBits(ADDRESS, pin => t2[pin]), RESET_VECTOR / 4);
    assert.equal(f.end(), null);
    assert.deepEqual(f.phase(), {
        kind: 'code-read', address: RESET_VECTOR, width: 4, waits: 0, value: ROM_WORD
    });
});

test('READY# repeats T2 with stable address and latches the selected byte only at completion', () => {
    const f = fixture();
    f.reset();
    f.bus.submit({kind: 'memory-read', address: RESET_VECTOR + 2, width: 1});
    f.phase();
    f.phase();
    for (let wait = 0; wait < 2; wait++) {
        const drive = f.begin();
        assert.equal(drive.ads_n, 1);
        assert.equal(drive.d_c, 1);
        assert.equal(readBits(ADDRESS, pin => drive[pin]), RESET_VECTOR / 4);
        assert.deepEqual(ENABLE.map(pin => drive[pin]), [1, 1, 0, 1]);
        assert.equal(f.end(), null);
        assert.equal(f.phase({ready_n: 1}), null);
    }
    assert.equal(f.phase(), null);
    assert.deepEqual(f.phase({ready_n: 0}), {
        kind: 'memory-read', address: RESET_VECTOR + 2, width: 1, waits: 2, value: 0x12
    });
});

test('a disconnected data line is visible even on an unselected lane at read acknowledgement', () => {
    const f = fixture({disconnect: 'd31'});
    f.reset();
    f.bus.submit({kind: 'code-read', address: RESET_VECTOR, width: 1});
    for (let phase = 0; phase < 3; phase++) assert.equal(f.phase(), null);
    assert.throws(() => f.phase({ready_n: 0}), /FLOATING: cpu\.d31/);
    assert.throws(() => f.begin(), /RESET_REQUIRED/);
    f.reset();
    assert.equal(f.phase(), null);
});

test('write data starts at T1 phase two and is held for the next phase one', () => {
    const f = fixture();
    f.reset();
    f.bus.submit({kind: 'io-write', address: 0x81, width: 2, value: 0xabcd});
    let drive = f.begin();
    assert.deepEqual([drive.ads_n, drive.w_r, drive.m_io, drive.d_c], [0, 1, 0, 1]);
    assert.deepEqual(ENABLE.map(pin => drive[pin]), [1, 0, 0, 1]);
    assert.equal(drive.d8, 'Z');
    assert.equal(f.end(), null);
    drive = f.begin();
    assert.equal(readBits(DATA, pin => drive[pin]), 0x00abcd00);
    assert.equal(f.end(), null);
    assert.equal(f.phase(), null);
    assert.equal(f.phase({ready_n: 0}).kind, 'io-write');
    drive = f.begin();
    assert.equal(drive.ads_n, 1);
    assert.equal(readBits(DATA, pin => drive[pin]), 0x00abcd00);
    assert.equal(f.end(), null);
    drive = f.begin();
    assert.equal(drive.d8, 'Z');
    assert.equal(f.end(), null);
});

test('RESET during T2 cancels the transfer without latching read data', () => {
    const f = fixture();
    f.reset();
    f.bus.submit({kind: 'memory-read', address: RESET_VECTOR, width: 4});
    for (let phase = 0; phase < 3; phase++) f.phase();
    f.begin({ready_n: 0});
    f.set({reset: 1});
    assert.equal(f.end(), null);
    f.set({reset: 0});
    assert.equal(f.phase(), null);
    assert.equal(f.phase(), null);
    assert.equal(f.phase(), null);
});

test('rejects unsupported bus sizing, an unreset session and an operand spanning two bus words', () => {
    assert.throws(() => new I80386DXBus(), /EXPERIMENT_DISABLED/);
    const f = fixture();
    assert.throws(() => f.begin(), /RESET_REQUIRED/);
    f.reset();
    assert.throws(() => f.bus.submit({kind: 'memory-read', address: 3, width: 2}), /aligned bus word/);
    assert.throws(() => f.bus.submit({kind: 'io-read', address: 0x10000, width: 1}), /aligned bus word/);
    assert.throws(() => f.bus.submit({kind: 'memory-write', address: 0, width: 1, value: 256}), /byte lanes/);
    f.bus.submit({kind: 'memory-read', address: RESET_VECTOR, width: 4});
    for (let phase = 0; phase < 3; phase++) f.phase();
    assert.throws(() => f.phase({ready_n: 0, bs16_n: 0}), /UNSUPPORTED_INPUT: BS16#/);
});

test('all ten contiguous byte selections expose the expected active-low enables', () => {
    const f = fixture();
    f.reset();
    for (let lane = 0; lane < 4; lane++) {
        for (let width = 1; width + lane <= 4; width++) {
            f.bus.submit({kind: 'memory-read', address: RESET_VECTOR + lane, width});
            const drive = f.begin();
            const expected = ENABLE.map((_, i) => Number(i < lane || i >= lane + width));
            assert.deepEqual(ENABLE.map(pin => drive[pin]), expected);
            f.end();
            f.phase();
            f.phase();
            const bytes = [0xeb, 0x34, 0x12, 0x56].slice(lane, lane + width);
            const value = bytes.reduce((sum, byte, index) => sum + byte * 256 ** index, 0);
            assert.equal(f.phase({ready_n: 0}).value, value);
        }
    }
});

test('back-to-back write and ROM fetch keep hold data for phase one and release it before the read', () => {
    const f = fixture();
    f.reset();
    f.bus.submit({kind: 'memory-write', address: 0x1000, width: 4, value: 0x12345678});
    for (let phase = 0; phase < 3; phase++) f.phase();
    assert.equal(f.phase({ready_n: 0}).kind, 'memory-write');

    f.bus.submit({kind: 'code-read', address: RESET_VECTOR, width: 4});
    const first = f.begin();
    assert.equal(first.ads_n, 0);
    assert.equal(readBits(DATA, pin => first[pin]), 0x12345678);
    assert.equal(f.end(), null);
    const second = f.begin();
    assert.equal(second.d8, 'Z');
    assert.equal(f.end(), null);
    assert.equal(f.phase(), null);
    assert.equal(f.phase().value, ROM_WORD);
});

test('a disconnected READY# cannot acknowledge a read', () => {
    const f = fixture({disconnect: 'ready_n'});
    f.reset();
    f.bus.submit({kind: 'code-read', address: RESET_VECTOR, width: 4});
    for (let phase = 0; phase < 3; phase++) assert.equal(f.phase(), null);
    assert.throws(() => f.phase({ready_n: 0}), /FLOATING: cpu\.ready_n/);
});
