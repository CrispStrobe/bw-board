import test from "node:test";
import assert from "node:assert/strict";
import I80386, {
  I80386Fault,
  UnsupportedI80386,
} from "../src/experimental/i80386.js";

function fixture(bytes, options = {}) {
  const memory = new Map(bytes.map((value, index) => [index, value]));
  const reads = [];
  const writes = [];
  const cpu = new I80386(
    {
      fetch: (address) => memory.get(address) ?? 0,
      read: (address) => {
        reads.push(address);
        return memory.get(address) ?? 0;
      },
      write: (address, value) => {
        writes.push([address, value]);
        memory.set(address, value & 0xff);
      },
    },
    options,
  );
  return { cpu, memory, reads, writes };
}

test("an absent NPX decodes FNINIT and leaves an FNSTCW destination untouched", () => {
  const f = fixture([
    0xdb, 0xe3,             // FNINIT
    0xd9, 0x3e, 0x67, 0x00, // FNSTCW word [0067]
    0x9b,                   // WAIT
  ]);
  f.memory.set(0x67, 0x3f);
  f.memory.set(0x68, 0x03);

  f.cpu.step();
  f.cpu.step();
  f.cpu.step();

  assert.equal(f.cpu.eip, 7);
  assert.deepEqual([f.memory.get(0x67), f.memory.get(0x68)], [0x3f, 0x03]);
  assert.deepEqual(f.reads, [], "an absent coprocessor causes no operand read");
  assert.deepEqual(f.writes, [], "an absent coprocessor causes no operand write");
});

test("WAIT and ESC apply the original 386 MP, EM, and TS #NM rules", () => {
  for (const [bytes, cr0] of [
    [[0x9b], 0x0a],
    [[0xd9, 0xc0], 0x04],
    [[0xd9, 0xc0], 0x08],
  ]) {
    const { cpu } = fixture(bytes);
    cpu.cr0 = cr0;
    assert.throws(
      () => cpu.step(),
      (error) => error instanceof I80386Fault && error.vector === 7,
    );
    assert.equal(cpu.eip, 0);
  }

  const emOnlyWait = fixture([0x9b]).cpu;
  emOnlyWait.cr0 = 0x04;
  emOnlyWait.step();
  assert.equal(emOnlyWait.eip, 1, "EM alone does not make WAIT raise #NM");
});

test("declaring a coprocessor never fabricates x87 execution", () => {
  const { cpu } = fixture([0xdb, 0xe3]);
  cpu.hardwareReset({ coprocessor: "80387" });
  cpu.cs = 0;
  cpu.eip = 0;
  cpu.segmentCaches[1].base = 0;
  assert.throws(() => cpu.step(), UnsupportedI80386);
  assert.equal(cpu.eip, 0);
});

test("the opt-in guest guard refuses 32-bit protected x87 without consuming the instruction", () => {
  for (const bytes of [
    [0xdd, 0x43, 0x04],  // FLD qword [EBX+4]
    [0xd9, 0x7b, 0x04],  // FNSTCW word [EBX+4]
    [0xdf, 0xe0],        // FNSTSW AX
  ]) {
    const f = fixture(bytes, {rejectUnsupportedX87: true});
    f.cpu.cr0 = 1;
    f.cpu.segmentCaches[1].default32 = true;
    f.cpu.ebx = 0x100;
    f.cpu.eax = 0x13572468;

    assert.throws(() => f.cpu.step(), error => error instanceof UnsupportedI80386 &&
      /no x87 floating-point coprocessor/.test(error.message));
    assert.equal(f.cpu.eip, 0);
    assert.equal(f.cpu.eax, 0x13572468);
    assert.equal(f.cpu.cycles, 0);
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.writes, []);
  }
});

test("the guard preserves firmware probes and the guest's architectural #NM", () => {
  const f = fixture([
    0xdb, 0xe3,              // FNINIT
    0xd9, 0x3e, 0x67, 0x00,  // FNSTCW word [0067]
    0xdf, 0xe0,              // FNSTSW AX
  ], {rejectUnsupportedX87: true});
  f.cpu.step();
  f.cpu.step();
  f.cpu.step();
  assert.equal(f.cpu.eip, 8);
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.writes, []);

  const {cpu} = fixture([0xd9, 0xc0], {rejectUnsupportedX87: true});
  cpu.cr0 = 0x05;
  cpu.segmentCaches[1].default32 = true;
  assert.throws(() => cpu.step(), error => error instanceof I80386Fault && error.vector === 7);
  assert.equal(cpu.eip, 0);
});

test("the default still executes absent-NPX ESC in 32-bit protected code", () => {
  const f = fixture([0xdd, 0x43, 0x04]);
  f.cpu.cr0 = 1;
  f.cpu.segmentCaches[1].default32 = true;
  f.cpu.step();
  assert.equal(f.cpu.eip, 3);
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.writes, []);
});
