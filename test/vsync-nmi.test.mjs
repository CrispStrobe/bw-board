// vsync → NMI (config {kind:'simplevga', nmi:true}) — the Bad Apple
// pacing hookup: the VGA frame pulse on the 6502's NMI pin. Oracle
// arithmetic: the frame pulse is a 60 Hz square (machine-time derived),
// one FALLING edge per frame → the NMI counter advances 60/second.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { M6502Machine } from '../src/m6502-machine.js';

test('the frame pulse fires NMI once per frame', () => {
    const rom = new Uint8Array(0x8000).fill(0xea);
    rom.set([0x4c, 0x00, 0x80], 0x0000);        // main: jmp main
    rom.set([0xe6, 0x10, 0x40], 0x0005);        // nmi: inc $10, rti
    rom.set([0x05, 0x80, 0x00, 0x80, 0x05, 0x80], 0x7ffa); // NMI/RESET/IRQ
    const m = new M6502Machine({
        clockHz: 1_000_000,
        regions: [
            { kind: 'ram', start: 0x0000, end: 0x3fff },
            { kind: 'rom', start: 0x8000, end: 0xffff },
        ],
        chips: [
            { kind: 'via', name: 'via1', at: 0x6000 },
            { kind: 'simplevga', name: 'vga1', nmi: true },
        ],
    }, {});
    m.loadRom(rom, 0x8000);
    m.cpu.pc = 0x8000;
    m.advanceToMs(500);
    const frames = m.mem[0x10];
    assert.ok(frames >= 28 && frames <= 32,
        `expected ~30 NMIs in 500 ms at 60 Hz, got ${frames}`);
});

test('without nmi:true the pulse stays a PA4 signal only', () => {
    const rom = new Uint8Array(0x8000).fill(0xea);
    rom.set([0x4c, 0x00, 0x80], 0x0000);
    rom.set([0xe6, 0x10, 0x40], 0x0005);
    rom.set([0x05, 0x80, 0x00, 0x80, 0x05, 0x80], 0x7ffa);
    const m = new M6502Machine({
        clockHz: 1_000_000,
        regions: [
            { kind: 'ram', start: 0x0000, end: 0x3fff },
            { kind: 'rom', start: 0x8000, end: 0xffff },
        ],
        chips: [
            { kind: 'via', name: 'via1', at: 0x6000 },
            { kind: 'simplevga', name: 'vga1' },
        ],
    }, {});
    m.loadRom(rom, 0x8000);
    m.cpu.pc = 0x8000;
    m.advanceToMs(200);
    assert.equal(m.mem[0x10], 0);
});

function framebufferMachine(nmi, {waiting = false, simpleVga = false, via = false} = {}) {
    const chips = [{kind: 'framebuffer', name: 'fb', at: 0x2000, nmi}];
    if (simpleVga) chips.push({kind: 'simplevga', name: 'vga', nmi: true});
    if (via) chips.push({kind: 'via', name: 'via', at: 0x6000});
    const machine = new M6502Machine({
        // A non-integral period exposes drift if each frame is rounded independently.
        clockHz: 1_000_000,
        regions: [
            {kind: 'ram', start: 0x0000, end: 0x3fff},
            {kind: 'rom', start: 0x8000, end: 0xffff},
        ],
        chips,
    });
    const rom = new Uint8Array(0x8000).fill(0xea);
    rom.set([waiting ? 0xcb : 0xea, 0x4c, 0x00, 0x80]); // [wai or nop]; jmp $8000
    rom.set([0xe6, 0x10, 0x40], 5); // inc $10; rti
    rom.set([0x05, 0x80, 0x00, 0x80], 0x7ffa);
    machine.loadRom(rom);
    machine.reset();
    return machine;
}

test('a shared-RAM framebuffer generates 60 Hz NMI only when wired', () => {
    const connected = framebufferMachine(true);
    const disconnected = framebufferMachine(undefined);
    for (const machine of [connected, disconnected]) machine.advanceToMs(1001);
    assert.equal(connected.mem[0x10], 60);
    assert.equal(disconnected.mem[0x10], 0);
});

test('framebuffer VSYNC wakes WAI at the boundary and replays after restore', () => {
    const machine = framebufferMachine(true, {waiting: true});
    machine.advanceToMs(16.665);
    assert.equal(machine.cycles, 16667 + 7, 'the waiting core jumps only as far as the first edge');
    assert.equal(machine.cpu.pc, 0x8005);
    assert.equal(machine.mem[0x10], 0, 'the handler has yet to execute');
    const before = machine.saveState();
    machine.advanceToMs(50.02);
    assert.equal(machine.mem[0x10], 3);
    const after = machine.saveState();
    machine.loadState(before);
    machine.advanceToMs(50.02);
    assert.deepEqual(machine.saveState(), after);
});

test('coincident VGA wires deliver one NMI per frame', () => {
    const machine = framebufferMachine(true, {simpleVga: true});
    machine.advanceToMs(1001);
    assert.equal(machine.mem[0x10], 60);
});

test('framebuffer VSYNC remains pending when the edge falls during IRQ entry', () => {
    const machine = framebufferMachine(true, {via: true});
    machine.mem.set([0x08, 0x80], 0xfffe);
    machine.cycles = 16662;
    machine.cpu.p &= ~0x04;
    const via = machine.chips.via;
    via.write(4, 0); // timer 1 latch low
    via.write(5, 0); // start timer 1
    via.write(14, 0xc0); // enable timer 1 IRQ
    machine.step();
    assert.equal(machine.cycles, 16678, 'instruction, IRQ entry and NMI entry all consume cycles');
    assert.equal(machine.cpu.pc, 0x8005, 'NMI handler takes priority over the first IRQ instruction');
});
