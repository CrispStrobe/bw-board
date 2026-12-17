// ENG-11 / MUSIC-01 — the combined W65C02 music workstation.
//
// One breadboard decode puts AY-3-8912 at $4000/$4001, TMS9918 at
// $6000/$6001 and the W65C22 VIA at $7000, with 16 KiB RAM below and the
// 32 KiB ROM above. A small original reset program configures all three
// chips; an 11,000-step run at 1 MHz must show VIA port B $55, one 13-pixel
// glyph in the TMS9918 text frame, and varying AY PCM at the declared tone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extract6502Machine } from '../src/m6502-extract.js';
import { M6502Machine } from '../src/m6502-machine.js';
import { freqFromCrossings } from './audio-analysis.mjs';

const HI = 'vcc1', LO = 'gnd1';

function musicCircuit({ gateBdirWithRwb = true, modePin = 'a0' } = {}) {
    const parts = [
        { id: HI, kind: 'vcc' },
        { id: LO, kind: 'gnd' },
        { id: 'cpu1', kind: 'w65c02' },
        { id: 'ram1', kind: '62256' },
        { id: 'rom1', kind: '28c256' },
        { id: 'psg1', kind: 'ay8912' },
        { id: 'vdp1', kind: 'tms9918' },
        { id: 'via1', kind: 'w65c22' },
        ...['glue1', 'glue2', 'glue3', 'glue4', 'glue5'].map((id) => ({ id, kind: '74hc00' })),
    ];
    const wires = [];
    const w = (from, ft, to, tt) => wires.push({ from, fromTerminal: ft, to, toTerminal: tt });
    for (let i = 0; i <= 14; i++) {
        w('cpu1', `a${i}`, 'ram1', `a${i}`);
        w('cpu1', `a${i}`, 'rom1', `a${i}`);
    }
    for (let i = 0; i <= 3; i++) w('cpu1', `a${i}`, 'via1', `rs${i}`);

    // glue1: ~A15, ~A14, RAM /CSB, ROM /CEB, midb low on $4000-$7FFF
    w('cpu1', 'a15', 'glue1', '1a'); w('cpu1', 'a15', 'glue1', '1b');
    w('cpu1', 'a14', 'glue1', '2a'); w('cpu1', 'a14', 'glue1', '2b');
    w('glue1', '1y', 'glue1', '3a'); w('glue1', '2y', 'glue1', '3b');
    w('glue1', '3y', 'ram1', 'csb');
    w('glue1', '1y', 'rom1', 'ceb');
    w('glue1', '1y', 'glue1', '4a'); w('cpu1', 'a14', 'glue1', '4b');

    // glue2: mid high $4000-$7FFF; AY select high $4000-$5FFF
    w('glue1', '4y', 'glue2', '1a'); w('glue1', '4y', 'glue2', '1b');
    w('cpu1', 'a13', 'glue2', '2a'); w('cpu1', 'a13', 'glue2', '2b');
    w('glue2', '1y', 'glue2', '3a'); w('glue2', '2y', 'glue2', '3b');
    w('glue2', '3y', 'glue2', '4a'); w('glue2', '3y', 'glue2', '4b');

    // glue3: hi_mid high $6000-$7FFF; VDP /select low $6000-$6FFF; VIA /select low $7000-$7FFF
    w('glue2', '1y', 'glue3', '1a'); w('cpu1', 'a13', 'glue3', '1b');
    w('glue3', '1y', 'glue3', '2a'); w('glue3', '1y', 'glue3', '2b');
    w('cpu1', 'a12', 'glue3', '3a'); w('cpu1', 'a12', 'glue3', '3b');
    w('glue3', '2y', 'glue3', '4a'); w('cpu1', 'a12', 'glue3', '4b');
    w('glue3', '4y', 'via1', 'cs2b');
    w(HI, 'vcc', 'via1', 'cs1');
    w('glue3', '2y', 'glue4', '1a'); w('glue3', '3y', 'glue4', '1b');
    w('glue4', '1y', 'vdp1', 'csrb');
    w('glue4', '1y', 'vdp1', 'cswb');
    w('cpu1', modePin, 'vdp1', 'mode');

    // AY BDIR/BC1 two-phase decode: latch/read at even, data write at odd.
    // ~RWB = NAND(rwb,rwb); gate 3 = NAND(sel,~RWB); gate 4 = ~gate 3.
    w('cpu1', 'rwb', 'glue4', '2a'); w('cpu1', 'rwb', 'glue4', '2b');
    if (gateBdirWithRwb) {
        w('glue2', '4y', 'glue4', '3a'); w('glue4', '2y', 'glue4', '3b');
        w('glue4', '3y', 'glue4', '4a'); w('glue4', '3y', 'glue4', '4b');
        w('glue4', '4y', 'psg1', 'bdir');
    } else {
        // Mis-wired: BDIR is the select itself, active during reads too.
        w('glue2', '4y', 'psg1', 'bdir');
    }
    w('cpu1', 'a0', 'glue5', '1a'); w('cpu1', 'a0', 'glue5', '1b');
    w('glue2', '4y', 'glue5', '2a'); w('glue5', '1y', 'glue5', '2b');
    w('glue5', '2y', 'glue5', '3a'); w('glue5', '2y', 'glue5', '3b');
    w('glue5', '3y', 'psg1', 'bc1');
    return { parts, wires };
}

function originalMusicRom() {
    const rom = new Uint8Array(0x8000);
    let p = 0;
    const emit = (...b) => { for (const x of b) rom[p++] = x & 0xff; };
    const lda = (v) => emit(0xa9, v);
    const sta = (a) => emit(0x8d, a & 0xff, a >> 8);
    // VIA: port B all outputs, then drive $55.
    lda(0xff); sta(0x7002);
    lda(0x55); sta(0x7000);
    // AY-3-8912 per the MUSIC-01 contract: R0=71, R1=0, R7=62, R8=15.
    for (const [reg, val] of [[0, 71], [1, 0], [7, 62], [8, 15]]) {
        lda(reg); sta(0x4000);
        lda(val); sta(0x4001);
    }
    // TMS9918 text mode: R1=$D0, R2=$00, R4=$01, R7=$F1.
    for (const [reg, val] of [[1, 0xd0], [2, 0x00], [4, 0x01], [7, 0xf1]]) {
        lda(val); sta(0x6001);
        lda(0x80 | reg); sta(0x6001);
    }
    // Name table first cell = character 1.
    lda(0x00); sta(0x6001);
    lda(0x40); sta(0x6001);
    lda(0x01); sta(0x6000);
    // Character 1 glyph at VRAM $0808.
    lda(0x08); sta(0x6001);
    lda(0x48); sta(0x6001);
    for (const b of [0x10, 0x18, 0x14, 0x10, 0x10, 0x70, 0x70, 0x00]) {
        lda(b); sta(0x6000);
    }
    // Park in a tight loop.
    const loop = 0x8000 + p;
    emit(0x4c, loop & 0xff, loop >> 8);
    rom[0x7ffc] = 0x00; rom[0x7ffd] = 0x80;
    rom[0x7ffe] = 0x00; rom[0x7fff] = 0x80;
    return rom;
}

function musicMachine(circuit) {
    const r = extract6502Machine(circuit);
    assert.ok(r.ok, r.reasons.join('; '));
    const m = new M6502Machine({ clockHz: 1_000_000, regions: r.regions, chips: r.chips }, {});
    m.mem.set(originalMusicRom(), 0x8000);
    m.cpu.reset();
    return { m, r };
}

test('ENG-11 combined decode extracts AY at $4000, TMS9918 at $6000 and VIA at $7000', () => {
    const r = extract6502Machine(musicCircuit());
    assert.ok(r.ok, r.reasons.join('; '));
    assert.deepEqual(r.regions, [
        { kind: 'ram', start: 0x0000, end: 0x3fff },
        { kind: 'rom', start: 0x8000, end: 0xffff },
    ]);
    assert.deepEqual(r.chips.find((c) => c.name === 'psg1'),
        { kind: 'psg8912', name: 'psg1', at: 0x4000, span: 0x2000, readMask: 1 });
    assert.deepEqual(r.chips.find((c) => c.name === 'vdp1'),
        { kind: 'vdp', name: 'vdp1', at: 0x6000, span: 0x1000 });
    assert.deepEqual(r.chips.find((c) => c.name === 'via1'),
        { kind: 'via', name: 'via1', at: 0x7000, span: 0x1000 });
    assert.ok(r.lines.includes('CHIP psg1 = AY38912 AT $4000'), r.lines.join('; '));
    assert.ok(r.lines.includes('CHIP vdp1 = TMS9918 AT $6000'), r.lines.join('; '));
    assert.ok(r.lines.includes('CHIP via1 = W65C22 AT $7000'), r.lines.join('; '));
});

test('MUSIC-01: 11,000 steps at 1 MHz produce VIA $55, 13 glyph pixels and varying PCM', () => {
    const { m } = musicMachine(musicCircuit());
    const bus = m.audio;
    assert.equal(m.canRenderAudio(), true);
    const tmp = new Float32Array(256);
    const chunks = [];
    for (let i = 0; i < 11_000; i++) {
        m.step();
        if ((i & 255) === 255) {
            const n = bus.read(tmp, tmp.length);
            if (n) chunks.push(Float32Array.from(tmp.subarray(0, n)));
        }
    }
    const pcm = new Float32Array(chunks.reduce((a, c) => a + c.length, 0));
    let o = 0;
    for (const c of chunks) { pcm.set(c, o); o += c.length; }
    assert.equal(m.chips.via1._pbOut(), 0x55, 'VIA port B drives $55');
    const frame = m.chips.vdp1.renderFrame();
    assert.equal(frame.mode, 'text');
    let lit = 0;
    for (let i = 0; i < frame.indices.length; i++) if (frame.indices[i] === 15) lit++;
    assert.equal(lit, 13, 'the 13-bit glyph is one 13-pixel note');
    assert.ok(pcm.length > 100, `expected PCM samples, got ${pcm.length}`);
    assert.ok(pcm.some((v) => v !== pcm[0]), 'PCM must vary, not be a constant level');
    const tones = m.audioTone();
    assert.equal(tones.length, 3);
    assert.equal(tones[0].on, true);
    const declared = 1_000_000 / (16 * 71 * 2);
    assert.equal(tones[0].hz, Math.round(declared), 'declared tone follows clock/(16*period*2)');
    const measured = freqFromCrossings(pcm, bus.sampleRate);
    assert.ok(Math.abs(measured - declared) < 25, `measured ${measured} Hz vs declared ${declared} Hz`);
});

test('MUSIC-01: moving MODE from A0 to A1 diagnoses the wrong pin', () => {
    const r = extract6502Machine(musicCircuit({ modePin: 'a1' }));
    assert.equal(r.ok, false);
    assert.match(r.reasons.join('; '), /vdp1.*mode.*a0/i);
});

test('MUSIC-01: BDIR active during a read refuses with the address named', () => {
    const r = extract6502Machine(musicCircuit({ gateBdirWithRwb: false }));
    assert.equal(r.ok, false);
    assert.match(r.reasons.join('; '), /psg1: BDIR is active during a CPU read cycle/);
});

function keyScanRom() {
    const rom = new Uint8Array(0x8000);
    const code = [];
    const labels = {};
    const fixups = [];
    const pc = () => 0x8000 + code.length;
    const emit = (...b) => { for (const x of b) code.push(x & 0xff); };
    const lda = (v) => emit(0xa9, v);
    const sta = (a) => emit(0x8d, a & 0xff, a >> 8);
    const ldaAbs = (a) => emit(0xad, a & 0xff, a >> 8);
    const and = (v) => emit(0x29, v);
    const incZp = (z) => emit(0xe6, z);
    const tax = () => emit(0xaa);
    const ldaAbsX = (a) => emit(0xbd, a & 0xff, a >> 8);
    const ldaZp = (z) => emit(0xa5, z);
    const staZp = (z) => emit(0x85, z);
    const jmp = (label) => { emit(0x4c, 0, 0); fixups.push({ at: code.length - 2, label }); };
    const branch = (op, label) => { emit(op, 0); fixups.push({ at: code.length - 1, label, rel: true }); };
    const label = (name) => { labels[name] = pc(); };

    lda(0); sta(0x7003);                    // VIA DDRA = input
    for (const [reg, val] of [[0, 71], [1, 0], [7, 62], [8, 15]]) {
        lda(reg); sta(0x4000);
        lda(val); sta(0x4001);
    }
    label('wait_down');
    ldaAbs(0x7001);
    and(1);
    branch(0xd0, 'wait_down');              // BNE: released (bit0 high)
    incZp(0x00);                            // next sequencer row
    ldaZp(0x00);
    and(1);
    staZp(0x00);
    tax();
    ldaAbsX(0x8100);                        // row period table
    staZp(0x02);
    lda(0); sta(0x4000);                    // AY R0
    ldaZp(0x02); sta(0x4001);
    label('wait_up');
    ldaAbs(0x7001);
    and(1);
    branch(0xf0, 'wait_up');                // BEQ: still held
    jmp('wait_down');

    for (let i = 0; i < code.length; i++) rom[i] = code[i];
    for (const f of fixups) {
        const target = labels[f.label];
        if (f.rel) rom[f.at] = (target - (0x8000 + f.at + 1)) & 0xff;
        else { rom[f.at] = target & 0xff; rom[f.at + 1] = target >> 8; }
    }
    // The two-row period table lives in ROM at $8100.
    rom[0x0100] = 71;
    rom[0x0101] = 60;
    rom[0x7ffc] = 0x00; rom[0x7ffd] = 0x80;
    rom[0x7ffe] = 0x00; rom[0x7fff] = 0x80;
    return rom;
}

test('MUSIC-01 second fixture: VIA key scan advances the sequencer row and tone period', () => {
    const r = extract6502Machine(musicCircuit());
    assert.ok(r.ok, r.reasons.join('; '));
    const m = new M6502Machine({ clockHz: 1_000_000, regions: r.regions, chips: r.chips }, {});
    m.mem.set(keyScanRom(), 0x8000);
    m.cpu.reset();
    for (let i = 0; i < 2000; i++) m.step();
    assert.equal(m.audioTone()[0].hz, 440, 'row 0 plays the 71-period tone');
    assert.equal(m.mem[0], 0, 'no key yet leaves the row at 0');
    m.chips.via1.setInput('a', 0, false);   // key down
    for (let i = 0; i < 300; i++) m.step();
    assert.equal(m.mem[0], 1, 'the VIA key scan advances to row 1');
    assert.equal(m.audioTone()[0].hz, 521, 'row 1 retunes AY R0 to period 60');
    m.chips.via1.setInput('a', 0, true);    // release
    for (let i = 0; i < 100; i++) m.step();
    m.chips.via1.setInput('a', 0, false);   // press again -> wrap to row 0
    for (let i = 0; i < 300; i++) m.step();
    assert.equal(m.mem[0], 0);
    assert.equal(m.audioTone()[0].hz, 440);
});

function pianoRom() {
    const out = [];
    const labels = {};
    const fixups = [];
    const pc = () => 0x8000 + out.length;
    const b = (...bytes) => out.push(...bytes.map((x) => x & 0xff));
    const label = (name) => { labels[name] = pc(); };
    const rel = (op, name) => { b(op, 0); fixups.push({ at: out.length - 1, name, from: pc(), rel: true }); };
    const abs = (op, name) => { b(op, 0, 0); fixups.push({ at: out.length - 2, name, abs: true }); };
    const absX = (op, name) => abs(op, name); // same 16-bit operand
    const lda = (v) => b(0xa9, v);
    const ldx = (v) => b(0xa2, v);
    const sta = (a) => b(0x8d, a, a >> 8);
    const stxAbs = (a) => b(0x8e, a, a >> 8);
    const ldaAbs = (a) => b(0xad, a, a >> 8);
    const staZp = (z) => b(0x85, z);
    const ldaZp = (z) => b(0xa5, z);
    const cmpImm = (v) => b(0xc9, v);
    const andImm = (v) => b(0x29, v);
    const oraImm = (v) => b(0x09, v);
    const cpxImm = (v) => b(0xe0, v);
    const txa = () => b(0x8a);

    // VIA DDRA = input, DDRB = output, ORB = off; AY R1/R7, R8=0.
    lda(0); sta(0x7003);
    lda(0xff); sta(0x7002);
    lda(0); sta(0x7000); staZp(0x00);
    lda(0xff); staZp(0x00);
    lda(1); sta(0x4000); lda(0); sta(0x4001);
    lda(7); sta(0x4000); lda(62); sta(0x4001);
    lda(8); sta(0x4000); lda(0); sta(0x4001);

    label('loop');
    // Scan VIA PA0..PA3, active low, highest key number wins.
    ldaAbs(0x7001); andImm(0x08); rel(0xf0, 'key3'); // BEQ (released = high)
    ldaAbs(0x7001); andImm(0x04); rel(0xf0, 'key2');
    ldaAbs(0x7001); andImm(0x02); rel(0xf0, 'key1');
    ldaAbs(0x7001); andImm(0x01); rel(0xf0, 'key0');
    abs(0x4c, 'release');
    label('key3'); ldx(3); abs(0x4c, 'found');
    label('key2'); ldx(2); abs(0x4c, 'found');
    label('key1'); ldx(1); abs(0x4c, 'found');
    label('key0'); ldx(0);
    label('found');
    txa();
    b(0xc5, 0x00);                                  // CMP $00 (still held?)
    rel(0xf0, 'loop');
    staZp(0x00);
    txa(); oraImm(0x10); sta(0x7000);                // VIA B = $10 + key
    absX(0xbd, 'periods'); staZp(0x02);
    lda(0); sta(0x4000); ldaZp(0x02); sta(0x4001);  // AY R0 period
    lda(8); sta(0x4000); lda(15); sta(0x4001);      // AY R8 volume on
    abs(0x4c, 'loop');

    label('release');
    ldaZp(0x00); cmpImm(0xff); rel(0xf0, 'loop');   // already off
    lda(0xff); staZp(0x00);
    lda(0); sta(0x7000);
    lda(8); sta(0x4000); lda(0); sta(0x4001);       // AY R8 volume off
    abs(0x4c, 'loop');

    label('periods');
    b(71, 60, 55, 48);

    const rom = new Uint8Array(0x8000);
    for (const f of fixups) {
        const target = labels[f.name];
        if (target === undefined) throw new Error(`undefined ${f.name}`);
        if (f.abs) { out[f.at] = target & 0xff; out[f.at + 1] = target >> 8; }
        else {
            const d = target - f.from;
            if (d < -128 || d > 127) throw new Error(`branch ${f.name} out of range ${d}`);
            out[f.at] = d & 0xff;
        }
    }
    rom.set(out, 0);
    rom[0x7ffc] = 0x00; rom[0x7ffd] = 0x80;
    rom[0x7ffe] = 0x00; rom[0x7fff] = 0x80;
    return { rom, loop: labels.loop };
}

test('MUSIC-02: VIA-scanned piano emits note-on/off events and retunes the AY', () => {
    const r = extract6502Machine(musicCircuit());
    assert.ok(r.ok, r.reasons.join('; '));
    const m = new M6502Machine({ clockHz: 1_000_000, regions: r.regions, chips: r.chips }, {});
    const piano = pianoRom();
    m.mem.set(piano.rom, 0x8000);
    m.cpu.reset();
    const via = m.chips.via1;
    const events = [];
    let lastB = 0;
    const run = (steps) => {
        for (let i = 0; i < steps; i++) {
            m.step();
            const v = via._pbOut();
            if (v !== lastB) { events.push(v); lastB = v; }
        }
    };
    const key = (bit, pressed) => via.setInput('a', bit, !pressed);
    const atScan = () => {
        for (let i = 0; i < 200 && m.cpu.pc !== piano.loop; i++) m.step();
        assert.equal(m.cpu.pc, piano.loop, 'aligned at the VIA scan loop');
        events.length = 0;
        lastB = via._pbOut();
    };

    run(600);                                       // reach the scan loop
    atScan();
    key(0, true); run(400);
    assert.deepEqual(events, [0x10], 'key 0 note-on once');
    assert.equal(m.audioTone()[0].hz, 440);
    run(600);
    assert.deepEqual(events, [0x10], 'holding produces no retrigger');
    key(2, true); run(400);                         // simultaneous: key 2 wins
    assert.deepEqual(events, [0x10, 0x12], 'higher key takes over');
    assert.equal(m.audioTone()[0].hz, 568);
    key(2, false); run(400);                        // falls back to held key 0
    assert.deepEqual(events, [0x10, 0x12, 0x10]);
    assert.equal(m.audioTone()[0].hz, 440);
    key(0, false); run(400);                        // release -> off
    assert.deepEqual(events, [0x10, 0x12, 0x10, 0x00]);
    assert.equal(m.audioTone()[0].on, false);

    atScan();
    key(1, true); key(3, true); run(500);           // simultaneous key 1 + key 3
    assert.deepEqual(events, [0x13]);
    assert.equal(m.audioTone()[0].hz, 651);         // period 48
    key(3, false); run(400);
    assert.deepEqual(events, [0x13, 0x11]);
    assert.equal(m.audioTone()[0].hz, 521);         // period 60
    key(1, false); run(400);
    assert.deepEqual(events, [0x13, 0x11, 0x00]);
    // Missing row: with key 2's input stuck released, pressing key 2 does
    // nothing; key 0 still sounds independently.
    atScan();
    via.setInput('a', 2, true);                     // broken row never pulls PA2 low
    run(400);
    assert.deepEqual(events, [], 'a broken key-2 row cannot trigger a note');
    key(0, true); run(400);
    assert.deepEqual(events, [0x10], 'other rows still scan');
    key(0, false); run(400);
});

