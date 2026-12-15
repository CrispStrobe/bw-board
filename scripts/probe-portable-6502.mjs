// SPDX-License-Identifier: MIT
import W65C02 from '../src/w65c02.js';
import {NMOS6502} from '../src/nmos6502.js';

function expect(label, actual, expected) {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        throw new Error(label + ': expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual));
    }
}

function runFixture(Cpu, model, nmos) {
    const ram = new Uint8Array(0x10000);
    // CLI; LDX #1; LDA $02FF,X; INC $10; JSR $0240; STA $4000.
    ram.set([0x58, 0xa2, 0x01, 0xbd, 0xff, 0x02, 0xe6, 0x10,
        0x20, 0x40, 0x02, 0x8d, 0x00, 0x40], 0x0200);
    ram.set([0x18, 0x69, 0x07, 0x60], 0x0240); // CLC; ADC #7; RTS.
    ram.set([0xe6, 0x11, 0x40], 0x0250); // INC $11; RTI.
    ram.set([0x00, 0x02, 0x50, 0x02], 0xfffc);
    ram[0x0300] = 0x30;

    const bus = [];
    const cpu = new Cpu({
        read(address) {
            bus.push(['read', address, ram[address]]);
            return ram[address];
        },
        dummyRead(address) {
            bus.push(['dummy', address, ram[address]]);
            return ram[address];
        },
        write(address, value) {
            bus.push(['write', address, value]);
            ram[address] = value;
        }
    });
    cpu.reset();
    expect(model + ' reset vector', cpu.pc, 0x0200);
    expect(model + ' masks IRQ after reset', cpu.irq(), false);

    const mainCycles = [];
    for (let instruction = 0; instruction < 9; instruction++) mainCycles.push(cpu.step());
    expect(model + ' main instruction cycles', mainCycles, [2, 2, 5, 5, 6, 2, 2, 6, 4]);
    expect(model + ' reached the end of the program', cpu.pc, 0x020e);
    expect(model + ' accepts IRQ after CLI', cpu.irq(), true);
    expect(model + ' IRQ vector', cpu.pc, 0x0250);
    expect(model + ' handler instruction cycles', [cpu.step(), cpu.step()], [5, 6]);

    const registers = [cpu.pc, cpu.a, cpu.x, cpu.y, cpu.s, cpu.p, cpu.cycles];
    const output = [ram[0x4000], ram[0x0010], ram[0x0011]];
    expect(model + ' final registers', registers, [0x020e, 0x37, 1, 0, nmos ? 0xfa : 0xfd, 0x20, 59]);
    expect(model + ' program output', output, [0x37, 1, 1]);
    expect(model + ' page-cross bus access', bus.filter(entry => entry[1] === 0x0300 ||
        (entry[0] === 'dummy' && entry[1] === 0x0200)), nmos ?
        [['dummy', 0x0200, 0x58], ['read', 0x0300, 0x30]] : [['read', 0x0300, 0x30]]);
    expect(model + ' read-modify-write bus order', bus.filter(entry => entry[1] === 0x0010),
        nmos ? [['read', 0x0010, 0], ['write', 0x0010, 0], ['write', 0x0010, 1]] :
            [['read', 0x0010, 0], ['write', 0x0010, 1]]);
    return {model, registers, output, mainCycles, bus};
}

console.log(JSON.stringify([
    runFixture(W65C02, 'w65c02', false),
    runFixture(NMOS6502, 'nmos6502', true)
]));
