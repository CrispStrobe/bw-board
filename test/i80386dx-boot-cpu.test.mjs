import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DigitalCircuit, bitPins, bitDrives, readBits} from '../src/experimental/digital-circuit.js';
import {I80386DXBootCPU} from '../src/experimental/i80386dx-boot-cpu.js';

const ADDRESS = bitPins('a', 32).slice(2);
const DATA = bitPins('d', 32);
const ENABLE = bitPins('be', 4).map(pin => `${pin}_n`);
const CONTROL = ['reset', 'ready_n', 'bs16_n'];
const SIGNALS = [...ADDRESS, ...ENABLE, 'w_r', 'm_io', 'd_c'];
const RELEASED = Object.fromEntries(DATA.map(pin => [pin, 'Z']));

function fixture({postByte = 0xa5, noAlias = false, disconnect, opcode = 0xfa} = {}) {
    const cpu = new I80386DXBootCPU({enabled: true});
    const bytes = new Uint8Array(0x10000).fill(0xff);
    bytes.set([0xea, 0x00, 0x01, 0x00, 0xf0], 0xfff0); // JMP FAR F000:0100
    bytes.set([opcode, 0xb0, postByte, 0xe6, 0x80, 0xf4], 0x100); // CLI / MOV / OUT / HLT
    const rom = {
        id: 'rom', pins: [...SIGNALS, ...DATA], outputs: DATA,
        evaluate(read) {
            const word = readBits(ADDRESS, read);
            if (word === null || read('m_io') !== 1 || read('w_r') !== 0) return RELEASED;
            const address = word * 4;
            if (address < 0xffff0000 && (noAlias || (address >>> 16) !== 0x0f)) return RELEASED;
            const offset = address & 0xffff;
            const value = bytes[offset] | (bytes[offset + 1] << 8) |
                (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24);
            return bitDrives(DATA, value);
        }
    };
    const peer = {id: 'post', pins: [...SIGNALS, ...DATA, 'ready_n']};
    const circuit = new DigitalCircuit({
        enabled: true,
        parts: [cpu.part(), rom, peer, {id: 'control', pins: CONTROL, outputs: CONTROL}],
        wires: [
            ...CONTROL.map(pin => ({from: 'control', fromTerminal: pin, to: 'cpu', toTerminal: pin})),
            ...rom.pins.filter(pin => pin !== disconnect)
                .map(pin => ({from: 'cpu', fromTerminal: pin, to: 'rom', toTerminal: pin})),
            ...peer.pins.map(pin => ({from: 'cpu', fromTerminal: pin, to: 'post', toTerminal: pin}))
        ]
    });
    const read = pin => circuit.require('cpu', pin);
    const post = pin => circuit.read('post', pin);
    const completed = [];
    const output = [];
    let posting = false;
    function phase({reset = 0, stallPost = false} = {}) {
        circuit.drive('control', {reset, ready_n: 0, bs16_n: 1});
        circuit.settle();
        circuit.drive('cpu', cpu.beginPhase(read));
        circuit.settle();
        posting = readBits(ADDRESS, post) === 0x80 / 4 && post('m_io') === 0 &&
            post('w_r') === 1 && post('be0_n') === 0;
        if (stallPost && posting) {
            circuit.drive('control', {ready_n: 1});
            circuit.settle();
        }
        const result = cpu.endPhase(read);
        if (!result) return null;
        completed.push(result);
        if (result.kind === 'io-write') {
            assert.equal(posting, true, 'the wired POST decoder must select the cycle');
            assert.equal(post('ready_n'), 0);
            output.push(readBits(DATA.slice(0, 8), post));
        }
        return result;
    }
    function runUntil(predicate, options) {
        for (let i = 0; i < 128; i++) {
            phase(options);
            if (predicate()) return;
        }
        assert.fail('wired reset ROM exceeded the test phase budget');
    }
    phase({reset: 1});
    return {
        cpu, completed, output, phase, runUntil,
        get posting() { return posting; },
        run() { runUntil(() => cpu.snapshot().status === 'halted'); }
    };
}

test('the 386 core fetches from reset, far-jumps to the wired alias and emits the ROM-selected POST byte', () => {
    for (const byte of [0xa5, 0x3c]) {
        const f = fixture({postByte: byte});
        assert.equal(f.cpu.snapshot().csBase, 0xffff0000);
        f.run();
        assert.deepEqual(f.output, [byte]);
        assert.deepEqual(f.completed.filter(cycle => cycle.kind === 'code-read').map(cycle => cycle.address), [
            0xfffffff0, 0xfffffff1, 0xfffffff2, 0xfffffff3, 0xfffffff4,
            0xf0100, 0xf0101, 0xf0102, 0xf0103, 0xf0104, 0xf0105
        ]);
        assert.deepEqual(f.cpu.snapshot(), {
            cs: 0xf000, csBase: 0xf0000, eip: 0x106, eax: byte, edx: 0x300,
            eflags: 2, retired: 5, status: 'halted'
        });
    }
});

test('READY# stalls the POST instruction without publishing retirement or repeating the write', () => {
    const f = fixture();
    f.runUntil(() => f.posting, {stallPost: true});
    assert.equal(f.cpu.snapshot().retired, 3);
    assert.equal(f.cpu.snapshot().eip, 0x103);
    for (let i = 0; i < 12; i++) f.phase({stallPost: true});
    assert.equal(f.cpu.snapshot().retired, 3);
    assert.deepEqual(f.output, []);
    f.run();
    assert.deepEqual(f.output, [0xa5]);
    const writes = f.completed.filter(cycle => cycle.kind === 'io-write');
    assert.equal(writes.length, 1);
    assert.ok(writes[0].waits > 0);
});

test('asserting reset during a stalled POST cancels the write and allows a clean reboot', () => {
    const f = fixture();
    f.runUntil(() => f.posting, {stallPost: true});
    f.phase({reset: 1});
    assert.equal(f.cpu.snapshot().eip, 0xfff0);
    assert.equal(f.cpu.snapshot().retired, 0);
    assert.deepEqual(f.output, []);
    f.run();
    assert.deepEqual(f.output, [0xa5]);
    assert.equal(f.completed.filter(cycle => cycle.kind === 'io-write').length, 1);
});

test('a disconnected ROM lane faults on reset and removing the alias faults after the far jump', () => {
    const disconnected = fixture({disconnect: 'd0'});
    assert.throws(() => disconnected.run(), /FLOATING: cpu\.d0/);
    assert.equal(disconnected.cpu.snapshot().retired, 0);
    assert.deepEqual(disconnected.output, []);
    const alias = fixture({noAlias: true});
    assert.throws(() => alias.run(), /FLOATING: cpu\.d0/);
    assert.equal(alias.cpu.snapshot().retired, 1);
    assert.equal(alias.cpu.snapshot().eip, 0x100);
    assert.deepEqual(alias.output, []);
});

test('the boot adapter refuses unadmitted opcodes before they can have a bus effect', () => {
    const f = fixture({opcode: 0x66});
    assert.throws(() => f.run(), /UNSUPPORTED_BOOT_OPCODE: opcode 0x66/);
    assert.equal(f.cpu.snapshot().retired, 1);
    assert.equal(f.cpu.snapshot().status, 'faulted');
    assert.deepEqual(f.output, []);
});
