// SPDX-License-Identifier: MIT
import Z80 from '../src/z80.js';

function expect(label, actual, expected) {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        throw new Error(label + ': expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual));
    }
}

const ram = new Uint8Array(0x10000);
ram.set([
    0x31, 0x00, 0x90,       // LD SP,$9000
    0x21, 0x00, 0x40,       // LD HL,$4000
    0x11, 0x00, 0x41,       // LD DE,$4100
    0x01, 0x02, 0x00,       // LD BC,2
    0xed, 0xb0,             // LDIR
    0xdd, 0x21, 0x00, 0x41, // LD IX,$4100
    0xdd, 0x7e, 0x01,       // LD A,(IX+1)
    0xcd, 0x30, 0x00,       // CALL $0030
    0xd3, 0x10,             // OUT ($10),A
    0xdb, 0x11,             // IN A,($11)
    0x32, 0x00, 0x42,       // LD ($4200),A
    0xfb,                   // EI
    0x00                    // NOP
]);
ram.set([0xc6, 0x01, 0xc9], 0x0030); // ADD A,1 and RET.
ram.set([0x12, 0x34], 0x4000);

const bus = [];
const cpu = new Z80({
    read(address) {
        bus.push(['read', address, ram[address]]);
        return ram[address];
    },
    write(address, value) {
        bus.push(['write', address, value]);
        ram[address] = value;
    },
    in(port) {
        bus.push(['in', port, 0x5a]);
        return 0x5a;
    },
    out(port, value) {
        bus.push(['out', port, value]);
    }
});
const expectedCycles = [10, 10, 10, 10, 21, 16, 14, 19, 17, 7, 10, 11, 11, 13, 4, 4];
const instructionCycles = expectedCycles.map(() => cpu.step());
expect('instruction cycles', instructionCycles, expectedCycles);
const registers = {
    pc: cpu.pc, sp: cpu.sp, a: cpu.a, f: cpu.f, bc: cpu.bc, de: cpu.de, hl: cpu.hl,
    ix: cpu.ix, r: cpu.r, iff1: cpu.iff1, iff2: cpu.iff2, eiLatch: cpu.eiLatch, cycles: cpu.cycles
};
expect('final registers', registers, {
    pc: 0x0021, sp: 0x9000, a: 0x5a, f: 0x20, bc: 0, de: 0x4102, hl: 0x4002,
    ix: 0x4100, r: 20, iff1: 1, iff2: 1, eiLatch: 0, cycles: 187
});
const output = [ram[0x4100], ram[0x4101], ram[0x4200]];
expect('program output', output, [0x12, 0x34, 0x5a]);
expect('data and port access order', bus.filter(entry => entry[1] >= 0x4000 || entry[0] === 'in' || entry[0] === 'out'), [
    ['read', 0x4000, 0x12], ['write', 0x4100, 0x12],
    ['read', 0x4001, 0x34], ['write', 0x4101, 0x34],
    ['read', 0x4101, 0x34],
    ['write', 0x8fff, 0], ['write', 0x8ffe, 0x18],
    ['read', 0x8ffe, 0x18], ['read', 0x8fff, 0],
    ['out', 0x3510, 0x35], ['in', 0x3511, 0x5a],
    ['write', 0x4200, 0x5a]
]);

console.log(JSON.stringify({model: 'z80', registers, output, instructionCycles, bus}));
