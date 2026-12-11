// SPDX-License-Identifier: MIT
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {disasm6502} from '../src/w65c02-disasm.js';
import {NMOS6502, NMOS6502_OPCODES} from '../src/nmos6502.js';
import {W65C02} from '../src/w65c02.js';

test('disassemble and execute the four implied index increments and decrements', () => {
    for (const [opcode, mnemonic, register, expected] of [
        [0x88, 'DEY', 'y', 4], [0xc8, 'INY', 'y', 6],
        [0xca, 'DEX', 'x', 4], [0xe8, 'INX', 'x', 6]
    ]) {
        const read = addr => addr === 0x2000 ? opcode : 0;
        const instruction = disasm6502(read, 0x2000);
        assert.equal(instruction.text, mnemonic);
        assert.equal(instruction.length, 1);
        for (const CPU of [NMOS6502, W65C02]) {
            const cpu = new CPU({read, write() { assert.fail('Unexpected write'); }});
            cpu.pc = 0x2000;
            cpu[register] = 5;
            cpu.step();
            assert.equal(cpu[register], expected);
            assert.equal(cpu.pc, 0x2001);
        }
    }
});

test('only $EA disassembles as NOP among documented NMOS opcodes', () => {
    const nops = NMOS6502_OPCODES.filter(op =>
        disasm6502(addr => addr === 0 ? op : 0, 0).text === 'NOP');
    assert.deepEqual(nops, [0xea]);
});
