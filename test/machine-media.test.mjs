// machine-media — the describable "load software onto the machine"
// surface. What these pin down: slots describe truthfully per kind, a
// raw ROM lands at its slot address, Intel HEX self-locates, and the
// multi-file case (both 128K ROM pages in one entries map) applies
// atomically with honest per-slot errors for what cannot load.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeMedia, applyMedia, parseIhex } from '../src/machine-media.js';
import { M6502Machine, GPASCAL } from '../src/m6502-machine.js';
import { createZ80Target } from '../src/z80-target-factory.js';
import { saveSNA, saveSNA128, SNA128_SIZE } from '../src/zx-sna.js';
import { saveZ80 } from '../src/zx-z80file.js';


test('slots describe per kind; MCU kinds have none (they flash)', () => {
    assert.ok(describeMedia('eater6502').some((s) => s.id === 'rom'));
    assert.equal(describeMedia('zx128').filter((s) => s.id.startsWith('rom')).length, 2);
    assert.deepEqual(describeMedia('avr8js'), []);
    assert.ok(describeMedia('i80386').some((s) => s.id === 'dosbox-conf'));
    assert.ok(describeMedia('i80286').some((s) => s.id === 'dosbox-conf'));
});

test('parseIhex self-locates', () => {
    // two bytes at $8000: A9 42 (LDA #$42)
    const { bytes, origin } = parseIhex(':02800000A94293\n:00000001FF\n');
    assert.equal(origin, 0x8000);
    assert.deepEqual([...bytes], [0xa9, 0x42]);
});

test('a raw ROM applies to a live 6502 machine at the slot address', () => {
    const m = new M6502Machine(GPASCAL, {});
    const rom = new Uint8Array(0x8000).fill(0xea);
    rom[0x7ffc] = 0x00; rom[0x7ffd] = 0x80;
    const { applied, errors } = applyMedia({ machine: m, kind: 'gpascal' }, { rom });
    assert.deepEqual(applied, ['rom']);
    assert.deepEqual(errors, []);
    assert.equal(m.mem[0x8000], 0xea);
    assert.equal(m.mem[0xfffd], 0x80);
});

test('multi-file: both 128K ROM pages in one map; failures stay per-slot', () => {
    const roms = [new Uint8Array(0x4000), new Uint8Array(0x4000)];
    const machine = { roms };
    const page0 = new Uint8Array(0x4000).fill(1);
    const page1 = new Uint8Array(0x4000).fill(2);
    const { applied, errors } = applyMedia({ machine, kind: 'zx128' },
        { rom0: page0, rom1: page1, tape: new Uint8Array(4) });
    assert.deepEqual(applied.sort(), ['rom0', 'rom1']);
    assert.equal(roms[0][0], 1);
    assert.equal(roms[1][0], 2);
    // the fake machine has no tape deck: that slot errors, the ROMs stand
    assert.equal(errors.length, 1);
    assert.equal(errors[0].slot, 'tape');
});

test('unknown slots are named, not thrown', () => {
    const { applied, errors } = applyMedia({ machine: {}, kind: 'eater6502' },
        { floppy: new Uint8Array(1) });
    assert.deepEqual(applied, []);
    assert.equal(errors[0].slot, 'floppy');
    assert.match(errors[0].error, /unknown slot/);
});

// ── AT24C64 EEPROM media slot ────────────────────────────────────

test('describeMedia adds eeprom slot when circuit has at24c64 part', () => {
    const parts = [
        { id: 'eep1', kind: 'at24c64', declName: 'animStore' },
        { id: 'mcu', kind: 'mcu' },
    ];
    const slots = describeMedia('eater6502', { parts });
    const eepromSlot = slots.find(s => s.id === 'eeprom:eep1');
    assert.ok(eepromSlot, 'should have eeprom slot for at24c64 part');
    assert.match(eepromSlot.label, /animStore/);
    assert.ok(eepromSlot.accept.includes('.bin'));
    assert.ok(eepromSlot.accept.includes('.hex'));
});

test('describeMedia returns no eeprom slot when no at24c64 in circuit', () => {
    const parts = [{ id: 'mcu', kind: 'mcu' }];
    const slots = describeMedia('eater6502', { parts });
    assert.ok(!slots.some(s => s.id.startsWith('eeprom:')));
});

test('describeMedia with no parts option still works (backward compat)', () => {
    const slots = describeMedia('eater6502');
    assert.ok(slots.some(s => s.id === 'rom'));
    assert.ok(!slots.some(s => s.id.startsWith('eeprom:')));
});

test('applyMedia eeprom slot writes contents via board.setPartParam', () => {
    const parts = [{ id: 'eep1', kind: 'at24c64', declName: 'store' }];
    const written = {};
    const board = {
        setPartParam(partId, param, value) { written[`${partId}.${param}`] = value; },
    };
    const data = new Uint8Array([0x41, 0x42, 0x43]);
    const { applied, errors } = applyMedia(
        { machine: {}, kind: 'eater6502' },
        { 'eeprom:eep1': data },
        { parts, board },
    );
    assert.deepEqual(applied, ['eeprom:eep1']);
    assert.deepEqual(errors, []);
    assert.deepEqual(written['eep1.contents'], [0x41, 0x42, 0x43]);
});

test('applyMedia eeprom slot rejects files > 8192 bytes', () => {
    const parts = [{ id: 'eep1', kind: 'at24c64' }];
    const big = new Uint8Array(8193);
    const { applied, errors } = applyMedia(
        { machine: {}, kind: 'eater6502' },
        { 'eeprom:eep1': big },
        { parts },
    );
    assert.deepEqual(applied, []);
    assert.equal(errors.length, 1);
    assert.match(errors[0].error, /exceeds.*8192/);
});

test('applyMedia eeprom slot accepts Intel HEX', () => {
    const parts = [{ id: 'eep1', kind: 'at24c64' }];
    const written = {};
    const board = {
        setPartParam(partId, param, value) { written[`${partId}.${param}`] = value; },
    };
    // Two bytes at address 0: 0xA9, 0x42
    const hex = ':02000000A94214\n:00000001FF\n';
    const hexBytes = new TextEncoder().encode(hex);
    const { applied, errors } = applyMedia(
        { machine: {}, kind: 'eater6502' },
        { 'eeprom:eep1': hexBytes },
        { parts, board },
    );
    assert.deepEqual(applied, ['eeprom:eep1']);
    assert.deepEqual(errors, []);
    assert.deepEqual(written['eep1.contents'], [0xa9, 0x42]);
});

test('Spectrum snapshot slot cold-loads a ROM and saved CPU, RAM and video state', async () => {
    const formats = [
        ['zx48', saveSNA],
        ['zx48', saveZ80],
        ['zx128', saveZ80]
    ];
    for (const [kind, save] of formats) {
        const config = kind === 'zx48' ? {ula: true, regions: [{kind: 'rom', start: 0, end: 0x3fff}]}
            : {zx128: true};
        const source = await createZ80Target({config});
        const destination = await createZ80Target({config});
        const {machine} = source.adapter;
        const restored = destination.adapter.machine;
        try {
            machine.cpu.sp = 0xff00;
            machine.cpu.pc = 0x8123;
            machine.cpu.a = 0x42;
            machine.writeBus(0x4000, 0x81);
            machine.ula.border = 3;
            const rom = new Uint8Array(0x4000).fill(0xf3);
            const romSlots = kind === 'zx48' ? {rom} : {rom0: rom, rom1: rom};
            const entries = {...romSlots, snapshot: save(machine)};
            assert.deepEqual(applyMedia(destination, entries, {kind}), {
                applied: Object.keys(entries), errors: []
            });
            assert.equal(restored.cpu.pc, 0x8123);
            assert.equal(restored.cpu.sp, 0xff00);
            assert.equal(restored.cpu.a, 0x42);
            assert.equal(restored.readBus(0x4000), 0x81);
            assert.equal(restored.readBus(0), 0xf3);
            assert.equal(restored.ula.border, 3);
        } finally {
            source.target.destroy?.();
            destination.target.destroy?.();
        }
    }
});

for (const bank of [3, 5]) {
    test(`restore 128K SNA with bank ${bank} through both public routes`, async t => {
        const profile = {config: {zx128: true}};
        const source = await createZ80Target(profile);
        const destination = await createZ80Target(profile);
        const viaDebugger = await createZ80Target(profile);
        const narrow = await createZ80Target({config: {ula: true}});
        for (const candidate of [source, destination, viaDebugger, narrow]) {
            t.after(() => candidate.target.destroy?.());
        }
        const {machine} = source.adapter;
        for (let b = 0; b < 8; b++) machine.pages[b].fill(0xa0 + b);
        machine._setBank(0x28 | bank);
        machine.cpu.pc = 0x8100;
        machine.pages[2].set([0x3a, 0x00, 0xc0, 0x32, 0x00, 0x60], 0x100); // LD A,($C000); LD ($6000),A
        const snapshot = saveSNA128(machine);
        assert.equal(snapshot.length, bank === 5 ? 147487 : SNA128_SIZE);

        assert.deepEqual(applyMedia(destination, {snapshot}, {kind: 'zx128'}), {
            applied: ['snapshot'], errors: []
        });
        assert.equal(viaDebugger.target.loadSnapshot(snapshot), true);
        for (const {adapter: {machine: restored}} of [destination, viaDebugger]) {
            assert.deepEqual(restored.pages, machine.pages);
            assert.deepEqual(restored._bank, machine._bank);
            assert.equal(restored.cpu.pc, 0x8100);
            restored.step();
            restored.step();
            assert.equal(restored.readBus(0x6000), 0xa0 + bank);
        }

        narrow.adapter.machine.cpu.pc = 0x1234;
        const refused = applyMedia(narrow, {snapshot}, {kind: 'zx48'});
        assert.deepEqual(refused.applied, []);
        assert.match(refused.errors[0].error, /128K .SNA requires a zx128/);
        assert.equal(narrow.target.loadSnapshot(snapshot), false);
        assert.equal(narrow.adapter.machine.cpu.pc, 0x1234);

        if (bank === 5) {
            const cut = snapshot.subarray(0, SNA128_SIZE);
            const live = destination.adapter.machine;
            const before = live.cpu.pc;
            const truncated = applyMedia(destination, {snapshot: cut}, {kind: 'zx128'});
            assert.deepEqual(truncated.applied, []);
            assert.match(truncated.errors[0].error, /expected 147487/);
            assert.equal(live.cpu.pc, before);
            assert.equal(live.readBus(0x6000), 0xa5);
        }
    });
}

test('snapshot slot preserves a 128K Z80 file that has the same length as a 128K SNA', async t => {
    const source = await createZ80Target({config: {zx128: true}});
    const destination = await createZ80Target({config: {zx128: true}});
    t.after(() => source.target.destroy?.());
    t.after(() => destination.target.destroy?.());
    const {machine} = source.adapter;
    for (const [bank, page] of machine.pages.entries()) {
        for (let i = 0; i < page.length; i++) page[i] = 2 * bank + (i & 1);
    }
    // One 84-byte run saves 80 bytes from the literal page stream.
    machine.pages[0].fill(0x20, 0, 84);
    machine.cpu.pc = 0x8123;
    machine._setBank(6);
    const snapshot = saveZ80(machine);
    assert.equal(snapshot.length, SNA128_SIZE);
    assert.deepEqual(applyMedia(destination, {snapshot}, {kind: 'zx128'}), {applied: ['snapshot'], errors: []});
    assert.equal(destination.adapter.machine.cpu.pc, 0x8123);
    assert.deepEqual(destination.adapter.machine.pages, machine.pages);
});

test('bad snapshots report a slot error and leave a live Spectrum untouched', async () => {
    const destination = await createZ80Target({config: {ula: true}});
    const source128 = await createZ80Target({config: {zx128: true}});
    const {machine} = destination.adapter;
    machine.cpu.pc = 0x1234;
    machine.cpu.a = 42;
    machine.ula.border = 4;
    machine.writeBus(0x8000, 0x7b);
    try {
        const malformed = new Uint8Array(30);
        malformed[6] = 0x13; // A v1 header with a nonzero PC but no RAM.
        const compressed = saveZ80(machine);
        const extended = saveZ80(source128.adapter.machine);
        const damagedRun = Uint8Array.of(...compressed.slice(0, 30), 0xed, 0xed, 8);
        const cases = [
            [compressed.subarray(0, 35), /compressed .*RAM|compressed .*run/],
            [damagedRun, /compressed .*run/],
            [extended.subarray(0, 34), /extended .*header/],
            [extended.subarray(0, -1), /truncated .*page/],
            [new Uint8Array(2), /shorter than the v1 header/],
            [malformed, /truncated/],
            [saveZ80(source128.adapter.machine), /requires a zx128/]
        ];
        for (const [snapshot, message] of cases) {
            const {applied, errors} = applyMedia(destination, {snapshot}, {kind: 'zx48'});
            assert.deepEqual(applied, []);
            assert.equal(errors[0].slot, 'snapshot');
            assert.match(errors[0].error, message);
            assert.equal(destination.target.loadSnapshot(snapshot), false);
            assert.equal(machine.cpu.pc, 0x1234);
            assert.equal(machine.cpu.a, 42);
            assert.equal(machine.ula.border, 4);
            assert.equal(machine.readBus(0x8000), 0x7b);
        }
    } finally {
        destination.target.destroy?.();
        source128.target.destroy?.();
    }
});

test('an explicit Z80 format overrides the identical 48K SNA byte count', async t => {
    const source = await createZ80Target({config: {ula: true}});
    const destination = await createZ80Target({config: {ula: true}});
    t.after(() => source.target.destroy?.());
    t.after(() => destination.target.destroy?.());
    const {machine} = source.adapter;
    const ram = machine.mem.subarray(0x4000);
    for (let i = 0; i < ram.length; i++) ram[i] = 1 + (i & 1);
    // One 11-byte run reduces the compressed v1 file to exactly SNA_SIZE.
    ram.fill(0x33, 0, 11);
    machine.cpu.pc = 0x8123;
    machine.cpu.sp = 0xc234;
    const snapshot = saveZ80(machine);
    assert.equal(snapshot.length, 49179);
    const result = applyMedia(destination, {snapshot}, {kind: 'zx48', snapshotFormat: 'z80'});
    assert.deepEqual(result, {applied: ['snapshot'], errors: []});
    const restored = destination.adapter.machine;
    assert.equal(restored.cpu.pc, 0x8123);
    assert.equal(restored.cpu.sp, 0xc234);
    assert.deepEqual(restored.mem.subarray(0x4000), ram);

    const refused = applyMedia(destination, {snapshot: snapshot.subarray(0, -1)},
        {kind: 'zx48', snapshotFormat: 'sna'});
    assert.deepEqual(refused.applied, []);
    assert.match(refused.errors[0].error, /SNA.*size/);
    assert.equal(restored.cpu.pc, 0x8123);
});

test('debugger honors a declared snapshot format and rejects unknown formats', async t => {
    const source = await createZ80Target({config: {ula: true}});
    const destination = await createZ80Target({config: {ula: true}});
    t.after(() => source.target.destroy?.());
    t.after(() => destination.target.destroy?.());
    source.adapter.machine.cpu.pc = 0x8420;
    source.adapter.machine.cpu.sp = 0xc000;
    const snapshot = saveSNA(source.adapter.machine);
    assert.equal(destination.target.loadSnapshot(snapshot, 'other'), false);
    assert.equal(destination.target.loadSnapshot(snapshot, 'z80'), false);
    assert.equal(destination.adapter.machine.cpu.pc, 0);
    assert.equal(destination.target.loadSnapshot(snapshot, 'sna'), true);
    assert.equal(destination.adapter.machine.cpu.pc, 0x8420);
});
