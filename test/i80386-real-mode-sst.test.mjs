import assert from 'node:assert/strict';
import test from 'node:test';
import I80386 from '../src/experimental/i80386.js';

// Real-mode behaviours of the 386EX found by SingleStepTests/80386
// (scripts/grind-i80386.mjs). Code at 0:1000, stack 0:0100, #UD handler at
// 2000:0200 and #GP handler at 3000:0300.
function run(bytes, setup = () => {}, steps = 1) {
  const memory = new Map();
  const cpu = new I80386({
    read: (address) => memory.get(address >>> 0) ?? 0,
    fetch: (address) => memory.get(address >>> 0) ?? 0,
    write: (address, value) => memory.set(address >>> 0, value & 0xff),
  }, { deliverFaults: true });
  const put = (address, values) => values.forEach((value, index) => memory.set(address + index, value & 0xff));
  put(0x1000, bytes);
  put(6 * 4, [0x00, 0x02, 0x00, 0x20]);
  put(13 * 4, [0x00, 0x03, 0x00, 0x30]);
  cpu.eip = 0x1000;
  cpu.sp = 0x100;
  setup(cpu, put);
  for (let index = 0; index < steps; index++) cpu.step();
  return { cpu, memory };
}

test('a SIB byte without an index scales the base register', () => {
  // ADD [eax*4+8],bl encoded with base=EAX, index=100b, scale=4
  const { cpu, memory } = run([0x67, 0x00, 0x5c, 0xa0, 0x08], (c, put) => {
    c.eax = 0x100;
    c.ebx = 5;
    put(0x408, [1]);
  });
  assert.equal(memory.get(0x408), 6);
  assert.equal(cpu.eip, 0x1005);
});

test('group-3 /1 is TEST, group-2 /6 is SHL, SALC sets AL from CF', () => {
  const testAlias = run([0xf6, 0xc8, 0x80], (c) => { c.eax = 0x80; });
  assert.equal(testAlias.cpu.eip, 0x1003);
  assert.equal(testAlias.cpu.eflags & 0x80, 0x80); // SF from AL & 0x80

  const shlAlias = run([0xd0, 0xf0], (c) => { c.eax = 0x41; });
  assert.equal(shlAlias.cpu.al, 0x82);

  const salc = run([0xd6], (c) => { c.eflags = 0x3; });
  assert.equal(salc.cpu.al, 0xff);
});

test('MOV r/m,imm with a non-zero reg field raises #UD', () => {
  const { cpu } = run([0xc6, 0x0f, 0x12], (c) => { c.bx = 0x300; });
  assert.deepEqual([cpu.cs, cpu.eip], [0x2000, 0x200]);
});

test('16-bit SHLD/SHRD by 17..31 keep shifting the source in', () => {
  // SHLD AX,BX,20: (ax:bx:bx) << 20, top word
  const left = run([0x0f, 0xa4, 0xd8, 20], (c) => { c.eax = 0x1234; c.ebx = 0xabcd; });
  assert.equal(left.cpu.ax, 0xbcda);
  // SHRD AX,BX,20: (bx:bx:ax) >> 20, low word
  const right = run([0x0f, 0xac, 0xd8, 20], (c) => { c.eax = 0x1234; c.ebx = 0xabcd; });
  assert.equal(right.cpu.ax, 0xdabc);
});

test('byte SHL/SHR by 16 or 24 leaves the CF of a shift by 8', () => {
  const shl = run([0xd2, 0xe0], (c) => { c.eax = 0x01; c.ecx = 16; });
  assert.deepEqual([shl.cpu.al, shl.cpu.eflags & 1], [0, 1]);
  const shr = run([0xd2, 0xe8], (c) => { c.eax = 0x80; c.ecx = 24; });
  assert.deepEqual([shr.cpu.al, shr.cpu.eflags & 1], [0, 1]);
  const odd = run([0xd2, 0xe0], (c) => { c.eax = 0x01; c.ecx = 17; });
  assert.equal(odd.cpu.eflags & 1, 0);
});

test('IRET and RETF pop across the 64 KiB stack wrap without #SS', () => {
  const iret = run([0xcf], (c, put) => {
    c.sp = 0xfffc;
    put(0xfffc, [0x34, 0x12, 0x00, 0x40]);
    put(0x0000, [0x02, 0x00]);
  });
  assert.deepEqual([iret.cpu.cs, iret.cpu.eip, iret.cpu.sp], [0x4000, 0x1234, 2]);
  const retf = run([0xcb], (c, put) => {
    c.sp = 0xfffe;
    put(0xfffe, [0x78, 0x56]);
    put(0x0000, [0x00, 0x50]);
  });
  assert.deepEqual([retf.cpu.cs, retf.cpu.eip, retf.cpu.sp], [0x5000, 0x5678, 2]);
});

test('a fault inside REPE CMPSB keeps the flags of the last completed compare', () => {
  // 32-bit addressing: ESI runs past the 0xFFFF limit on the third element.
  const { cpu, memory } = run([0xf3, 0x67, 0xa6], (c, put) => {
    c.esi = 0xfffe;
    c.edi = 0x500;
    c.ecx = 3;
    c.eflags = 0x2;
    put(0xfffe, [7, 7]);
    put(0x500, [7, 7, 7]);
  }, 3);
  assert.deepEqual([cpu.cs, cpu.eip, cpu.ecx], [0x3000, 0x300, 1]);
  const pushedFlags = memory.get(0xfe) | (memory.get(0xff) << 8);
  assert.equal(pushedFlags & 0x40, 0x40); // ZF from the second (equal) compare
});
