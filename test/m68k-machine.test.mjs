import test from 'node:test';
import assert from 'node:assert/strict';
import {createM68kMachine} from '../src/m68k-machine.js';

test('68000 bench validates and preserves the reset ROM and bounds CPU slices', async () => {
    const HEAPU8 = new Uint8Array(0x10000);
    const createCpu = async () => ({HEAPU8, _bw68k_init () { HEAPU8.fill(0); },
        _bw68k_rom: () => 0, _bw68k_reset () {}, _bw68k_run: cycles => cycles,
        _bw68k_rx: byte => byte === 1, _bw68k_get: index => index});
    await assert.rejects(createM68kMachine(createCpu, {rom: new Uint8Array(7)}), /reset vectors/);
    const rom = Uint8Array.of(0, 0x20, 0, 0, 0, 0, 0, 8);
    const machine = await createM68kMachine(createCpu, {rom});
    rom[1] = 0xff;
    machine.reset();
    assert.equal(HEAPU8[1], 0x20);
    assert.throws(() => machine.runFor(100001), /CPU slice/);
    assert.equal(machine.runFor(10), 10);
    assert.equal(machine.sendSerial(1), true);
    assert.equal(machine.sendSerial(2), false);
    assert.deepEqual(machine.registers(), {
        d: [0, 1, 2, 3, 4, 5, 6, 7], a: [8, 9, 10, 11, 12, 13, 14, 15], pc: 16, sr: 17
    });
});
