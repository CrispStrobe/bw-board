import assert from 'node:assert/strict';
import test from 'node:test';
import I80386 from '../src/experimental/i80386.js';

// Real mode, CS=0, SS:SP=0:0x100, #UD (vector 6) handler at 0x2000:0x0200.
function run(bytes, setup = () => {}) {
  const memory = new Map();
  const cpu = new I80386({
    read: (address) => memory.get(address >>> 0) ?? 0,
    fetch: (address) => memory.get(address >>> 0) ?? 0,
    write: (address, value) => memory.set(address >>> 0, value & 0xff),
  }, { deliverFaults: true });
  bytes.forEach((value, index) => memory.set(0x1000 + index, value));
  [0x00, 0x02, 0x00, 0x20].forEach((value, index) => memory.set(6 * 4 + index, value));
  cpu.eip = 0x1000;
  cpu.sp = 0x100;
  setup(cpu, memory);
  cpu.step();
  return { cpu, memory };
}

const undefinedOpcode = ({ cpu, memory }) =>
  cpu.cs === 0x2000 && cpu.eip === 0x200 &&
  (memory.get(0xfa) | (memory.get(0xfb) << 8)) === 0x1000;

test('LOCK on a read-modify-write instruction with a memory destination executes it', () => {
  for (const bytes of [
    [0xf0, 0x00, 0x07],             // ADD [bx],al
    [0xf0, 0x81, 0x37, 0x01, 0x00], // XOR word [bx],1
    [0xf0, 0x87, 0x07],             // XCHG [bx],ax
    [0xf0, 0xf6, 0x17],             // NOT byte [bx]
    [0xf0, 0xfe, 0x07],             // INC byte [bx]
    [0xf0, 0x0f, 0xab, 0x07],       // BTS [bx],ax
    [0xf0, 0x0f, 0xba, 0x2f, 0x01], // BTS word [bx],1
  ]) {
    const result = run(bytes, (cpu) => { cpu.bx = 0x300; });
    assert.equal(undefinedOpcode(result), false, bytes.join(' '));
    assert.equal(result.cpu.eip, 0x1000 + bytes.length, bytes.join(' '));
  }
});

test('LOCK raises #UD on register destinations and non-lockable instructions', () => {
  for (const bytes of [
    [0xf0, 0x00, 0xc0],             // ADD al,al (register form)
    [0xf0, 0x02, 0x07],             // ADD al,[bx] (register destination)
    [0xf0, 0x80, 0x3f, 0x01],       // CMP byte [bx],1
    [0xf0, 0x88, 0x07],             // MOV [bx],al
    [0xf0, 0xf6, 0x07, 0x01],       // TEST byte [bx],1
    [0xf0, 0xff, 0x17],             // CALL [bx]
    [0xf0, 0x0f, 0xa3, 0x07],       // BT [bx],ax
    [0xf0, 0x0f, 0xba, 0x27, 0x01], // BT word [bx],1
    [0xf0, 0xa4],                   // MOVSB
    [0xf0, 0x90],                   // NOP
  ]) {
    const result = run(bytes, (cpu) => { cpu.bx = 0x300; });
    assert.ok(undefinedOpcode(result), bytes.join(' '));
  }
});
