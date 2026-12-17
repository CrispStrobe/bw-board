// ENG-12 / Z80-01 — the Z80 text terminal with MC6845, shared RAM and PS/2 capture.
//
// The Searle-shape bench gains an MC6845 at ports $00/$01 (address/data),
// with its framebuffer as a live view of system RAM at $F000 (the stated
// approximation: the CRTC generates scan addresses; MA/RA pins are not
// wired), an original public-domain FUNSCII font, and a 74HC244 IN buffer at
// ports $40-$7F carrying the PS/2 keyboard's parallel byte. Serial stays at
// $80/$81. An original reset program programs 40 columns and shows A; a
// scanned key lands in RAM and replaces the screen glyph.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractZ80Machine } from '../src/z80-extract.js';
import { Z80Machine } from '../src/z80-machine.js';
import { FUNSCII } from '../src/funscii-font.js';
import { PS2Keyboard, PS2Capture } from '../src/ps2.js';

// The CRTC renderer reads glyph bytes MSB-left; FUNSCII is LSB-left.
const FONT = Uint8Array.from(FUNSCII, (byte) => {
    let reversed = 0;
    for (let bit = 0; bit < 8; bit++) reversed |= ((byte >> bit) & 1) << (7 - bit);
    return reversed;
});

function textTerminalCircuit() {
    const parts = [
        { id: 'cpu1', kind: 'z80' },
        { id: 'rom1', kind: '28c256' },
        { id: 'ram1', kind: '62256' },
        { id: 'acia1', kind: 'mc6850' },
        { id: 'crtc1', kind: 'mc6845', params: { vramAt: 0xf000 } },
        { id: 'buf1', kind: '74hc244' },
        { id: 'kbd1', kind: 'ps2' },
        { id: 'glue1', kind: '74hc00' },
        { id: 'glue2', kind: '74hc00' },
        { id: 'glue3', kind: '74hc00' },
        { id: 'glue4', kind: '74hc00' },
        { id: 'gnd1', kind: 'gnd' },
    ];
    const wires = [];
    const w = (f, ft, t, tt) => wires.push({ from: f, fromTerminal: ft, to: t, toTerminal: tt });
    for (let i = 0; i <= 14; i++) {
        w('cpu1', `a${i}`, 'rom1', `a${i}`);
        w('cpu1', `a${i}`, 'ram1', `a${i}`);
    }
    for (let i = 0; i < 8; i++) {
        w('cpu1', `d${i}`, 'rom1', `d${i}`);
        w('cpu1', `d${i}`, 'ram1', `d${i}`);
        w('cpu1', `d${i}`, 'acia1', `d${i}`);
        w('cpu1', `d${i}`, 'crtc1', `d${i}`);
    }
    // Memory: ROM $0000-$7FFF, RAM $8000-$FFFF.
    w('cpu1', 'mreqb', 'glue1', '1a'); w('cpu1', 'mreqb', 'glue1', '1b');
    w('cpu1', 'a15', 'glue1', '2a'); w('cpu1', 'a15', 'glue1', '2b');
    w('glue1', '1y', 'glue1', '3a'); w('glue1', '2y', 'glue1', '3b');
    w('glue1', '3y', 'rom1', 'ceb');
    w('glue1', '1y', 'glue1', '4a'); w('cpu1', 'a15', 'glue1', '4b');
    w('glue1', '4y', 'ram1', 'csb');
    // ACIA at $80-$FF: cs0 = ~IORQ, cs1 = A7, /CS2 = ground, RS = A0.
    w('cpu1', 'iorqb', 'glue2', '1a'); w('cpu1', 'iorqb', 'glue2', '1b');
    w('glue2', '1y', 'acia1', 'cs0');
    w('cpu1', 'a7', 'acia1', 'cs1');
    w('gnd1', 'gnd', 'acia1', 'cs2b');
    w('cpu1', 'a0', 'acia1', 'rs');
    // glue3: ~IORQ, ~A7, then both = ~IORQ & ~A7.
    w('cpu1', 'iorqb', 'glue3', '1a'); w('cpu1', 'iorqb', 'glue3', '1b'); // ~IORQ
    w('cpu1', 'a7', 'glue3', '2a'); w('cpu1', 'a7', 'glue3', '2b');       // ~A7
    w('glue3', '1y', 'glue3', '3a'); w('glue3', '2y', 'glue3', '3b');      // NAND(~IORQ,~A7)
    w('glue3', '3y', 'glue3', '4a'); w('glue3', '3y', 'glue3', '4b');      // ~IORQ & ~A7
    // glue4: ~A6; CRTC csb low for ports $00-$3F (A7=0,A6=0); buffer /OE low
    // for ports $40-$7F (A7=0,A6=1).
    w('cpu1', 'a6', 'glue4', '1a'); w('cpu1', 'a6', 'glue4', '1b');
    w('glue3', '4y', 'glue4', '2a'); w('glue4', '1y', 'glue4', '2b');
    w('glue4', '2y', 'crtc1', 'csb');
    w('cpu1', 'a0', 'crtc1', 'rsb');
    w('glue3', '4y', 'glue4', '3a'); w('cpu1', 'a6', 'glue4', '3b');
    w('glue4', '3y', 'buf1', '1oeb');
    w('glue4', '3y', 'buf1', '2oeb');
    w('buf1', '1y0', 'cpu1', 'd0'); w('buf1', '1y1', 'cpu1', 'd1');
    w('buf1', '1y2', 'cpu1', 'd2'); w('buf1', '1y3', 'cpu1', 'd3');
    w('buf1', '2y0', 'cpu1', 'd4'); w('buf1', '2y1', 'cpu1', 'd5');
    w('buf1', '2y2', 'cpu1', 'd6'); w('buf1', '2y3', 'cpu1', 'd7');
    // PS/2 capture byte on the buffer A-inputs.
    for (let i = 0; i < 4; i++) w('kbd1', `d${i}`, 'buf1', `1a${i}`);
    for (let i = 0; i < 4; i++) w('kbd1', `d${i + 4}`, 'buf1', `2a${i}`);
    return { parts, wires };
}

function terminalRom() {
    const rom = new Uint8Array(0x8000);
    let p = 0;
    const emit = (...b) => { for (const x of b) rom[p++] = x & 0xff; };
    const ldA = (v) => emit(0x3e, v);
    const out = (port) => emit(0xd3, port);
    const sta = (addr) => emit(0x32, addr & 0xff, addr >> 8);
    const crtc = (reg, val) => { ldA(reg); out(0x00); ldA(val); out(0x01); };
    // 40 columns, 25 rows, 8 scan lines; cursor off; horizontal total 49.
    crtc(0, 49); crtc(1, 40); crtc(6, 25); crtc(9, 7); crtc(10, 0x20);
    // Write 'A' to shared screen RAM at $F000.
    ldA(0x41); sta(0xf000);
    // Serial still works: emit 'K' through the ACIA data register at $81.
    ldA(0x4b); out(0x81);
    // Poll the PS/2 IN buffer at $40; when a key arrives save it in RAM
    // at $F001 and write it to the screen cell at $F000.
    const loop = 0x0000 + p;
    emit(0xdb, 0x40);                       // IN A,($40)
    emit(0xb7);                             // OR A
    emit(0x28, 0);                          // JR Z, loop (patched below)
    const jrAt = p - 1;
    sta(0xf001);
    sta(0xf000);
    emit(0x76);                             // HALT
    rom[jrAt] = (loop - (jrAt + 1)) & 0xff;
    return rom;
}

function terminalMachine(circuit) {
    const r = extractZ80Machine(circuit);
    assert.ok(r.ok, r.reasons.join('; '));
    const crtc = r.ports.find((p) => p.kind === 'crtc');
    crtc.charset = FONT;
    const serial = [];
    const m = new Z80Machine({ clockHz: 1_000_000, regions: r.regions, ports: r.ports }, {
        onSerial: (b) => serial.push(b),
    });
    m.load(terminalRom(), 0);
    m.cpu.pc = 0;
    m.cpu.sp = 0xff00;
    m.chips.buf1.read = () => 0;            // no capture delivered yet
    m.serial = serial;
    return { m, r };
}

test('ENG-12/ENG-01 decode extracts CRTC at $00, PS/2 buffer at $40 and ACIA at $80', () => {
    const r = extractZ80Machine(textTerminalCircuit());
    assert.ok(r.ok, r.reasons.join('; '));
    assert.deepEqual(r.regions, [
        { kind: 'rom', start: 0x0000, end: 0x7fff },
        { kind: 'ram', start: 0x8000, end: 0xffff },
    ]);
    assert.deepEqual(r.ports.find((p) => p.name === 'crtc1'),
        { kind: 'crtc', name: 'crtc1', at: 0x00, vramAt: 0xf000 });
    assert.equal(r.ports.find((p) => p.name === 'buf1').kind, 'buffer');
    assert.deepEqual(r.ports.find((p) => p.name === 'acia1'),
        { kind: 'acia6850', name: 'acia1', at: 0x80 });
    assert.deepEqual(r.peripherals.find((p) => p.kind === 'ps2'),
        { kind: 'ps2', name: 'kbd1', buffer: 'buf1' });
    assert.ok(r.notes.some((n) => /framebuffer is system RAM at \$F000/.test(n)),
        'shared-RAM rendering approximation is stated in the extraction notes');
});

test('the Z80 programs 40 columns, paints A at $F000 and keeps serial alive', () => {
    const { m } = terminalMachine(textTerminalCircuit());
    m.advanceToMs(5);
    const f = m.chips.crtc1.videoFrame();
    assert.equal(f.width, 320);
    assert.equal(f.height, 200);
    assert.equal(m.mem[0xf000], 0x41);
    assert.deepEqual(m.serial, [0x4b]);
    // The first cell is the glyph for 'A' from the redistributable FUNSCII font:
    // count foreground pixels in the first 8x8 cell and compare with its bytes.
    let lit = 0;
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
        if (f.rgba[((y * 320) + x) * 4] > 0) lit++;
    }
    let expected = 0;
    for (let row = 0; row < 8; row++) {
        let bits = FONT[0x41 * 8 + row];
        for (let x = 0; x < 8; x++) if ((bits >> (7 - x)) & 1) expected++;
    }
    assert.equal(lit, expected, 'the rendered A matches its font bitmap');
});

test('a scanned PS/2 key reaches RAM and replaces the screen glyph', () => {
    const { m } = terminalMachine(textTerminalCircuit());
    const kbd = new PS2Keyboard();
    const cap = new PS2Capture(kbd, {
        gapCycles: 100,
        onByte: (byte) => { cap._lastByte = byte; },
    });
    cap._lastByte = 0;
    // The buffer IN port samples the capture latch, like the adapter bridge.
    m.chips.buf1.read = () => cap._lastByte;
    m.attachDevice('ps2_kbd1', cap);
    kbd.keyDown('b');
    cap.advance(100);
    m.advanceToMs(5);
    assert.equal(cap._lastByte, 0x32, 'PS/2 capture reconstructed the b scan code');
    assert.equal(m.mem[0xf001], 0x32, 'the scanned key landed in the RAM key buffer');
    assert.equal(m.mem[0xf000], 0x32, 'and reached the shared screen RAM');
    const f = m.chips.crtc1.videoFrame();
    let lit = 0;
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
        if (f.rgba[((y * 320) + x) * 4] > 0) lit++;
    }
    let expected = 0;
    for (let row = 0; row < 8; row++) {
        let bits = FONT[0x32 * 8 + row];
        for (let x = 0; x < 8; x++) if ((bits >> (7 - x)) & 1) expected++;
    }
    assert.equal(lit, expected, 'the screen now shows the key glyph');
});

test('removing the CRTC chip select refuses by pin name', () => {
    const c = textTerminalCircuit();
    c.wires = c.wires.filter((w) => !(w.to === 'crtc1' && w.toTerminal === 'csb'));
    const r = extractZ80Machine(c);
    assert.equal(r.ok, false);
    assert.match(r.reasons.join('; '), /crtc1\.csb is undriven/);
});
