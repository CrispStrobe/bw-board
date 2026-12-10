// SPDX-License-Identifier: MIT
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Asm6502Error, W65C02_FORMS, parseW65C02Instruction, resolveW65C02Mode, encodeW65C02}
    from '../src/m6502-asm.js';
import {assemble6502, assembleW65C02} from '../src/m6502-assemble.js';
import {NMOS6502_OPCODES} from '../src/nmos6502.js';
import {W65C02} from '../src/w65c02.js';
import {disasm6502} from '../src/w65c02-disasm.js';

const origin = 0x4000;
// Literal byte vectors independent of both the assembler and disassembler.
// The BBR and BBS targets are -9 and +16 from the end of a three-byte instruction.
const additions = [
    ['TSB $42', 0x04, 0x42], ['TSB $1242', 0x0c, 0x42, 0x12],
    ['TRB $42', 0x14, 0x42], ['TRB $1242', 0x1c, 0x42, 0x12],
    ['INC A', 0x1a], ['DEC A', 0x3a],
    ['BIT #$42', 0x89, 0x42], ['BIT $42,X', 0x34, 0x42], ['BIT $1242,X', 0x3c, 0x42, 0x12],
    ['STZ $42', 0x64, 0x42], ['STZ $42,X', 0x74, 0x42],
    ['STZ $1242', 0x9c, 0x42, 0x12], ['STZ $1242,X', 0x9e, 0x42, 0x12],
    ['PHY', 0x5a], ['PLY', 0x7a], ['PHX', 0xda], ['PLX', 0xfa],
    ['BRA $4000', 0x80, 0xfe], ['JMP ($1242,X)', 0x7c, 0x42, 0x12],
    ['WAI', 0xcb], ['STP', 0xdb],
    ['ORA ($42)', 0x12, 0x42], ['AND ($42)', 0x32, 0x42],
    ['EOR ($42)', 0x52, 0x42], ['ADC ($42)', 0x72, 0x42],
    ['STA ($42)', 0x92, 0x42], ['LDA ($42)', 0xb2, 0x42],
    ['CMP ($42)', 0xd2, 0x42], ['SBC ($42)', 0xf2, 0x42]
];
for (const [bit, rmb, smb, bbr, bbs] of [
    [0, 0x07, 0x87, 0x0f, 0x8f], [1, 0x17, 0x97, 0x1f, 0x9f],
    [2, 0x27, 0xa7, 0x2f, 0xaf], [3, 0x37, 0xb7, 0x3f, 0xbf],
    [4, 0x47, 0xc7, 0x4f, 0xcf], [5, 0x57, 0xd7, 0x5f, 0xdf],
    [6, 0x67, 0xe7, 0x6f, 0xef], [7, 0x77, 0xf7, 0x7f, 0xff]
]) {
    additions.push([`RMB${bit} $42`, rmb, 0x42], [`SMB${bit} $42`, smb, 0x42],
        [`BBR${bit} $42,$3FFA`, bbr, 0x42, 0xf7], [`BBS${bit} $42,$4013`, bbs, 0x42, 0x10]);
}

test('all 61 WDC additions have exact bytes and disassembly and stay outside the NMOS listing', () => {
    const opcodes = Object.values(W65C02_FORMS).flatMap(Object.values);
    const expected = [...NMOS6502_OPCODES, ...additions.map(row => row[1])];
    assert.equal(additions.length, 61);
    assert.equal(new Set(expected).size, 212);
    assert.deepEqual(opcodes.sort((a, b) => a - b), expected.sort((a, b) => a - b));
    for (const [text, ...bytes] of additions) {
        const image = assembleW65C02(text, {origin});
        assert.deepEqual([...image.bytes], bytes, text);
        assert.deepEqual(disasm6502(address => bytes[address - origin], origin),
            {text, bytes, length: bytes.length}, text);
        assert.throws(() => assemble6502(text, {origin}), Asm6502Error, text);
    }
});

test('every original NMOS form still assembles identically on both targets', () => {
    assert.equal(NMOS6502_OPCODES.length, 151);
    for (const opcode of NMOS6502_OPCODES) {
        const bytes = [opcode, 0xd4, 0x83];
        const decoded = disasm6502(address => bytes[address - origin], origin);
        // BRK's signature belongs to the caller in both assembler profiles.
        const text = opcode ? decoded.text : 'BRK';
        const expected = bytes.slice(0, opcode ? decoded.length : 1);
        for (const assemble of [assemble6502, assembleW65C02]) {
            assert.deepEqual([...assemble(text, {origin}).bytes], expected, text);
        }
    }
});

test('operand splitting preserves nested BASIC expressions and distinguishes the indirect forms', () => {
    const expression = 'FNslot%(a%(1,2),ASC(","))';
    const targetExpression = 'FNdest%(x%,y%) + 2';
    const parsed = parseW65C02Instruction(`  bbs7 ${expression} , ${targetExpression} `, {line: 5, column: 4});
    assert.deepEqual(parsed, {mnemonic: 'BBS7', mode: 'zpr', expression, targetExpression, line: 5, column: 6});
    for (const [text, mode] of [
        ['lda (ptr)', 'zpi'], ['lda (ptr,x)', 'izx'], ['lda (ptr),y', 'izy'],
        ['jmp (table,x)', 'iax'], ['jmp (table)', 'ind'], ['inc a', 'acc'], ['dec A', 'acc']
    ]) assert.equal(resolveW65C02Mode(parseW65C02Instruction(text)), mode, text);
    assert.deepEqual([...assembleW65C02('JMP ($42,X)').bytes], [0x7c, 0x42, 0]);
    assert.deepEqual([...assembleW65C02('LDA ($FF)').bytes], [0xb2, 0xff]);
});

test('zpr encodes a zero-page byte and an independent signed displacement relative to PC + 3', () => {
    const instruction = parseW65C02Instruction('BBR3 flags,dest');
    const branch = (target, pc = origin, value = 0xff) =>
        [...encodeW65C02({...instruction, pc, value, target})];
    assert.deepEqual(branch(0x3f83), [0x3f, 0xff, 0x80]);
    assert.deepEqual(branch(0x4082), [0x3f, 0xff, 0x7f]);
    assert.deepEqual(branch(0x4003, origin, 0), [0x3f, 0, 0]);
    for (const target of [0x3f82, 0x4083]) assert.throws(() => branch(target), {code: 'ASM_BRANCH'});
    assert.deepEqual(branch(1, 0xfffd), [0x3f, 0xff, 1]);
    assert.deepEqual(branch(0xffff, 0), [0x3f, 0xff, 0xfc]);
    assert.throws(() => branch(1, 0xfffe), {code: 'ASM_PC'});
    for (const target of [undefined, -1, 65536, 1.5, NaN, '0']) {
        assert.throws(() => branch(target), {code: 'ASM_RANGE'});
    }
    for (const value of [-1, 256, 1.5, NaN, '0']) {
        assert.throws(() => branch(origin, origin, value), {code: 'ASM_RANGE'});
    }
});

test('two passes resolve both operands and retain symbolic widths even inside zero page', () => {
    const source = ['start: STZ end', '  BBR0 end - 1, end + 1 ; forward', 'SMB7 start+2',
        'BBS7 start+2, start', 'STZ &44', 'end: INC A', '.done STP'].join('\r\n');
    const {listing, symbols, bytes} = assembleW65C02(source, {origin: 0x40});
    assert.deepEqual([...symbols], [['start', 0x40], ['end', 0x4d], ['done', 0x4e]]);
    assert.deepEqual([...bytes], [0x9c, 0x4d, 0, 0x0f, 0x4c, 8, 0xf7, 0x42,
        0xff, 0x42, 0xf5, 0x64, 0x44, 0x1a, 0xdb]);
    assert.deepEqual(listing[1], {line: 2, column: 3, address: 0x43, mode: 'zpr',
        bytes: Uint8Array.of(0x0f, 0x4c, 8)});
});

test('invalid bit selectors, malformed operands, range and second-pass failures keep their locations', () => {
    for (const text of ['BBR8 a,b', 'RMB9 a', 'SMB0 #1', 'BBS0 a', 'BBR0 ,b', 'BBR0 a,',
        'BBS0 a,b,c', 'BBR2 a,FNbad(', 'STZ #1', 'STZ $20,Y', 'JMP ($12),Y', 'BIT ($12)', 'STP #0']) {
        assert.throws(() => parseW65C02Instruction(text, {line: 7, column: 3}), error =>
            error instanceof Asm6502Error && error.line === 7 && error.column === 3 &&
            ['ASM_MNEMONIC', 'ASM_OPERAND', 'ASM_MODE'].includes(error.code), text);
    }
    for (const [text, code] of [
        ['BBR2 unknown,here', 'ASM_UNDEFINED'], ['BBS1 $40,missing', 'ASM_UNDEFINED'],
        ['BBS3 here,here', 'ASM_RANGE'], ['LDA ($100)', 'ASM_RANGE'], ['RMB0 256', 'ASM_RANGE'],
        ['JMP ($10000,X)', 'ASM_RANGE'], ['BBR0 $01,far\n' + 'NOP\n'.repeat(128) + 'far: STP', 'ASM_BRANCH']
    ]) assert.throws(() => assembleW65C02('here: NOP\n  ' + text), {code, line: 2, column: 3}, text);
});

test('the real W65C02 executes only new forms, including both bit branch paths and a wrapping pointer', () => {
    const {entry, bytes} = assembleW65C02([
        'STZ $40', 'SMB5 $40', 'SMB3 $40', 'SMB0 $40', 'BBR0 $40,fail', 'BBS5 $40,load',
        'fail: WAI', 'load: LDA ($FF)', 'INC A', 'STA ($20)', 'RMB5 $40', 'BRA done', 'WAI', 'done: STP'
    ].join('\n'), {origin});
    const ram = new Uint8Array(65536);
    ram.set(bytes, entry);
    ram[0x40] = 0xff;
    ram[0xff] = 0x40; // high byte wraps to $00, not $0100
    ram[0x100] = 1;
    ram[0x21] = 0x30;
    const cpu = new W65C02({read: a => ram[a], write: (a, value) => { ram[a] = value; }});
    cpu.pc = entry;
    for (let i = 0; i < 12; i++) cpu.step();
    assert.equal(cpu.stopped, true);
    assert.equal(cpu.waiting, false);
    assert.equal(cpu.pc, entry + bytes.length);
    assert.equal(cpu.cycles, 52);
    assert.equal(ram[0x40], 9);
    assert.equal(ram[0x3000], 42);
});
