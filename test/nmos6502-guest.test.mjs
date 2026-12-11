// SPDX-License-Identifier: MIT
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createNMOS6502Call, createW65C02Call, NMOS6502CallError} from '../src/nmos6502-guest.js';

const pc = 0x2000;
function fixture(bytes, opts = {}) {
  const memory = new Uint8Array(65536);
  memory.set(bytes, pc);
  return {memory, call: createNMOS6502Call({memory, pc, ...opts})};
}

function fault(fn, code, address, steps = 0) {
  assert.throws(fn, error => error instanceof NMOS6502CallError &&
    error.code === code && error.pc === address && error.steps === steps);
}

test('entry uses low bytes and carry, return packs signed P:Y:X:A', () => {
  const {call} = fixture([0x69, 1, 0x60], {a: 0x17e, x: -1, y: 0x102, c: 3});
  assert.deepEqual(call.snapshot(), {
    pc, a: 126, x: 255, y: 2, p: 0x21, s: 0xfd, cycles: 0, steps: 0, done: false, result: null
  });
  const result = call.run();
  assert.deepEqual(result, {
    pc: 0x300, a: 128, x: 255, y: 2, p: 0xe0, s: 0xff, cycles: 8, steps: 2, done: true, result: 0xe002ff80 | 0
  });
  assert.deepEqual(call.run(), result);
  fault(call.step, 'RETURNED', 0x300, 2);
});

test('nested JSR across allocations resumes in the caller, counts cycles and records stack writes', () => {
  const {memory, call} = fixture([0x20, 0, 0x40, 0x60], {executable: [[0x4000, 0x4004], [pc, pc + 4]]});
  memory.set([0x48, 0x68, 0xe8, 0x60], 0x4000); // PHA, PLA, INX, RTS
  const {before, after, writes, text} = call.step();
  assert.equal(text, 'JSR $4000');
  assert.equal(before.pc, pc);
  assert.equal(after.pc, 0x4000);
  assert.equal(after.s, 0xfb);
  assert.deepEqual(writes, [{address: 0x1fd, previous: 0, value: 0x20}, {address: 0x1fc, previous: 0, value: 2}]);
  const trace = [];
  const result = call.run(row => trace.push(row));
  assert.deepEqual(trace.map(row => row.text), ['PHA', 'PLA', 'INX', 'RTS', 'RTS']);
  assert.equal(trace[3].after.done, false);
  assert.equal(trace[3].after.pc, pc + 3);
  assert.equal(result.result, 0x20000100);
  assert.equal(result.cycles, 27);
  assert.equal(result.steps, 6);
});

test('step disassembles live code, keeps both NMOS RMW writes and resumes in place', () => {
  // INC $2004 modifies the next LDA immediate operand.
  const {memory, call} = fixture([0xee, 4, 0x20, 0xa9, 41, 0x60]);
  const first = call.step();
  assert.deepEqual(first.writes, [
    {address: pc + 4, previous: 41, value: 41},
    {address: pc + 4, previous: 41, value: 42}
  ]);
  assert.equal(memory[pc + 4], 42);
  first.after.pc = 0;
  const load = call.step();
  assert.deepEqual(load.bytes, [0xa9, 42]);
  assert.equal(load.text, 'LDA #$2A');
  assert.equal(call.run().a, 42);
  assert.equal(createNMOS6502Call({pc, memory}).run().a, 43);
});

test('the two-pass example loop executes all 1518 cases in persistent guest RAM', () => {
  const memory = new Uint8Array(65536);
  memory.set([0xa9, 0, 0xe0, 0, 0xf0, 6, 0x18, 0x69, 7, 0xca, 0xd0, 250, 0x8d, 31, 32, 0x60], pc);
  for (let start = 1; start <= 253; start++) {
    for (const n of [start, start + 2]) {
      memory[pc + 8] = n;
      for (const x of [6, 10, 0]) {
        const result = createNMOS6502Call({pc, memory, x, executable: [[pc, pc + 16]]}).run();
        assert.equal(result.steps, 5 + 4 * x);
        assert.equal(result.result & 255, (x * n) & 255);
        assert.equal(memory[pc + 31], result.a);
      }
    }
  }
});

test('instruction budget is shared across step and run and allows a last-instruction RTS', () => {
  const {call} = fixture([0x4c, 0, 0x20], {maxInstructions: 3});
  call.step();
  fault(call.run, 'LIMIT', pc, 3);
  fault(call.step, 'LIMIT', pc, 3);
  assert.equal(call.snapshot().cycles, 9);
  assert.equal(fixture([0x60], {maxInstructions: 1}).call.run().done, true);
});

test('execution stays inside declared ranges, including operands and indirect transfers', () => {
  const ranges = [[pc, pc + 2], [pc + 2, pc + 5]];
  const {call, memory} = fixture([0x8d, 0x90, 0, 0x60], {executable: ranges, a: 42});
  ranges[0][1]++;
  fault(call.step, 'FETCH', pc);
  assert.equal(memory[0x90], 0);
  const {call: jump, memory: ram} = fixture([0x6c, 0x44, 0]);
  ram[0x45] = 3;
  fault(jump.run, 'FETCH', 0x300, 1); // JMP to the synthetic PC is not an RTS
  const high = new Uint8Array(65536);
  high[65535] = 0xa9;
  fault(createNMOS6502Call({pc: 65535, memory: high, executable: [[0, 65536]]}).run, 'FETCH', 65535);
});

test('faults identify invalid return frames, BRK and undocumented or CMOS instructions', () => {
  fault(fixture([0x68, 0x60]).call.run, 'RETURN', pc + 1, 1); // PLA consumes part of return address
  fault(fixture([0x8d, 0xfe, 1, 0x60]).call.run, 'RETURN', pc + 3, 1);
  fault(fixture([0]).call.run, 'BRK', pc);
  for (const op of [0x80, 0x64, 0xff]) fault(fixture([op]).call.run, 'OPCODE', pc);
});

test('invalid requests are refused before writing the synthetic stack', () => {
  const memory = new Uint8Array(65536);
  const start = options => () => createNMOS6502Call({memory, pc, ...options});
  fault(start({memory: memory.subarray(1)}), 'MEMORY', null);
  fault(start({memory: new Uint16Array(65536)}), 'MEMORY', null);
  for (const address of [-1, 65536, 0.5]) fault(start({pc: address}), 'ENTRY', null);
  fault(start({pc: 0x8000}), 'ENTRY', 0x8000);
  fault(start({c: NaN}), 'REGISTER', pc);
  for (const maxInstructions of [0, 1.5, Infinity, 1000001]) fault(start({maxInstructions}), 'BUDGET', pc);
  for (const executable of [[], [null], [[0, 1, 2]], [[-1, 1]], [[0, 65537]], [[3, 3]], [[1, 4], [0, 2]]]) {
    fault(start({executable}), 'RANGES', null);
  }
  assert.equal(memory[0x1fe], 0);
  assert.equal(memory[0x1ff], 0);
});

for (const create of [createNMOS6502Call, createW65C02Call]) {
  test(create.name + ' supports named direct, nested and tail services without enabling ROM fetch', () => {
    const memory = new Uint8Array(65536);
    const service = {name: 'READ', invoke: ({a}, read) =>
      ({a: a + read(0x70), writes: [{address: 0x70, value: a}]})};
    const services = new Map([[0xffee, service]]);
    const direct = create({memory, pc: 0xffee, services, executable: [], a: 10}).step();
    assert.equal(direct.after.done, true);
    assert.equal(direct.after.cycles, 6);
    assert.equal(direct.service, 'READ');
    assert.deepEqual(direct.bytes, []);
    assert.deepEqual(direct.writes, [{address: 0x70, previous: 0, value: 10}]);
    memory.set([0x20, 0xee, 0xff, 0x4c, 0xee, 0xff], pc);
    const call = create({memory, pc, services, a: 16});
    const limited = create({memory, pc, services, maxInstructions: 1});
    services.clear();
    service.invoke = null;
    const trace = [];
    const result = call.run(row => trace.push(row));
    assert.deepEqual(trace.map(r => r.text), ['JSR $FFEE', 'READ', 'JMP $FFEE', 'READ']);
    assert.equal(trace[1].after.pc, pc + 3);
    assert.equal(result.a, 42);
    assert.equal(result.cycles, 21);
    assert.equal(memory[0xffee], 0);
    fault(limited.run, 'LIMIT', 0xffee, 1);
    fault(create({memory, pc}).run, 'FETCH', 0xffee, 1);
  });
}

test('services reject overlap, malformed replies and changes to the active return address', () => {
  const service = (reply, addr = 0xffee) => new Map([[addr, {name: 'TEST', invoke: () => reply}]]);
  for (const services of [true, service({}, pc), service({}, 65536)])
    assert.throws(() => fixture([0x60], {services}), {code: 'SERVICES'});
  for (const reply of [undefined, {a: 256}, {s: 0}, {pc: 0}, {a: -1},
    {writes: [{address: 4, value: 8}, {address: 65536, value: 0}]},
    {writes: [{address: 0x1fe, value: 0}]}]) {
    const {memory, call} = fixture([0x4c, 0xee, 0xff], {services: service(reply)});
    fault(call.run, 'SERVICE', 0xffee, 1);
    assert.equal(memory[4], 0);
  }
  const {memory, call} = fixture([0x4c, 0xee, 0xff], {services: service({})});
  memory[0x1ff] = 0;
  fault(call.run, 'RETURN', 0xffee, 1);
});
