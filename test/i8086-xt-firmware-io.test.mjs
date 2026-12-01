import {test} from 'node:test';
import assert from 'node:assert/strict';
import {I8086Machine, PCXT8086, PCXT8086_FIRMWARE} from '../src/i8086-machine.js';

function bootBoard() {
    const m = new I8086Machine(PCXT8086_FIRMWARE);
    m._out(0x63, 0x99); // XT PPI A and C input, B output
    return m;
}

test('XT firmware reads both equipment switch banks with inactive check lines', () => {
    const m = bootBoard();
    m._out(0x61, 0x40);
    assert.equal(m._in(0x62) & 0xcf, 0x0d);
    m._out(0x61, 0x48);
    assert.equal(m._in(0x62) & 0xcf, 0x02);
    const legacy = new I8086Machine(PCXT8086);
    legacy._out(0x63, 0x99);
    assert.equal(legacy._in(0x62), 0xff);
});

test('XT keyboard BAT requires a long clock hold and waits for latch enable', () => {
    const m = bootBoard();
    const held = Math.ceil(m.clockHz / 50);
    const response = Math.ceil(m.clockHz / 1000);
    m._out(0x61, 0);
    m._advanceChips(held - 1);
    m._out(0x61, 0x40);
    m._advanceChips(response);
    assert.equal(m._in(0x60), 0);
    m._out(0x61, 0);
    assert.equal(m.keyIn(0x1e), false);
    m._advanceChips(held);
    m._out(0x61, 0xc0);
    m._advanceChips(response);
    assert.equal(m._in(0x60), 0);
    assert.equal(m.keyIn(0x1e), false);
    const snapshot = m.saveState();
    for (const board of [m, bootBoard()]) {
        if (board !== m) board.loadState(snapshot);
        board._out(0x61, 0x40);
        assert.equal(board._in(0x60), 0xaa);
        assert.equal(board.chips.pic1.irr & 2, 2);
        board._out(0x61, 0xc0);
        assert.equal(board._in(0x60), 0);
        board._out(0x61, 0x40);
        assert.equal(board.keyIn(0x1e), true);
        assert.equal(board._in(0x60), 0x1e);
    }
});

test('XT timer channel 1 advances DMA refresh only while channel 0 is enabled', () => {
    const m = bootBoard();
    m._out(0x01, 1); m._out(0x01, 0); // two refresh pulses to terminal count
    m._out(0x0b, 0x58); // channel 0 single, auto-init, DMA read
    m._out(0x43, 0x54); m._out(0x41, 18); // channel 1 rate generator
    m.chips.pit1.advance(180);
    assert.equal(m._in(0x08) & 1, 0);
    assert.equal(m.chips.dma1.channels[0].curAddr, 0);
    m._out(0x0a, 0); // unmask channel 0
    m.chips.pit1.advance(18);
    assert.equal(m.chips.dma1.channels[0].curAddr, 1);
    assert.equal(m._in(0x08) & 1, 0);
    m.chips.pit1.advance(18);
    assert.equal(m.chips.dma1.channels[0].curAddr, 0, 'auto-init restored the base');
    assert.equal(m._in(0x08) & 1, 1);
    assert.equal(m._in(0x08) & 1, 0, 'status read clears terminal count');
});
