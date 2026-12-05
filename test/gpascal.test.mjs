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
import { buildSerialRom } from '../scripts/build-gpascal-serial-rom.mjs';
import { registerRtcDisplay } from '../src/devices/rtc-display.js';
import { getDevice } from '../src/devices.js';
import { M6502Machine, GPASCAL } from '../src/m6502-machine.js';

const ROM = readFileSync(join(dirname(fileURLToPath(import.meta.url)),
    '..', 'vendor', 'gpascal', 'gpascal.bin'));

function bootedMachine(received, rom = ROM, onPinChange) {
    const m = new M6502Machine(GPASCAL, {
        onPinChange,
        onSerial(byte) { received.push(byte); },
    });
    m.loadRom(rom, 0x8000);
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

function serialResponse(m, rx, step, complete) {
    const from = rx.length;
    if (step.event === 'reset') m.reset();
    if (step.idleMs) m.advanceToMs(m.tMs + step.idleMs);
    for (const ch of step.tx || '') {
        m.serialIn(ch.charCodeAt(0));
        m.advanceToMs(m.tMs + 7);
    }
    // A halted CPU cannot advance simulated time. Bound the polling count too.
    let response = text(rx.slice(from));
    for (let poll = 0; poll < 100 && !complete(response); poll++) {
        m.advanceToMs(m.tMs + 10);
        response = text(rx.slice(from));
    }
    assert.ok(complete(response), `Serial timeout after ${JSON.stringify(step)}: ${JSON.stringify(response)}`);
    return response;
}

function replayResidentPascal(rom) {
    const session = JSON.parse(readFileSync(new URL(
        '../docs/receipts/gpascal-resident-compiler/serial.json', import.meta.url), 'utf8'));
    const rx = [];
    const m = bootedMachine(rx, rom);
    for (const step of session) {
        const response = serialResponse(m, rx, step, out => out.length >= step.rx.length);
        assert.equal(response, step.rx, `serial mismatch at ${m.tMs.toFixed(1)} ms`);
    }
}

test('resident Pascal compiles, runs, replaces source, recovers from an error and resets a running loop', () => {
    assert.equal(ROM.length, 32768);
    assert.equal(createHash('sha256').update(ROM).digest('hex'),
        '757d4396a25c066d4d1356b3300666bf0fa12ec1cb86a54a66d826c9dde6b89a');
    replayResidentPascal(ROM);
});

test('the hash-pinned serial lesson ROM replays the complete Pascal transcript', () => {
    const image = buildSerialRom(ROM);
    assert.equal(image.length, 32768);
    assert.equal(createHash('sha256').update(image).digest('hex'),
        '68d19d14b4581b4d5118543bf2739d1466254a5305d11e273328c375c2d34593');
    assert.equal(image.indexOf(ROM.subarray(0x540d, 0x5c0d)), -1);
    assert.equal(image.includes(Buffer.from('cp437_font')), false);
    assert.deepEqual(image.subarray(0x540d, 0x5c0d), Buffer.alloc(2048));
    const modified = Buffer.from(ROM);
    modified[0] ^= 1;
    assert.throws(() => buildSerialRom(modified), /Expected the pinned/);
    replayResidentPascal(image);
});

test('the serial lesson ROM omits the font symbol and drives a MAX7219 row from guest data', () => {
    registerRtcDisplay();
    const matrix = getDevice('max7219');
    const display = matrix.init();
    const pins = { vcc: 5, gnd: 0, cs: 0, din: 0, clk: 0 };
    const wiring = { 'via1.PB0': 'cs', 'via1.PB1': 'din', 'via1.PB3': 'clk' };
    const rx = [];
    const m = bootedMachine(rx, buildSerialRom(ROM), (pin, level) => {
        if (!wiring[pin]) return;
        pins[wiring[pin]] = level * 5;
        matrix.update({}, display, name => pins[name]);
    });
    const send = (tx, ending) => serialResponse(m, rx, { tx }, out => out.endsWith(ending));
    const prompt = '\n: ';
    const assemble = source => {
        send('LOAD\n', 'Esc\n');
        send(source + '\n\x1b', prompt);
        return send('A\n', prompt);
    };
    send('', prompt);
    assert.match(assemble('      lda cp437_font'), /lda cp437_font\n\*\*\* Error:[^\n]*\n +Undeclared identifier\n/);
    send('DEL ALL\n', prompt);
    const result = assemble([
        '      lda #0', '      jsr spi_init',
        '      lda #12', '      ldx #1', '      jsr spi_send_two_bytes',
        '      lda #3', '      ldx #$a5', '      jsr spi_send_two_bytes', '      rts'
    ].join('\n'));
    assert.match(result, /Assemble finished: No errors/);
    send('RU\n', 'Run finished - press a key ...');
    assert.equal(display.shutdown, false);
    assert.deepEqual(display.digits, [0, 0, 0xa5, 0, 0, 0, 0, 0]);
});
