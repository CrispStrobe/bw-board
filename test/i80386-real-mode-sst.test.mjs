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

// #SS handler at 4000:0400 (vector 12) and #DE handler at 5000:0500 (vector 0).
const withStackAndDivideHandlers = (setup = () => {}) => (c, put) => {
  put(12 * 4, [0x00, 0x04, 0x00, 0x40]);
  put(0, [0x00, 0x05, 0x00, 0x50]);
  setup(c, put);
};
const word = (memory, address) => (memory.get(address) ?? 0) | ((memory.get(address + 1) ?? 0) << 8);
const dword = (memory, address) => (word(memory, address) | (word(memory, address + 2) << 16)) >>> 0;

test('nested ENTER raises #SS when a frame access straddles offset FFFF', () => {
  // ENTER 0,2 with BP=1: the ancestor word at BP-2 = FFFF crosses the limit.
  const { cpu } = run([0xc8, 0x00, 0x00, 0x02], withStackAndDivideHandlers((c) => { c.ebp = 1; }));
  assert.deepEqual([cpu.cs, cpu.eip, cpu.ebp, cpu.sp], [0x4000, 0x400, 1, 0x100 - 6]);
});

test('ENTER walks ancestor frames with the stack address size', () => {
  // 32-bit ENTER 0,2 on a 16-bit stack: the ancestor is at BP-4 = 0004, not
  // EBP-4 = 10004.
  const { cpu, memory } = run([0x66, 0xc8, 0x00, 0x00, 0x02], (c, put) => {
    c.ebp = 0x10008;
    put(0x0004, [0x78, 0x56, 0x34, 0x12]);
  });
  assert.equal(cpu.eip, 0x1005);
  assert.equal(dword(memory, 0xfc), 0x10008); // old EBP
  assert.equal(dword(memory, 0xf8), 0x12345678); // copied ancestor
  assert.equal(dword(memory, 0xf4), 0xfc); // new frame pointer
  assert.deepEqual([cpu.ebp, cpu.sp], [0xfc, 0xf4]);
});

test('real-mode PUSHAD stores upward from the new top and faults at FFFF', () => {
  // SP=000E: the image starts at FFEE; EDI, ESI, EBP and ESP fit, EBX would
  // straddle FFFE..10001. SP restarts at 000E for the #SS frame.
  const { cpu, memory } = run([0x66, 0x60], withStackAndDivideHandlers((c) => {
    c.sp = 0x0e;
    c.eax = 0xaaaaaaaa; c.ebx = 0xbbbbbbbb; c.edi = 0xd1d1d1d1; c.esi = 0x51515151; c.ebp = 0xb0b0b0b0;
  }));
  assert.deepEqual([cpu.cs, cpu.eip, cpu.sp], [0x4000, 0x400, 0x08]);
  assert.deepEqual([dword(memory, 0xffee), dword(memory, 0xfff2), dword(memory, 0xfff6), dword(memory, 0xfffa)],
    [0xd1d1d1d1, 0x51515151, 0xb0b0b0b0, 0x0e]);
  assert.equal(memory.get(0xfffe), undefined);
});

test('real-mode POPA keeps the registers loaded before an #SS at FFFF', () => {
  // SP=FFF9: DI, SI and BP load, the skipped SP slot straddles FFFF..0000.
  const { cpu } = run([0x61], withStackAndDivideHandlers((c, put) => {
    c.sp = 0xfff9;
    c.ebx = 0x12340000;
    put(0xfff9, [0x11, 0x11, 0x22, 0x22, 0x33, 0x33]);
  }));
  assert.deepEqual([cpu.cs, cpu.eip, cpu.sp], [0x4000, 0x400, 0xfff3]);
  assert.deepEqual([cpu.di, cpu.si, cpu.bp, cpu.ebx], [0x1111, 0x2222, 0x3333, 0x12340000]);
});

test('AAM 0 sets SZP from AL >> 1 and clears CF/AF/OF before #DE', () => {
  // AL=06: AL>>1 = 03 (even parity, non-zero, positive).
  const { cpu, memory } = run([0xd4, 0x00], withStackAndDivideHandlers((c) => {
    c.eax = 0x3f06;
    c.eflags = 0x8c3 | 0x400; // OF SF ZF CF + DF
  }));
  assert.deepEqual([cpu.cs, cpu.eip, cpu.ax], [0x5000, 0x500, 0x3f06]);
  assert.equal(word(memory, 0xfe) & 0xfd5, 0x404); // pushed FLAGS: DF PF
});

test('16-bit far pointers and BOUND pairs wrap their second part at 64 KiB', () => {
  // LES BP,[BX+DI] with BX+DI = FFFE: offset from FFFE, selector from 0000.
  const les = run([0xc4, 0x29], (c, put) => {
    c.ebx = 0xffff; c.edi = 0xffff;
    put(0xfffe, [0x34, 0x12]);
    put(0x0000, [0x78, 0x56]);
  });
  assert.deepEqual([les.cpu.eip, les.cpu.bp, les.cpu.es], [0x1002, 0x1234, 0x5678]);
  // 32-bit addressing does not wrap: the same pointer at FFFE raises #GP.
  const les32 = run([0x67, 0xc4, 0x2b], (c) => { c.ebx = 0xfffe; });
  assert.deepEqual([les32.cpu.cs, les32.cpu.eip], [0x3000, 0x300]);
  // BOUND AX,[BX+DI]: lower bound at FFFE, upper bound at 0000.
  const bound = run([0x62, 0x01], (c, put) => {
    c.ebx = 0xffff; c.edi = 0xffff; c.eax = 5;
    put(0xfffe, [0x01, 0x00]);
    put(0x0000, [0x09, 0x00]);
  });
  assert.equal(bound.cpu.eip, 0x1002);
});
