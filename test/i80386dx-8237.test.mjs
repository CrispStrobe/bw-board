import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createI80386DX8237ROM, createI80386DXMemoryBoard} from '../src/experimental/i80386dx-memory-board.js';

const payload = Uint8Array.of(0xef, 0xcd, 0xab, 0x89);
const memory = (board, address) => board.inspectMemory('ram' + (address & 3)).bytes[address >>> 2];

function boot(netBackend, options) {
    const board = createI80386DXMemoryBoard({
        enabled: true, cpuPackage: 'pga132', netBackend, isa8237: true, rom: createI80386DX8237ROM(), ...options
    });
    board.stepPhase({reset: true});
    return board;
}

function until(board, predicate, options) {
    for (let phase = 0; phase < 850; phase++) {
        const receipt = board.stepPhase(options);
        if (predicate(receipt, board.snapshot())) return receipt;
    }
    assert.fail('386DX did not reach expected 8237 state');
}

const modeByte = rom => rom.findIndex((byte, i) => byte === 0x46 && rom[i + 1] === 0xe6 && rom[i + 2] === 0x0b);

for (const backend of ['reference', 'compiled']) {
    test(`${backend}: ROM programming drives four single channel-2 grants and consumes TC once`, () => {
        const board = boot(backend);
        assert.equal(board.stageDMA8237(payload), true);
        assert.equal(board.stageDMA8237(payload), false);
        assert.equal(board.requestDMA({kind: 'memory-write', address: 0, width: 1}), false);
        const addresses = [];
        const grants = [];
        for (let phase = 0; phase < 850; phase++) {
            const receipt = board.stepPhase();
            const {hlda, cpu} = board.snapshot();
            if (hlda !== grants.at(-1)) grants.push(hlda);
            if (receipt?.master === 'dma') {
                assert.equal(receipt.width, 1);
                addresses.push(receipt.address);
            }
            if (cpu.status === 'halted') break;
        }
        assert.deepEqual(addresses, [0x503, 0x504, 0x505, 0x506]);
        assert.deepEqual(grants, [0, 1, 0, 1, 0, 1, 0, 1, 0]);
        const final = board.snapshot();
        assert.equal(final.postByte, 0xef);
        assert.equal(final.cpu.eax, 0x89abcdef);
        assert.equal(final.isa8237.terminalCounts, 1);
        assert.equal(final.isa8237.status, 0);
        assert.equal(final.isa8237.channel2.masked, true);
        assert.equal(final.isa8237.channel2.curCount, 0xffff);
        assert.equal(final.isa8237.channel2.curAddr, 0x507);
    });

    test(`${backend}: channel 2 can transfer CPU-written SRAM to the byte peripheral`, () => {
        const rom = createI80386DX8237ROM();
        rom[modeByte(rom)] = 0x4a;
        rom.copyWithin(0x140, 0x100, 0x130);
        rom.set([0x66, 0xb8, ...payload, 0x66, 0xa3, 0x03, 0x05, 0xea, 0x40, 0x01, 0, 0xf0], 0x100);
        const board = boot(backend, {rom});
        assert.equal(board.stageDMA8237(payload.length), true);
        assert.equal(board.runPhases(800).postByte, 0xef);
        assert.deepEqual(board.dma8237Output(), payload);
    });

    test(`${backend}: terminal count ends the peripheral stream even when data remains`, () => {
        const board = boot(backend);
        board.stageDMA8237(Uint8Array.of(...payload, 0x55, 0xaa));
        const final = board.runPhases(800);
        assert.equal(final.cpu.status, 'halted');
        assert.equal(final.isa8237.transferred, 4);
        assert.equal(memory(board, 0x507), 0);
        assert.equal(board.stageDMA8237(Uint8Array.of(0x61)), true);
    });

    test(`${backend}: READY# stalls the 8237 count and leaves SRAM untouched until acknowledgement`, () => {
        const board = boot(backend);
        board.stageDMA8237(payload);
        until(board, (_, state) => state.hlda === 1);
        for (let phase = 0; phase < 12; phase++) {
            assert.equal(board.stepPhase({holdReady: true}), null);
            assert.equal(board.snapshot().isa8237.channel2.curCount, 3);
            assert.equal(board.snapshot().isa8237.terminalCounts, 0);
            assert.equal(memory(board, 0x503), 0);
        }
        const transfer = until(board, receipt => receipt?.master === 'dma');
        assert.ok(transfer.waits > 0);
        assert.equal(board.snapshot().isa8237.channel2.curCount, 2);
        assert.equal(memory(board, 0x503), 0xef);
    });

    test(`${backend}: grounding DREQ prevents grants even with an unmasked channel`, () => {
        const board = boot(backend, {editWires: wires => wires.map(link => link.from !== 'dma_peripheral' ? link : {
            ...link, from: 'inputs', fromTerminal: 'gnd'
        })});
        board.stageDMA8237(payload);
        const final = board.runPhases(500);
        assert.equal(final.isa8237.channel2.masked, false);
        assert.equal(final.isa8237.transferred, 0);
        assert.equal(final.hlda, 0);
        assert.equal(memory(board, 0x503), 0);
    });

    test(`${backend}: channel 2 wraps at FFFFh without carrying into the page`, () => {
        const rom = createI80386DX8237ROM();
        rom.set([0xff, 0xe6, 4, 0xb0, 0xff], 0x107); // address low and high
        rom[0x10f] = 1; // count low, two bytes
        const board = boot(backend, {rom});
        board.stageDMA8237(payload.slice(0, 2));
        board.runPhases(600);
        assert.equal(board.snapshot().isa8237.terminalCounts, 1);
        assert.equal(board.snapshot().isa8237.channel2.curAddr, 1);
        assert.equal(memory(board, 0xffff), 0xef);
        assert.equal(memory(board, 0), 0xcd);
    });

    test(`${backend}: unsupported channel modes or page addresses fault at the I/O write`, () => {
        for (const [offset, byte, expected] of [[0x101, 1, /UNSUPPORTED_DMA_PAGE/],
            [modeByte(createI80386DX8237ROM()), 0x86, /UNSUPPORTED_DMA_MODE/]]) {
            const rom = createI80386DX8237ROM();
            rom[offset] = byte;
            const board = boot(backend, {rom});
            board.stageDMA8237(payload);
            assert.throws(() => board.runPhases(500), expected);
            assert.equal(board.snapshot().isa8237.transferred, 0);
        }
    });
}
