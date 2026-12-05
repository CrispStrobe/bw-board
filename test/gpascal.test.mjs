// G-Pascal (MIT, vendored) on the composable 6502 — the bit-bang serial
// acceptance. The machine has NO ACIA: serial is 4800-baud 8N1 banged on
// the VIA (PA1 out; PA0 in with the start bit's falling edge on CB2),
// which exercises the T1 free-run interrupt path per transmitted bit and
// the CB2 edge-IRQ + cycle-counted receive loop per received bit — the
// deepest timing workout any ROM has given this VIA model.
//
// What the assertions pin down:
//  - the banner arrives DECODED through hooks.onSerial (the machine's
//    own bit-bang TX sampler, not a test-side decoder),
//  - a typed character round-trips: serialIn('H') is received by the
//    firmware's CB2 interrupt path and answered with the help text.
//
// Timing fact worth keeping: the banner appears ~0.3 s into machine time
// with inputs.b = 0 (LCD reads not-busy). With floating-high inB it is
// 2.5 s — every LCD write burns the driver's 255-retry busy timeout.
// The GPASCAL preset encodes the fast shape; this test would catch a
// regression to the slow one via its time budget.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { M6502Machine, GPASCAL } from '../src/m6502-machine.js';

const ROM = readFileSync(join(dirname(fileURLToPath(import.meta.url)),
    '..', 'vendor', 'gpascal', 'gpascal.bin'));

function bootedMachine(received) {
    const m = new M6502Machine(GPASCAL, {
        onSerial(byte) { received.push(byte); },
    });
    m.loadRom(ROM, 0x8000);
    m.cpu.pc = m.mem[0xfffc] | (m.mem[0xfffd] << 8);
    return m;
}

const text = (bytes) => bytes.map((b) => String.fromCharCode(b)).join('');

test('G-Pascal boots and sends its banner over bit-banged serial', () => {
    const rx = [];
    const m = bootedMachine(rx);
    m.advanceToMs(800);
    const banner = text(rx);
    assert.match(banner, /G-Pascal compiler, version/,
        `banner not decoded; got: ${JSON.stringify(banner.slice(0, 80))}`);
    assert.match(banner, /Nick Gammon/);
    assert.match(banner, /Type H for help/);
});

test('the ONBOARD assembler: type, assemble, run, Hello world', () => {
    // The full on-machine toolchain loop: Insert source into the ROM's
    // editor, Assemble with its resident 65C02 assembler, RUn — and the
    // program prints back over the same bit-banged wire. Pacing matters
    // and is part of what this asserts: type into a machine that is
    // still printing and the CB2 receive ISR (a ~2 ms busy-loop per
    // char) tramples the T1-paced TX — on our model exactly as on the
    // real board. A human-speed sender sees clean text.
    const rx = [];
    const m = bootedMachine(rx);
    m.advanceToMs(800);
    rx.length = 0;
    let t = 800;
    const wait = (ms) => { t += ms; m.advanceToMs(t); };
    const key = (code) => { m.serialIn(code); wait(7); };
    const line = (s, settle = 80) => { for (const ch of s) key(ch.charCodeAt(0)); key(0x0a); wait(settle); };
    line('I', 300);                     // let "Enter source..." finish
    line('      jmp begin');
    line('hello asciiz "Hello, world!"');
    line('begin lda #<hello');
    line('      ldx #>hello');
    line('      jsr print');
    line('      rts');
    key(0x1b); wait(400);               // Esc ends insert
    line('A', 4000);
    line('RU', 4000);
    const out = text(rx);
    assert.match(out, /Assemble finished: No errors/,
        `assembler unhappy: ${JSON.stringify(out.slice(-200))}`);
    assert.match(out, /Hello, world!/);
    assert.match(out, /Run finished/);
});

test('a typed H round-trips through CB2 + the cycle-counted receive loop', () => {
    const rx = [];
    const m = bootedMachine(rx);
    m.advanceToMs(800);           // banner done, shell at its prompt
    rx.length = 0;
    m.serialIn('H'.charCodeAt(0));
    // GETLN discards CR and ends the line on NL ($0A) — Gammon's
    // documented terminal convention ("configure your terminal to send
    // linefeeds"). A CR-only sender waits at the prompt forever, which
    // is exactly what this test did until the listing said why.
    m.serialIn(0x0a);
    m.advanceToMs(2500);
    const reply = text(rx);
    // The help output names the shell's commands; any of the stable ones
    // proves the receive path decoded our byte and the shell answered.
    assert.ok(/[Hh]elp|List|Compile|Editor|Assemble/.test(reply),
        `no help text; got: ${JSON.stringify(reply.slice(0, 120))}`);
});

test('resident Pascal compiles, runs, replaces source, recovers from an error and resets a running loop', () => {
    const session = JSON.parse(readFileSync(new URL(
        '../docs/receipts/gpascal-resident-compiler/serial.json', import.meta.url), 'utf8'));
    assert.equal(ROM.length, 32768);
    assert.equal(createHash('sha256').update(ROM).digest('hex'),
        '757d4396a25c066d4d1356b3300666bf0fa12ec1cb86a54a66d826c9dde6b89a');
    const rx = [];
    const m = bootedMachine(rx);
    for (const step of session) {
        const from = rx.length;
        if (step.event === 'reset') m.reset();
        if (step.idleMs) m.advanceToMs(m.tMs + step.idleMs);
        for (const ch of step.tx || '') {
            m.serialIn(ch.charCodeAt(0));
            m.advanceToMs(m.tMs + 7);
        }
        // Only bytes received since this action can complete it. Bound the number
        // of advances too: a CPU halted at STP cannot advance its simulated clock.
        for (let poll = 0; poll < 100 && rx.length - from < step.rx.length; poll++) {
            m.advanceToMs(m.tMs + 10);
        }
        assert.equal(text(rx.slice(from)), step.rx,
            `serial mismatch at ${m.tMs.toFixed(1)} ms after ${JSON.stringify(step.tx ?? step.event ?? step.idleMs)}`);
    }
});
