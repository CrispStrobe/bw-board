// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {AceKimMachine} from '../src/ace-kim-machine.js';

test('ACE KIM delivers both serial and keypad interrupts to the CPU', () => {
    const bios = new Uint8Array(0x8000);
    const monitor = new Uint8Array(0x2000);
    // Enable receive and keypad IRQs, unmask CPU interrupts, then spin.
    monitor.set([0xa9, 0x09, 0x8d, 0x02, 0x90, 0xa9, 0x37, 0x8d, 0x01, 0xc0, 0x58, 0x80, 0xfe]);
    // Service the keypad first if CA1 is set, otherwise read the ACIA byte.
    monitor.set([
        0xad, 0x01, 0xc0, 0x10, 0x07,
        0xad, 0x00, 0xc0, 0x8d, 0x01, 0x08, 0x40,
        0xad, 0x00, 0x90, 0x8d, 0x00, 0x08, 0x40
    ], 0x100);
    monitor.set([0x00, 0xe0, 0x00, 0xe1], 0x1ffc);

    const machine = new AceKimMachine({bios, monitor});
    machine.run(20);
    machine.serial.rxPush(0x42);
    assert.equal(machine.serial.irqAsserted, true);
    machine.run(32);
    assert.equal(machine.ram[0x0800], 0x42);
    assert.equal(machine.serial.irqAsserted, false);

    machine.pressKey(0x13);
    machine.serial.rxPush(0x36);
    machine.run(32);
    assert.equal(machine.ram[0x0801] & 0x1f, 0x13);
    assert.equal(machine.ram[0x0800], 0x36);
    assert.equal(machine.keyPending, false);
    assert.equal(machine.serial.irqAsserted, false);
});
