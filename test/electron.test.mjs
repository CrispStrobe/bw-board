// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {createElectron, electronAddress, electronSpan} from '../src/electron.js';
import {createNMOS6502Call, createW65C02Call} from '../src/nmos6502-guest.js';

function fixture(bytes, options = {}, machine = createElectron()) {
  const {memory} = machine, pc = 0x2000;
  memory.set(bytes, pc);
  const cpu = createNMOS6502Call({memory, machine, pc, executable: [[pc, pc + bytes.length]], ...options});
  return {memory, machine, cpu};
}

test('the first STA changes the corresponding pixels at the write stop', () => {
  const {cpu, machine} = fixture([0xa9, 255, 0x8d, 0, 0x30, 0x60]);
  cpu.step();
  const before = machine.snapshot();
  const step = cpu.step();
  assert.deepEqual(step.writes, [{address: 0x3000, previous: 0, value: 255}]);
  assert.equal(step.after.done, false);
  const frame = machine.snapshot();
  assert.equal(frame.cycles, 6);
  assert.equal(frame.mode, 0);
  assert.deepEqual(frame.pixels.slice(0, 8), new Uint8Array(8).fill(7));
  assert.ok(!frame.pixels.subarray(8).some(Boolean));
  assert.ok(!before.pixels.some(Boolean));
  assert.equal(cpu.run().cycles, 12);
  assert.equal(machine.cycles, 12);
});

test('all seven layouts match independent top, second-row and bottom-right addresses', () => {
  // Appendix C of The Advanced User Guide for the Acorn Electron.
  // Mode 3 ends at $4000 + 25 * 80 * 8 - 1. The printed $7E3F on p.239
  // omits the final 64 bytes of that mode's 640-byte last row.
  const expected = [
    [640, 256, 2, 0x3000, 0x3280, 0x7fff], [320, 256, 4, 0x3000, 0x3280, 0x7fff],
    [160, 256, 16, 0x3000, 0x3280, 0x7fff], [640, 250, 2, 0x4000, 0x4280, 0x7e7f],
    [320, 256, 2, 0x5800, 0x5940, 0x7fff], [160, 256, 4, 0x5800, 0x5940, 0x7fff],
    [320, 250, 2, 0x6000, 0x6140, 0x7f3f]
  ];
  const machine = createElectron();
  expected.forEach(([width, height, colours, base, second, last], mode) => {
    machine.setMode(mode);
    const text = mode === 3 || mode === 6;
    const span = [8, 4, 2, 8, 8, 4, 8][mode];
    assert.deepEqual([machine.width, machine.height, machine.colours, machine.base], [width, height, colours, base]);
    assert.equal(electronAddress(machine, 0, 1), base + 1);
    assert.equal(electronAddress(machine, span, 0), base + 8);
    assert.equal(electronAddress(machine, 0, text ? 10 : 8), second);
    assert.equal(electronAddress(machine, width - 1, text ? 247 : 255), last);
    assert.equal(electronAddress(machine, width, 0), null);
    assert.equal(electronAddress(machine, 0, height), null);
    assert.equal(electronSpan(machine, last + 1), null);
    assert.equal(electronSpan(machine, base - 1), null);
    machine.memory.fill(255, base, 0x8000);
    const frame = machine.snapshot();
    for (let y = 0; y < height; y++) {
      const blank = text && y % 10 >= 8;
      const row = frame.pixels.subarray(y * width, (y + 1) * width);
      assert.ok(row.every(n => n === (blank ? 0 : 7)));
      if (blank) assert.equal(electronAddress(frame, 0, y), null);
    }
    for (let address = base; address <= last; address++) {
      const {x, y, width} = electronSpan(frame, address);
      assert.equal(width, span);
      assert.equal(electronAddress(frame, x + width - 1, y), address);
    }
  });
});

test('interleaved plane bits are independent and preserve neighbouring pixels', () => {
  // Known bytes for colour signatures in each packing format.
  for (const [mode, byte, logical, rgb] of [
    [0, 0x81, [1, 0, 0, 0, 0, 0, 0, 1], [7, 0, 0, 0, 0, 0, 0, 7]],
    [1, 0x35, [0, 1, 2, 3], [0, 1, 3, 7]],
    [2, 0x66, [5, 10], [5, 2]],
    [5, 0x35, [0, 1, 2, 3], [0, 1, 3, 7]]
  ]) {
    const m = createElectron({mode});
    m.memory[m.base] = byte;
    assert.deepEqual([...m.snapshot().pixels.slice(0, rgb.length)], rgb);
    assert.deepEqual(logical.map((_, i) => m.point(i, 0)), logical);
    m.clear(1);
    for (let x = 0; x < logical.length; x++) m.plot(x, 0, logical[x]);
    assert.equal(m.memory[m.base], byte);
    assert.equal(m.point(-1, 0), -1);
    assert.equal(m.plot(0, m.height, 3), false);
  }
});

test('palette register pairs use active-low RGB and no pixel bytes change', () => {
  const m = createElectron();
  m.memory[0x3000] = 0x80;
  m.write(0xfe08, 255);
  m.write(0xfe09, 251);
  assert.deepEqual([...m.snapshot().palette], [0, 1]);
  m.setColour(1, 6);
  assert.equal(m.snapshot().pixels[0], 6);
  assert.equal(m.memory[0x3000], 0x80);
  m.write(0xfe07, 1 << 3); // select four-colour decode without clearing RAM
  m.write(0xfe08, 0x70);
  m.write(0xfe09, 0x1d);
  assert.deepEqual([...m.snapshot().palette], [0, 3, 2, 6]);
  m.setMode(2);
  for (let i = 8; i <= 15; i++) m.write(0xfe00 + i, 255);
  for (let pair = 0; pair < 4; pair++) {
    m.write(0xfe09 + pair * 2, 0xf0);
    const active = [...m.snapshot().palette].flatMap((n, i) => n === 1 ? [i] : []);
    assert.deepEqual(active, [[0, 2, 8, 10], [4, 6, 12, 14], [5, 7, 13, 15], [1, 3, 9, 11]][pair]);
    m.write(0xfe09 + pair * 2, 255);
  }
});

test('the display origin uses 64-byte steps, wraps at $8000 and leaves the arena untouched', () => {
  const m = createElectron();
  m.memory[0x2fff] = 21;
  m.write(0xfe02, 0xff);
  m.write(0xfe13, 0xff); // mirrored high register
  m.write(0x7fc0, 128);
  m.write(0x3000, 128);
  const frame = m.snapshot();
  assert.equal(frame.start, 0x7fc0);
  assert.equal(frame.pixels[0], 7);
  assert.equal(frame.pixels[64], 7);
  assert.equal(electronAddress(frame, 64, 0), 0x3000);
  assert.deepEqual(electronSpan(frame, 0x3000), {x: 64, y: 0, width: 8});
  m.setMode(0);
  assert.equal(m.start, 0x3000);
  assert.equal(m.memory[0x2fff], 21);
  assert.equal(m.memory[0x7fc0], 0);
});

test('keyboard columns combine simultaneous keys and remain distinct from RAM', () => {
  const m = createElectron({keys: [-66, -98, -99, -1]}); // A, Z, Space, Shift
  m.write(0xafff, 0);
  assert.equal(m.read(0xafff), 255);
  m.write(0xfe05, 8);
  assert.equal(m.read(0xafff), 12);
  assert.equal(m.read(0x9fff), 8);
  assert.equal(m.read(0xbffe), 8);
  assert.equal(m.read(0xbfff), 0);
  m.setKeys([-66, -122, -74]);
  assert.ok(m.keyDown(-66));
  assert.ok(!m.keyDown(-1));
  assert.equal(m.read(0xaffe), 5);
  m.write(0xfe05, 0x20);
  assert.equal(m.read(0xbffd), 4);
  assert.throws(() => m.setKeys([66]), RangeError);
  assert.deepEqual(m.snapshot().keys, [-66, -122, -74]);
  m.write(0xfe05, 10);
  assert.equal(m.read(0xafff), 255);
  m.write(0xc000, 1);
  assert.equal(m.read(0xc000), 255);
  assert.equal(m.memory[0xc000], 0);
});

test('cooperative polling resumes the same Electron call after 102000 instructions', () => {
  // LDA $AFFF, AND #4, BEQ back to LDA, RTS. Key A is bit 2 on page 8.
  const {cpu, machine} = fixture([0xad, 0xff, 0xaf, 0x29, 4, 0xf0, 0xf9, 0x60],
    {cooperative: true, maxInstructions: 2000});
  machine.write(0xfe05, 8);
  for (let slice = 0; slice < 51; slice++) {
    if (slice) cpu.renew();
    for (let i = 0; i < 2000; i++) cpu.step();
    assert.throws(cpu.step, {code: 'LIMIT', steps: 2000 * (slice + 1)});
  }
  const paused = cpu.snapshot();
  assert.deepEqual([paused.steps, paused.cycles, paused.pc, paused.s], [102000, 306000, 0x2000, 0xfd]);
  machine.setKeys([-66]);
  cpu.renew();
  assert.deepEqual(cpu.snapshot(), paused);
  assert.throws(cpu.run, {code: 'LIMIT', steps: 102000});
  cpu.step();
  cpu.step();
  cpu.step();
  const {after} = cpu.step();
  assert.deepEqual([after.done, after.steps, after.a, after.cycles], [true, 102004, 4, 306014]);
  assert.equal(machine.cycles, after.cycles);
  assert.throws(cpu.renew, {code: 'RETURNED'});
});

test('renewal is opt-in, never banks unused steps and cannot extend run()', () => {
  const loop = [0x4c, 0, 0x20];
  const ordinary = fixture(loop, {maxInstructions: 2}).cpu;
  assert.equal(ordinary.renew, undefined);
  assert.throws(ordinary.run, {code: 'LIMIT', steps: 2});
  assert.throws(() => fixture(loop, {cooperative: 1}), {code: 'BUDGET'});
  for (const create of [createNMOS6502Call, createW65C02Call]) {
    const memory = new Uint8Array(65536);
    assert.throws(() => create({pc: 0x2000, memory, cooperative: true}), {code: 'BUDGET'});
    assert.equal(memory[0x1fe], 0);
  }
  const {cpu} = fixture(loop, {cooperative: true, maxInstructions: 2});
  cpu.step();
  cpu.renew();
  cpu.renew();
  let observed = 0;
  assert.throws(() => cpu.run(() => {
    observed++;
    assert.throws(cpu.renew, {code: 'BUDGET'});
    assert.throws(cpu.step, {code: 'LIMIT', steps: 2});
  }), {code: 'LIMIT', steps: 2});
  assert.equal(observed, 1);
  assert.equal(cpu.step().after.steps, 3);
  assert.throws(cpu.step, {code: 'LIMIT', steps: 3});
  cpu.renew();
  assert.throws(cpu.run, {code: 'LIMIT', steps: 3});
  assert.equal(cpu.step().after.steps, 4);
});

test('every negative INKEY code maps to a unique switch in either keyboard page', () => {
  // User Guide chapter 25, in alphabetic order, then digits, punctuation
  // and special keys. Select columns A13 to A0 as in the service manual.
  const keys = [
    -66, -101, -83, -51, -35, -68, -84, -85, -38, -70, -71, -87, -102,
    -86, -55, -56, -17, -52, -82, -36, -54, -100, -34, -67, -69, -98,
    -49, -50, -18, -19, -20, -53, -37, -22, -39, -40, -24, -88, -73, -103, -104, -105,
    -99, -113, -65, -2, -1, -90, -106, -74, -58, -42, -26, -122
  ];
  const names = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890-;:,./ ectsdpruvlh';
  const wiring = ['e1234567890-lh', 'cQWERTYUIOPuvp', 'tASDFGHJKL;:r_', 'sZXCVBNM,./_d '];
  const m = createElectron();
  for (const page of [8, 9]) {
    m.write(0xfe05, page);
    keys.forEach((code, i) => {
      m.setKeys([code]);
      for (let col = 0; col < 14; col++) {
        let expected = 0;
        wiring.forEach((row, bit) => { if (row[col] === names[i]) expected |= 1 << bit; });
        assert.equal(m.read(0xbfff ^ (1 << (13 - col))), expected, 'code ' + code);
      }
    });
  }
});

test('the guest programs a tone, changes frequency and switches it off', () => {
  const {machine: m, cpu} = fixture([0xa9, 124, 0x8d, 6, 0xfe, 0xa9, 2, 0x8d, 7, 0xfe, 0x60]);
  cpu.run();
  const {sound} = m.snapshot();
  assert.equal(sound.enabled, true);
  assert.equal(sound.hz, 250);
  assert.equal(sound.events[1].cycles, 8);
  m.advance(3990);
  assert.equal(m.snapshot().sound.level, 1);
  m.advance(4000);
  assert.equal(m.snapshot().sound.edges, 2);
  m.write(0xfe06, 70);
  assert.equal(m.snapshot().sound.hz, 31250 / 71);
  m.write(0xfe07, 0);
  m.advance(2000000);
  assert.equal(m.snapshot().sound.enabled, false);
  assert.equal(m.snapshot().sound.edges, 2);
  m.write(0xfe07, 2);
  m.write(0xfe06, 1);
  assert.equal(m.snapshot().sound.enabled, false);
  for (let i = 0; i < 1000; i++) m.write(0xfe06, i);
  assert.equal(m.snapshot().sound.events.length, 256);
});

test('RTC and display-end events latch independently of enable and clear separately', () => {
  for (const mode of [0, 3, 6]) {
    const m = createElectron({mode});
    m.advance(12799);
    assert.equal(m.read(0xfe00), 0);
    m.advance(1);
    assert.equal(m.read(0xfe00), 8);
    m.write(0xfe00, 12);
    assert.equal(m.read(0xfe00), 9);
    m.advance(m.height * 128 - 12801);
    assert.equal(m.read(0xfe00), 9);
    m.advance(1);
    assert.equal(m.read(0xfe00), 13);
    m.write(0xfe05, 0x20);
    assert.equal(m.read(0xfe00), 5);
    m.write(0xfe05, 0x10);
    assert.equal(m.irq, false);
    m.advance(40000 * 1000);
    assert.equal(m.read(0xfef0), 13);
    m.write(0xfe00, 0);
    assert.equal(m.read(0xfe00), 12);
  }
});

const rtc = [
  0x78, 0xa9, 8, 0x8d, 0, 0xfe, 0x58, // SEI, enable RTC, CLI
  0xa5, 0x70, 0xf0, 0xfc, 0x60,       // poll &70, RTS
  0x48, 0xa9, 0x20, 0x8d, 5, 0xfe,   // PHA, acknowledge RTC
  0xe6, 0x70, 0x68, 0x40              // INC &70, PLA, RTI
];
test('the guest suspends at IRQ, RTI restores its interrupted instruction, outer RTS completes', () => {
  const {memory, machine, cpu} = fixture(rtc);
  memory.set([12, 32], 0x204);
  let irq, resume;
  const result = cpu.run(row => {
    if (row.interrupt) irq = row;
    if (row.text === 'RTI') resume = row.after;
  });
  assert.deepEqual([irq.before.pc, irq.before.cycles, irq.after.pc, irq.after.cycles],
    [0x2007, 12802, 0x200c, 12809]);
  assert.deepEqual(irq.writes.map(w => [w.address, w.value]), [[509, 32], [508, 7], [507, 34]]);
  for (const key of ['pc', 'a', 'x', 'y', 'p', 's']) assert.equal(resume[key], irq.before[key]);
  assert.equal(resume.cycles, 12833);
  assert.deepEqual([memory[0x70], result.a, result.cycles, result.steps], [1, 1, 12844, 4278]);
  assert.equal(machine.cycles, result.cycles);
  assert.equal(machine.irq, false);
});

test('interrupts respect SEI, shared budgets and the executable map', () => {
  const {cpu, machine} = fixture([0x78, 0x58, 0x60]);
  cpu.step();
  machine.write(0xfe00, 8);
  machine.advance(12800);
  assert.equal(cpu.step().text, 'CLI');
  assert.throws(cpu.step, {code: 'IRQ'});
  const storm = fixture([0x60, 0x40], {maxInstructions: 10});
  storm.memory.set([1, 32], 0x204);
  storm.machine.advance(12800);
  storm.machine.write(0xfe00, 8);
  assert.throws(storm.cpu.run, {code: 'LIMIT', steps: 10});
  assert.equal(storm.machine.cycles, 12865);
});

test('guest validation preserves existing flat profiles and service writes use the same bus', () => {
  const machine = createElectron(), {memory} = machine;
  const opts = {machine, memory, pc: 0x2000};
  assert.throws(() => createW65C02Call(opts), {code: 'MACHINE'});
  assert.throws(() => createNMOS6502Call({...opts, memory: memory.slice()}), {code: 'MACHINE'});
  assert.throws(() => createNMOS6502Call({...opts, executable: [[0, 65536]]}), {code: 'RANGES'});
  assert.throws(() => createElectron({memory: memory.slice(0, 1024)}), TypeError);
  assert.throws(() => machine.setMode(7), RangeError);
  assert.throws(() => machine.advance(-1), RangeError);
  const writes = [{address: 0x3000, value: 255}, {address: 0xfe05, value: 8}];
  const services = new Map([[0xfff1, {name: 'OSWORD', invoke: () => ({writes})}]]);
  const call = createNMOS6502Call({...opts, pc: 0xfff1, executable: [], services});
  assert.equal(call.step().writes.length, 2);
  assert.equal(machine.cycles, 6);
  assert.equal(machine.snapshot().pixels[0], 7);
  assert.equal(machine.read(0xafff), 0);
  assert.equal(fixture([0xad, 0, 0xc0, 0x60]).cpu.run().a, 255);
  memory.set([0xad, 0, 0xc0, 0x60], 0x2000);
  assert.equal(createNMOS6502Call({pc: 0x2000, memory}).run().a, 0);
});
