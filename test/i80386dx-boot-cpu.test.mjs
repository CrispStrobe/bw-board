import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DigitalCircuit, bitPins, bitDrives, readBits} from '../src/experimental/digital-circuit.js';
import {getDevice} from '../src/devices.js';
import {registerBusMemory} from '../src/devices/bus-memory.js';
import {DigitalBusMemoryAdapter, settleBusMemories} from '../src/experimental/latched-memory-components.js';
import {I80386DXBootCPU} from '../src/experimental/i80386dx-boot-cpu.js';

const ADDRESS = bitPins('a', 32).slice(2);
const DATA = bitPins('d', 32);
const ENABLE = bitPins('be', 4).map(pin => `${pin}_n`);
const CONTROL = ['reset', 'ready_n', 'bs16_n'];
const SIGNALS = [...ADDRESS, ...ENABLE, 'w_r', 'm_io', 'd_c'];
const RELEASED = Object.fromEntries(DATA.map(pin => [pin, 'Z']));

registerBusMemory();

function wire(from, fromTerminal, to, toTerminal = fromTerminal) {
    return {from, fromTerminal, to, toTerminal};
}

function sramFixture(disconnectRam) {
    const sram = ENABLE.map((_, lane) => new DigitalBusMemoryAdapter({
        enabled: true, id: `ram${lane}`, kind: '62256', model: getDevice('62256')
    }));
    const chipSelects = ENABLE.map((_, lane) => `cs${lane}_n`);
    const decodeOutputs = [...chipSelects, 'oe_n'];
    const decode = {
        id: 'ramdecode', pins: [...SIGNALS, ...decodeOutputs], outputs: decodeOutputs,
        evaluate(read) {
            const word = readBits(ADDRESS, read);
            const selected = word !== null && word < 0x4000 && read('m_io') === 1;
            const write = read('w_r') === 1;
            return {
                oe_n: Number(!selected || write),
                // Every data line must be driven on reads. Writes honor the masks.
                ...Object.fromEntries(chipSelects.map((pin, lane) => [
                    pin, Number(!selected || (write && read(ENABLE[lane]) !== 0))
                ]))
            };
        }
    };
    const wires = SIGNALS.map(pin => wire('cpu', pin, decode.id));
    for (const [lane, memory] of sram.entries()) {
        wires.push(wire(decode.id, chipSelects[lane], memory.id, memory.select));
        wires.push(wire(decode.id, 'oe_n', memory.id, 'oeb'));
        wires.push(wire('control', 'ram_wr_n', memory.id, 'web'));
        wires.push(wire('control', 'vcc', memory.id), wire('control', 'gnd', memory.id));
        for (const [index, pin] of bitPins('a', 15).entries()) {
            wires.push(wire('cpu', ADDRESS[index], memory.id, pin));
        }
        for (const [index, pin] of bitPins('d', 8).entries()) {
            const cpuPin = DATA[lane * 8 + index];
            if (cpuPin !== disconnectRam) wires.push(wire('cpu', cpuPin, memory.id, pin));
        }
    }
    return {sram, parts: [decode, ...sram.map(memory => memory.part())], wires};
}

function fixture({postByte = 0xa5, noAlias = false, disconnect, opcode = 0xfa,
    program, withSram = false, disconnectRam} = {}) {
    const cpu = new I80386DXBootCPU({enabled: true});
    const bytes = new Uint8Array(0x10000).fill(0xff);
    bytes.set([0xea, 0x00, 0x01, 0x00, 0xf0], 0xfff0); // JMP FAR F000:0100
    bytes.set(program ?? [opcode, 0xb0, postByte, 0xe6, 0x80, 0xf4], 0x100); // CLI / MOV / OUT / HLT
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
    const peer = {id: 'post', pins: [...SIGNALS, ...DATA, 'ready_n', 'ads_n']};
    const memory = withSram ? sramFixture(disconnectRam) : {parts: [], wires: []};
    const controlPins = withSram ? [...CONTROL, 'ram_wr_n', 'vcc', 'gnd'] : CONTROL;
    const circuit = new DigitalCircuit({
        enabled: true,
        parts: [cpu.part(), rom, peer, ...memory.parts, {id: 'control', pins: controlPins, outputs: controlPins}],
        wires: [
            ...CONTROL.map(pin => ({from: 'control', fromTerminal: pin, to: 'cpu', toTerminal: pin})),
            ...rom.pins.filter(pin => pin !== disconnect)
                .map(pin => ({from: 'cpu', fromTerminal: pin, to: 'rom', toTerminal: pin})),
            ...peer.pins.map(pin => wire('cpu', pin, 'post')),
            ...memory.wires
        ]
    });
    const read = pin => circuit.require('cpu', pin);
    const post = pin => circuit.read('post', pin);
    const completed = [];
    const output = [];
    let posting = false;
    let writingRam = false;
    let busPhase = 0;
    function phase({reset = 0, stallPost = false, stallRam = false} = {}) {
        const memoryIdle = withSram ? {vcc: 1, gnd: 0, ram_wr_n: 1} : {};
        circuit.drive('control', {reset, ready_n: 0, bs16_n: 1, ...memoryIdle});
        circuit.settle();
        circuit.drive('cpu', cpu.beginPhase(read));
        circuit.settle();
        posting = readBits(ADDRESS, post) === 0x80 / 4 && post('m_io') === 0 &&
            post('w_r') === 1 && post('be0_n') === 0;
        writingRam = post('m_io') === 1 && post('w_r') === 1;
        if ((stallPost && posting) || (stallRam && writingRam)) {
            circuit.drive('control', {ready_n: 1});
            circuit.settle();
        }
        if (reset) busPhase = 0;
        else if (busPhase || post('ads_n') === 0) busPhase++;
        const acknowledging = busPhase >= 4 && busPhase % 2 === 0 && post('ready_n') === 0;
        if (withSram) {
            settleBusMemories(circuit, memory.sram);
            if (acknowledging && writingRam) {
                // Test controller counts phases from ADS# and pulses WE at
                // the READY# edge, before the CPU publishes completion.
                circuit.drive('control', {ram_wr_n: 0});
                settleBusMemories(circuit, memory.sram);
                circuit.drive('control', {ram_wr_n: 1});
                settleBusMemories(circuit, memory.sram);
            }
        }
        const result = cpu.endPhase(read);
        if (acknowledging) busPhase = 0;
        if (!result) return null;
        completed.push(result);
        if (result.kind === 'io-write') {
            assert.equal(acknowledging, true);
            assert.equal(posting, true, 'the wired POST decoder must select the cycle');
            assert.equal(post('ready_n'), 0);
            output.push(readBits(DATA.slice(0, 8), post));
        }
        return result;
    }
    function runUntil(predicate, options) {
        for (let i = 0; i < 512; i++) {
            phase(options);
            if (predicate()) return;
        }
        assert.fail('wired reset ROM exceeded the test phase budget');
    }
    phase({reset: 1});
    return {
        cpu, completed, output, phase, runUntil,
        get posting() { return posting; },
        get writingRam() { return writingRam; },
        readRam: address => memory.sram[address & 3].inspect().bytes[address >>> 2],
        writesByLane: () => memory.sram.map(bank => bank.inspect().writes),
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

const SRAM_PROGRAM = [
    0x66, 0xb8, 0x5a, 0xc3, 0x96, 0x17, // MOV EAX,0x1796c35a
    0x66, 0xa3, 0x03, 0x05,             // MOV [0x0503],EAX
    0x66, 0xb8, 0x00, 0x00, 0x00, 0x00, // MOV EAX,0
    0x66, 0xa1, 0x03, 0x05,             // MOV EAX,[0x0503]
    0xe6, 0x80,                         // OUT 0x80,AL
    0xf4                                // HLT
];

test('the 386 writes four wired SRAM banks and reloads an unaligned dword after clearing EAX', () => {
    const f = fixture({program: SRAM_PROGRAM, withSram: true});
    f.run();
    assert.deepEqual(f.completed.filter(cycle => cycle.kind === 'memory-write' || cycle.kind === 'memory-read')
        .map(({kind, address, width}) => [kind, address, width]), [
        ['memory-write', 0x503, 1], ['memory-write', 0x504, 3],
        ['memory-read', 0x503, 1], ['memory-read', 0x504, 3]
    ]);
    assert.deepEqual([0x503, 0x504, 0x505, 0x506].map(f.readRam), [0x5a, 0xc3, 0x96, 0x17]);
    assert.deepEqual(f.writesByLane(), [1, 1, 1, 1]);
    assert.equal(f.cpu.snapshot().eax, 0x1796c35a);
    assert.deepEqual(f.output, [0x5a]);
});

test('a stalled second SRAM write stays unretired and RESET preserves only the acknowledged first write', () => {
    const f = fixture({program: SRAM_PROGRAM, withSram: true});
    f.runUntil(() => f.completed.some(cycle => cycle.kind === 'memory-write'));
    assert.equal(f.cpu.snapshot().retired, 2);
    assert.deepEqual(f.writesByLane(), [0, 0, 0, 1]);
    for (let i = 0; i < 12; i++) f.phase({stallRam: true});
    assert.equal(f.writingRam, true);
    assert.equal(f.cpu.snapshot().retired, 2);
    assert.deepEqual(f.writesByLane(), [0, 0, 0, 1]);
    f.phase({reset: 1});
    assert.equal(f.cpu.snapshot().retired, 0);
    assert.equal(f.readRam(0x503), 0x5a);
    assert.deepEqual(f.writesByLane(), [0, 0, 0, 1]);
});

test('an unwired SRAM data pin faults the load and preserves the published accumulator', () => {
    const f = fixture({
        program: [0xb0, 0x7e, 0xa0, 0x03, 0x05, 0xf4], withSram: true, disconnectRam: 'd24'
    });
    assert.throws(() => f.run(), /FLOATING: cpu\.d24/);
    assert.equal(f.cpu.snapshot().eax, 0x7e);
    assert.equal(f.cpu.snapshot().retired, 2);
    assert.deepEqual(f.writesByLane(), [0, 0, 0, 0]);
});

test('byte and word moves preserve the accumulator bits outside the operand', () => {
    const f = fixture({withSram: true, program: [
        0x66, 0xb8, 0xcd, 0xab, 0x34, 0x12, // MOV EAX,0x1234abcd
        0xa3, 0x00, 0x05,                   // MOV [0x0500],AX
        0xb8, 0x66, 0x55,                   // MOV AX,0x5566
        0xa0, 0x01, 0x05,                   // MOV AL,[0x0501]
        0xa2, 0x02, 0x05,                   // MOV [0x0502],AL
        0xa1, 0x01, 0x05,                   // MOV AX,[0x0501]
        0xf4
    ]});
    f.run();
    assert.deepEqual([0x500, 0x501, 0x502].map(f.readRam), [0xcd, 0xab, 0xab]);
    assert.deepEqual(f.writesByLane(), [1, 1, 1, 0]);
    assert.equal(f.cpu.snapshot().eax, 0x1234abab);
});

test('a direct memory operand that exceeds the DS limit issues no data cycle', () => {
    const f = fixture({program: [0xa1, 0xff, 0xff, 0xf4], withSram: true});
    assert.throws(() => f.run(), /DATA_LIMIT/);
    assert.ok(f.completed.every(cycle => cycle.kind === 'code-read'));
    assert.equal(f.cpu.snapshot().retired, 1);
});

test('a disconnected SRAM write lane cannot commit the store or advance the visible CPU', () => {
    const f = fixture({program: SRAM_PROGRAM, withSram: true, disconnectRam: 'd24'});
    assert.throws(() => f.run(), /FLOATING: ram3\.d0/);
    assert.deepEqual(f.writesByLane(), [0, 0, 0, 0]);
    assert.equal(f.cpu.snapshot().retired, 2);
    assert.equal(f.cpu.snapshot().eip, 0x106);
    assert.equal(f.completed.some(cycle => cycle.kind === 'memory-write'), false);
});
