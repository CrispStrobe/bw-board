// SPDX-License-Identifier: MIT
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {disasm6502} from '../src/w65c02-disasm.js';
import {NMOS6502, NMOS6502_OPCODES} from '../src/nmos6502.js';
import {
    NMOS6502_FORMS, parse6502Instruction, resolve6502Mode, encode6502, Asm6502Error
} from '../src/m6502-asm.js';

const encode = (text, value, pc) => [...encode6502({...parse6502Instruction(text), value, pc})];

test('all 151 NMOS opcodes round-trip through independent CPU and disassembler tables', () => {
    const all = Object.values(NMOS6502_FORMS).flatMap(Object.values);
    assert.equal(all.length, 151);
    assert.deepEqual(all.sort((a, b) => a - b), NMOS6502_OPCODES);
    const pc = 0x2000;
    for (const op of NMOS6502_OPCODES) {
        const memory = [op, 0xd4, 0x83];
        const decoded = disasm6502(a => memory[a - pc], pc);
        // The CPU skips a signature byte on BRK. It is encoded by the
        // caller as data, so the bare instruction has just one byte.
        if (op === 0) {
            assert.equal(decoded.text, 'BRK #$D4');
            assert.deepEqual(encode('BRK'), [0]);
            continue;
        }
        const instruction = parse6502Instruction(decoded.text);
        const value = instruction.expression ? parseInt(instruction.expression.slice(1), 16) : undefined;
        const actual = encode6502({...instruction, value, pc});
        assert.equal(actual.length, decoded.length, decoded.text);
        assert.deepEqual([...actual], memory.slice(0, decoded.length), decoded.text);
    }
});

test('the instruction codec keeps nested BASIC expressions intact', () => {
    const expr = 'FNbase%(x%,a%(2,3)) + ASC(",")';
    assert.deepEqual(parse6502Instruction('  lda  ' + expr + ', x ', {line: 7, column: 3}), {
        mnemonic: 'LDA', mode: 'memx', expression: expr, line: 7, column: 5
    });
    assert.equal(parse6502Instruction('adc #(n% + 2) AND 255').expression, '(n% + 2) AND 255');
    assert.equal(parse6502Instruction('sta (FNptr%(a,b),X)').expression, 'FNptr%(a,b)');
    assert.equal(parse6502Instruction('lda (a+b)*2 + (c),Y').mode, 'memy');
    assert.equal(parse6502Instruction('lda (ptr% + 1),Y').mode, 'izy');
    assert.deepEqual(encode('ror'), [0x6a]);
    assert.deepEqual(encode('rol a'), [0x2a]);
    assert.deepEqual(encode('jmp (ptr)', 0x1234), [0x6c, 0x34, 0x12]);
});

test('select a legal page width and allow layout to retain the long form', () => {
    const lda = parse6502Instruction('LDA addr');
    assert.equal(resolve6502Mode(lda), 'abs');
    assert.equal(resolve6502Mode({...lda, value: 255}), 'zp');
    assert.deepEqual([...encode6502({...lda, mode: 'abs', value: 255})], [0xad, 255, 0]);
    assert.deepEqual(encode('LDA addr', 255), [0xa5, 255]);
    assert.deepEqual(encode('LDA addr', 256), [0xad, 0, 1]);
    assert.deepEqual(encode('LDX addr,Y', 255), [0xb6, 255]);
    assert.deepEqual(encode('LDX addr,Y', 256), [0xbe, 0, 1]);
    assert.deepEqual(encode('STA addr,Y', 1), [0x99, 1, 0]);
    assert.deepEqual(encode('JSR addr', 0), [0x20, 0, 0]);
    assert.deepEqual(encode('STX addr,Y', 255), [0x96, 255]);
    assert.throws(() => encode('STX addr,Y', 256), {code: 'ASM_RANGE'});
    assert.throws(() => encode('LDA (ptr),Y', 256), {code: 'ASM_RANGE'});
    assert.throws(() => encode('LDA (ptr,X)', 256), {code: 'ASM_RANGE'});
});

test('relative offsets are measured from the next instruction, with 16-bit wrap', () => {
    const branch = offset => encode('BNE destination', 0x2002 + offset, 0x2000);
    assert.deepEqual(branch(-128), [0xd0, 0x80]);
    assert.deepEqual(branch(127), [0xd0, 0x7f]);
    assert.throws(() => branch(-129), {code: 'ASM_BRANCH'});
    assert.throws(() => branch(128), {code: 'ASM_BRANCH'});
    assert.deepEqual(encode('BEQ target', 1, 0xfffe), [0xf0, 1]);
    assert.deepEqual(encode('BEQ target', 0xffff, 0), [0xf0, 0xfd]);
    assert.throws(() => encode('BEQ target', 0, 0xffff), {code: 'ASM_PC'});
    assert.throws(() => encode('LDA addr', 256, 0xfffe), {code: 'ASM_PC'});
    assert.deepEqual(encode('RTS', undefined, 0xffff), [0x60]);
});

test('located errors reject invalid syntax, unsupported CMOS forms and truncation', () => {
    for (const text of [
        'BRA target', 'STZ addr', 'PHX', 'INC A,X,Y', 'BIT #1', 'LDA (ptr)',
        'JMP (ptr,X)', 'STA #42', 'RTS extra', 'ASL #1', 'LDX', 'LDA #',
        'LDA ,X', 'LDA a,Z', 'LDA (a,Y)', 'LDA (a,X),Y', 'LDA (a', 'LDA a)',
        'LDA #1,X', 'LDA #ASC("x)', 'LDA ()'
    ]) {
        assert.throws(() => parse6502Instruction(text, {line: 12, column: 9}), error =>
            error instanceof Asm6502Error && error.line === 12 && error.column === 9 &&
            ['ASM_MODE', 'ASM_OPERAND', 'ASM_MNEMONIC'].includes(error.code), text);
    }
    for (const value of [undefined, -1, 256, NaN, Infinity, 3.5, '0']) {
        assert.throws(() => encode('LDY #n%', value), {code: 'ASM_RANGE'});
    }
    assert.throws(() => encode('JSR dest', 65536), {code: 'ASM_RANGE'});
    assert.throws(() => encode('NOP', 0), {code: 'ASM_OPERAND'});
    assert.throws(() => encode6502({mnemonic: 'LDA', mode: 'constructor', value: 0}), {code: 'ASM_MODE'});
});

test('execute a loop encoded from mixed addressing forms on NMOS6502', () => {
    const ram = new Uint8Array(65536);
    let pc = 0x2000;
    for (const [text, value] of [
        ['LDX #6', 6], ['LDA #0', 0], ['CLC'], ['ADC #7', 7], ['DEX'],
        ['BNE again', 0x2004], ['STA output', 0x2020]
    ]) {
        const bytes = encode(text, value, pc);
        ram.set(bytes, pc);
        pc += bytes.length;
    }
    const cpu = new NMOS6502({read: a => ram[a], write: (a, v) => { ram[a] = v; }});
    cpu.pc = 0x2000;
    for (let step = 0; step < 27; step++) cpu.step();
    assert.equal(cpu.pc, pc);
    assert.equal(ram[0x2020], 42);
});
