// SPDX-License-Identifier: MIT
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createNMOS6502Call, createW65C02Call, W65C02CallError} from '../src/nmos6502-guest.js';

// Supply the bytes directly. A broken encoder must not bless its own fixtures.
const pc = 0x2000;
function fixture(bytes, options = {}) {
  const memory = new Uint8Array(65536);
  memory.set(bytes, options.pc ?? pc);
  return {memory, call: createW65C02Call({memory, pc, ...options})};
}
function fault(fn, code, address, steps = 0) {
  assert.throws(fn, error => error instanceof W65C02CallError &&
    error.code === code && error.pc === address && error.steps === steps);
}

test('CMOS zero-page operations, bit branch, indirect load and stack transfer survive stepping', () => {
  const {memory, call} = fixture([
    0x64, 0x70, 0x97, 0x70, 0x9f, 0x70, 1, 0x00, // STZ, SMB1, BBS1 over BRK
    0xb2, 0xff, 0x1a, 0xda, 0x7a, 0x60 // LDA ($FF), INC A, PHX, PLY, RTS
  ], {x: 0x10a, c: 3});
  memory[0x70] = 255;
  memory[0xff] = 0x12;
  memory[0] = 0x40; // high byte wraps in zero page
  memory[0x4012] = 41;
  assert.deepEqual(call.step().writes, [{address: 0x70, previous: 255, value: 0}]);
  const trace = [];
  const end = call.run(row => trace.push(row));
  assert.deepEqual(trace.map(r => r.text), [
    'SMB1 $70', 'BBS1 $70,$2008', 'LDA ($FF)', 'INC A', 'PHX', 'PLY', 'RTS'
  ]);
  assert.equal(memory[0x70], 2);
  assert.deepEqual(end, {pc: 0x300, a: 42, x: 10, y: 10, p: 0x21, s: 255,
    steps: 8, cycles: 34, done: true, result: 0x210a0a2a});
  assert.deepEqual(call.run(), end);
  fault(call.step, 'RETURNED', 0x300, 8);
  assert.throws(createNMOS6502Call({memory, pc}).step, {code: 'OPCODE'});
});

test('all WDC byte values distinguish 209 runnable forms, 44 undefined NOPs and 3 unavailable traps', () => {
  const reserved = new Set([0x02, 0x22, 0x42, 0x62, 0x82, 0xc2, 0xe2, 0x44, 0x54, 0xd4, 0xf4, 0x5c, 0xdc, 0xfc]);
  const unavailable = new Map([[0x00, 'BRK'], [0xcb, 'WAI'], [0xdb, 'STP']]);
  let retired = 0;
  for (let op = 0; op < 256; op++) {
    const {call, memory} = fixture([op, 0, 0]);
    const code = unavailable.get(op) ||
      (reserved.has(op) || (op & 7) === 3 ? 'OPCODE' : null);
    if (!code) {
      const row = call.step();
      assert.equal(row.after.steps, 1);
      assert.equal(row.bytes[0], op);
      assert.ok(row.after.cycles > 0);
      retired++;
      continue;
    }
    const before = call.snapshot();
    const ram = memory.slice();
    fault(call.step, code, pc);
    fault(call.run, code, pc);
    assert.deepEqual(call.snapshot(), before);
    assert.deepEqual(memory, ram);
  }
  assert.equal(retired, 209);
});

test('CMOS decimal addition sets Z after correction, takes an extra cycle and RMW writes once', () => {
  const {memory, call} = fixture([0xf8, 0x69, 1, 0xe6, 0x70, 0x60], {a: 0x99});
  const nmos = createNMOS6502Call({memory: memory.slice(), pc, a: 0x99});
  call.step();
  nmos.step();
  const c = call.step().after, n = nmos.step().after;
  assert.deepEqual([c.a, c.p, c.cycles], [0, 0x2b, 5]);
  assert.deepEqual([n.a, n.p, n.cycles], [0, 0xa9, 4]);
  assert.deepEqual(call.step().writes, [{address: 0x70, previous: 0, value: 1}]);
  assert.equal(nmos.step().writes.length, 2);
});

test('JMP ($40FF) fetches the high byte from the following page on CMOS only', () => {
  const {memory, call} = fixture([0x6c, 0xff, 0x40]);
  memory[0x40ff] = 0x56;
  memory[0x4000] = 0x23;
  memory[0x4100] = 0x34;
  memory[0x2356] = memory[0x3456] = 0x60;
  const nmos = createNMOS6502Call({memory: memory.slice(), pc});
  assert.equal(call.step().after.pc, 0x3456);
  assert.equal(nmos.step().after.pc, 0x2356);
  assert.equal(call.run().cycles, 12);
  assert.equal(nmos.run().cycles, 11);
});

test('a full instruction must fit one bank allocation, while a branch may wrap to a valid entry', () => {
  const executable = [[0, 1], [0xfffe, 0x10000]];
  const {call, memory} = fixture([0x80, 0], {pc: 0xfffe, executable});
  memory[0] = 0x60;
  assert.equal(call.step().after.pc, 0);
  assert.equal(call.run().done, true);
  const split = fixture([0x9c, 0x70], {pc: 0xfffe, executable}); // STZ abs needs three bytes
  split.memory[0x70] = 42;
  fault(split.call.run, 'FETCH', 0xfffe);
  assert.equal(split.memory[0x70], 42);
  const branch = fixture([0x0f, 0x70, 0], {executable: [[pc, pc + 2], [pc + 2, pc + 3]]});
  fault(branch.call.step, 'FETCH', pc);
  const loop = fixture([0x80, 0xfe], {maxInstructions: 2});
  loop.call.step();
  fault(loop.call.run, 'LIMIT', pc, 2);
  fault(fixture([0xfa, 0x60]).call.run, 'RETURN', pc + 1, 1);
});

test('malformed W65C02 calls do not write the synthetic frame', () => {
  const memory = new Uint8Array(65536);
  const start = options => () => createW65C02Call({pc, memory, ...options});
  fault(start({memory: memory.subarray(1)}), 'MEMORY', null);
  fault(start({pc: -1}), 'ENTRY', null);
  fault(start({x: NaN}), 'REGISTER', pc);
  fault(start({maxInstructions: 0}), 'BUDGET', pc);
  fault(start({executable: [[0x2000, 0x2100], [0x2050, 0x2200]]}), 'RANGES', null);
  assert.deepEqual(memory, new Uint8Array(65536));
});
