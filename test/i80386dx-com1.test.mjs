import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
    createI80386DXBootROM, createI80386DXCOM1EchoROM, createI80386DXMemoryBoard
} from '../src/experimental/i80386dx-memory-board.js';

const COM1 = 0x3f8;
const movDX = port => [0xba, port & 0xff, port >> 8];
const write = (register, byte) => [...movDX(COM1 + register), 0xb0, byte, 0xee];
const read = register => [...movDX(COM1 + register), 0xec];
const post = [0xe6, 0x80];
const makeROM = program => {
    const rom = createI80386DXBootROM();
    rom.set([...program, 0xf4], 0x100);
    return rom;
};
const createBoard = (netBackend, program, options) => createI80386DXMemoryBoard({
    enabled: true, cpuPackage: 'pga132', netBackend, com1: true, rom: makeROM(program), ...options
});

function until(board, predicate) {
    for (let i = 0; i < 400; i++) {
        const transfer = board.stepPhase();
        if (predicate(transfer)) return transfer;
    }
    assert.fail('386DX ROM did not reach the expected transfer');
}

for (const backend of ['reference', 'compiled']) {
    test(`${backend}: a PGA ROM configures the UART, reads LSR and echoes two binary bytes`, () => {
        const board = createBoard(backend, [
            ...write(3, 0x80), ...write(0, 12), ...write(1, 0), ...read(0), ...post,
            ...write(3, 3), ...write(2, 1),
            ...read(5), ...post,
            ...read(0), 0xee, ...read(0), 0xee,
            ...read(5), ...post
        ]);
        assert.ok(board.describeTopology().parts.some(part => part.id === 'com1'));
        board.stepPhase({reset: true});
        until(board, transfer => transfer?.kind === 'io-write' && transfer.address === COM1 + 2);
        assert.equal(board.snapshot().postByte, 12); // DLAB selects DLL
        assert.equal(board.serialIn(0), true);
        assert.equal(board.serialIn(0xa6), true);
        until(board, transfer => transfer?.kind === 'io-write' && transfer.address === 0x80);
        assert.equal(board.snapshot().postByte, 0x61); // DR, THRE, TEMT
        assert.equal(board.runPhases(240).cpu.status, 'halted');
        assert.equal(board.snapshot().postByte, 0x60); // both received bytes consumed
        assert.deepEqual(board.drainSerial(), [0, 0xa6]);
        assert.deepEqual(board.drainSerial(), []);
    });

    test(`${backend}: READY# holds RBR and THR accesses until acknowledgement`, () => {
        const board = createBoard(backend, [...read(0), 0xee]);
        board.stepPhase({reset: true});
        until(board, transfer => transfer?.kind === 'code-read' && transfer.address === 0xf0103);
        board.serialIn(0x31);
        for (let i = 0; i < 12; i++) assert.equal(board.stepPhase({holdReady: true}), null);
        assert.equal(board.snapshot().cpu.retired, 2);
        assert.deepEqual(board.drainSerial(), []);
        board.serialIn(0xc5);
        const input = until(board, transfer => transfer?.kind === 'io-read');
        assert.equal(input.value, 0xc5); // non-FIFO UART overwrites the unread RBR
        assert.ok(input.waits > 0);
        until(board, transfer => transfer?.kind === 'code-read' && transfer.address === 0xf0104);
        for (let i = 0; i < 12; i++) assert.equal(board.stepPhase({holdReady: true}), null);
        assert.deepEqual(board.drainSerial(), []);
        const output = until(board, transfer => transfer?.kind === 'io-write');
        assert.ok(output.waits > 0);
        assert.equal(board.runPhases(20).cpu.status, 'halted');
        assert.deepEqual(board.drainSerial(), [0xc5]);
    });

    test(`${backend}: a missing UART data connection faults before the CPU retires OUT`, () => {
        const board = createBoard(backend, write(0, 0x41), {
            editWires: wires => wires.filter(wire => !(wire.to === 'com1' && wire.toTerminal === 'd0'))
        });
        board.stepPhase({reset: true});
        assert.throws(() => board.runPhases(120), /FLOATING: com1\.d0/);
        assert.equal(board.snapshot().cpu.retired, 3);
        assert.deepEqual(board.drainSerial(), []);
    });

    test(`${backend}: swapping two UART data wires changes the emitted byte`, () => {
        const board = createBoard(backend, write(0, 0x41), {
            editWires: wires => wires.map(wire => wire.to !== 'com1' ? wire : {
                ...wire, toTerminal: {d0: 'd1', d1: 'd0'}[wire.toTerminal] ?? wire.toTerminal
            })
        });
        board.stepPhase({reset: true});
        assert.equal(board.runPhases(120).cpu.status, 'halted');
        assert.deepEqual(board.drainSerial(), [0x42]);
    });

    test(`${backend}: RESET clears unread COM1 input and cancels a held transmit`, () => {
        const board = createBoard(backend, [...write(0, 0x41), ...read(5), ...post]);
        board.stepPhase({reset: true});
        until(board, transfer => transfer?.kind === 'code-read' && transfer.address === 0xf0105);
        board.serialIn(0x61);
        for (let i = 0; i < 10; i++) assert.equal(board.stepPhase({holdReady: true}), null);
        assert.deepEqual(board.drainSerial(), []);
        board.stepPhase({reset: true});
        assert.deepEqual(board.drainSerial(), []);
        assert.equal(board.runPhases(200).cpu.status, 'halted');
        assert.equal(board.snapshot().postByte, 0x60);
        assert.deepEqual(board.drainSerial(), [0x41]);
    });
}

test('COM1 is opt-in and adjacent ports are unmapped', () => {
    const stock = createI80386DXMemoryBoard({enabled: true});
    assert.ok(stock.describeTopology().parts.every(part => part.id !== 'com1'));
    assert.equal(stock.serialIn(0x41), false);
    stock.stepPhase({reset: true});
    assert.equal(stock.runPhases(160).postByte, 0x5a);
    const board = createBoard('compiled', [...movDX(0x400), 0xb0, 0x41, 0xee]);
    board.stepPhase({reset: true});
    assert.throws(() => board.runPhases(160), /UNMAPPED_CYCLE/);
    assert.deepEqual(board.drainSerial(), []);
});

test('the echo ROM polls without transmitting until a fresh input byte arrives', () => {
    const board = createBoard('reference', [], {rom: createI80386DXCOM1EchoROM()});
    board.stepPhase({reset: true});
    assert.equal(board.runPhases(240).cpu.status, 'running');
    assert.deepEqual(board.drainSerial(), []);
    for (const byte of [0x00, 0xd5]) {
        board.serialIn(byte);
        board.runPhases(240);
        assert.deepEqual(board.drainSerial(), [byte]);
    }
});
