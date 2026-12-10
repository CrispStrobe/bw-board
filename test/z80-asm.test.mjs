// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {AsmZ80Error, Z80_FORMS, parseZ80Instruction, encodeZ80} from '../src/z80-asm.js';
import {assembleZ80} from '../src/z80-assemble.js';
import {disasmZ80} from '../src/z80-disasm.js';
import {Z80} from '../src/z80.js';

const bytes = (source, origin) => [...assembleZ80(source, {origin}).bytes];
const fails = (source, code, origin) => assert.throws(() => assembleZ80(source, {origin}),
    error => error instanceof AsmZ80Error && error.code === code, source + ' should report ' + code);

// Start from opcode pages, without consulting the assembler's form table.
// Exclude duplicate/ignored prefixes, ED aliases, SLL and index halves.
// Feed the debugger's independent disassembly to the source frontend.
test('all 696 documented encodings round-trip through the existing Z80 disassembler', () => {
    const ed = [
        0x40, 0x41, 0x42, 0x43, 0x44, 0x45, 0x46, 0x47,
        0x48, 0x49, 0x4a, 0x4b, 0x4d, 0x4f, 0x50, 0x51,
        0x52, 0x53, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x5b,
        0x5e, 0x5f, 0x60, 0x61, 0x62, 0x67, 0x68, 0x69,
        0x6a, 0x6f, 0x72, 0x73, 0x78, 0x79, 0x7a, 0x7b,
        0xa0, 0xa1, 0xa2, 0xa3, 0xa8, 0xa9, 0xaa, 0xab,
        0xb0, 0xb1, 0xb2, 0xb3, 0xb8, 0xb9, 0xba, 0xbb
    ];
    const index = [
        0x09, 0x19, 0x21, 0x22, 0x23, 0x29, 0x2a, 0x2b,
        0x34, 0x35, 0x36, 0x39, 0x46, 0x4e, 0x56, 0x5e,
        0x66, 0x6e, 0x70, 0x71, 0x72, 0x73, 0x74, 0x75,
        0x77, 0x7e, 0x86, 0x8e, 0x96, 0x9e, 0xa6, 0xae,
        0xb6, 0xbe, 0xe1, 0xe3, 0xe5, 0xe9, 0xf9
    ];
    const all = Array.from({length: 256}, (_, i) => i);
    const main = all.filter(op => ![0xcb, 0xdd, 0xed, 0xfd].includes(op));
    const cb = all.filter(op => op < 0x30 || op >= 0x38);
    const vectors = [
        ...main.map(op => [op]),
        ...cb.map(op => [0xcb, op]),
        ...ed.map(op => [0xed, op])
    ];
    for (const prefix of [0xdd, 0xfd]) {
        for (const op of index) vectors.push([prefix, op]);
        for (const op of cb) if ((op & 7) === 6) vectors.push([prefix, 0xcb, 0x80, op]);
    }
    const seen = new Set();
    for (const vector of vectors) {
        const sample = [...vector, 0xa5, 0x34];
        const decoded = disasmZ80(address => sample[address - 0x4000], 0x4000);
        const expected = sample.slice(0, decoded.length);
        assert.deepEqual(bytes(decoded.text, 0x4000), expected, decoded.text);
        seen.add(expected.join(','));
    }
    assert.equal(seen.size, 696);
    const templates = Object.values(Z80_FORMS).flatMap(Object.values);
    assert.equal(templates.length, 477);
    assert.equal(templates.reduce((sum, {bytes}) => sum + (bytes.find(Array.isArray)?.length ?? 1), 0), 696);
    assert.throws(() => { Z80_FORMS.BIT['bit,(IX+d)'].bytes[3][0] = 1; }, TypeError);
});

test('literal bytes cover each opcode page, port syntax, H/L and alternate AF', () => {
    const vectors = [
        ['LD (HL),&a5', [0x36, 0xa5]],
        ['LD (&1234),HL', [0x22, 0x34, 0x12]],
        ['LD HL,($1234)', [0x2a, 0x34, 0x12]],
        ["EX AF,AF'", [0x08]],
        ['RST &38', [0xff]],
        ['OUT (%10100101),A', [0xd3, 0xa5]],
        ['IN C,(C)', [0xed, 0x48]],
        ['SRA (HL)', [0xcb, 0x2e]],
        ['SET 6,A', [0xcb, 0xf7]],
        ['ADC HL,DE', [0xed, 0x5a]],
        ['LD SP,(&1234)', [0xed, 0x7b, 0x34, 0x12]],
        ['OTDR', [0xed, 0xbb]],
        ['IM 0', [0xed, 0x46]], ['IM 1', [0xed, 0x56]], ['IM 2', [0xed, 0x5e]],
        ['LD IX,&1234', [0xdd, 0x21, 0x34, 0x12]],
        ['LD H,(IX-128)', [0xdd, 0x66, 0x80]],
        ['LD (IY + 127),L', [0xfd, 0x75, 0x7f]],
        ['LD (IX),$a5', [0xdd, 0x36, 0, 0xa5]],
        ['JP (IY)', [0xfd, 0xe9]],
        ['BIT 3,(IX-7)', [0xdd, 0xcb, 0xf9, 0x5e]],
        ['RES 7,(IY+5)', [0xfd, 0xcb, 5, 0xbe]],
        ['SRL (IY-1)', [0xfd, 0xcb, 0xff, 0x3e]]
    ];
    for (const [source, expected] of vectors) assert.deepEqual(bytes(source), expected, source);
});

test('language frontends retain both expressions and can re-encode without parsing again', () => {
    const store = parseZ80Instruction('  ld (ix - FNd%(a%, b%)), FNv%("a,""b",i%)', {line: 8, column: 3});
    assert.deepEqual(store, {line: 8, column: 5, mnemonic: 'LD', mode: '(IX+d),n',
        expressions: ['-FNd%(a%, b%)', 'FNv%("a,""b",i%)'], size: 4});
    assert.deepEqual([...encodeZ80({...store, values: [-7, 0x42]})], [0xdd, 0x36, 0xf9, 0x42]);
    assert.deepEqual([...encodeZ80({...store, values: [3, 0x24]})], [0xdd, 0x36, 3, 0x24]);
    const bit = parseZ80Instruction('bit bits%(a%,b%),(iy + offset%)');
    assert.deepEqual(bit.expressions, ['bits%(a%,b%)', 'offset%']);
    assert.deepEqual([...encodeZ80({...bit, values: [2, 0]})], [0xfd, 0xcb, 0, 0x56]);
    assert.deepEqual(parseZ80Instruction('LD HL,table%').expressions, ['table%']);
    assert.deepEqual(parseZ80Instruction('LD B,n%').expressions, ['n%']);
    assert.deepEqual(parseZ80Instruction('LD A,(base% + FNoff%(a%,b%))').expressions, ['base% + FNoff%(a%,b%)']);
    assert.throws(() => encodeZ80({...store, values: [0]}), {code: 'ASM_OPERAND', line: 8, column: 5});
    assert.throws(() => encodeZ80({...store, values: [1.5, 0]}), {code: 'ASM_RANGE'});
    assert.throws(() => encodeZ80({...store, values: [0, NaN]}), {code: 'ASM_RANGE'});
    assert.throws(() => encodeZ80({...store, values: [0, 0], pc: 0xfffd}), {code: 'ASM_PC'});
    assert.throws(() => encodeZ80({mnemonic: 'constructor', mode: ''}), {code: 'ASM_MNEMONIC'});
    assert.throws(() => encodeZ80({mnemonic: 'LD', mode: '__proto__'}), {code: 'ASM_MODE'});
});

test('two passes preserve locations, branch destinations and label arithmetic', () => {
    const source = '  start: JR Z,done ; skip\r\n  .loop   LD IX,done+1\nDJNZ loop\rdone: CALL start\nRET';
    const {entry, listing, symbols, bytes: image} = assembleZ80(source, {origin: 0x1234});
    assert.equal(entry, 0x1234);
    assert.deepEqual([...symbols], [['start', 0x1234], ['loop', 0x1236], ['done', 0x123c]]);
    assert.deepEqual([...image], [0x28, 6, 0xdd, 0x21, 0x3d, 0x12, 0x10, 0xfa, 0xcd, 0x34, 0x12, 0xc9]);
    assert.deepEqual(listing.map(({line, column, address}) => [line, column, address]), [
        [1, 10, 0x1234], [2, 11, 0x1236], [3, 1, 0x123a], [4, 7, 0x123c], [5, 1, 0x123f]
    ]);
    assert.deepEqual(listing.flatMap(row => [...row.bytes]), [...image]);
    assert.deepEqual(bytes('LD (IY+small-4),small+1\nsmall: RET', 0), [0xfd, 0x36, 0, 5, 0xc9]);
    assert.deepEqual(bytes('BIT bitNo,(IX+1)\nbitNo: RET', 0), [0xdd, 0xcb, 1, 0x66, 0xc9]);
    assert.throws(() => assembleZ80('NOP\n  .foo   JP missing'), {line: 2, column: 10, code: 'ASM_UNDEFINED'});
    assert.throws(() => assembleZ80('NOP\n  .foo   fake A'), {line: 2, column: 10, code: 'ASM_MNEMONIC'});
});

test('branch limits and the address-space edge are checked independently', () => {
    assert.deepEqual(bytes('JR $1f82'), [0x18, 0x80]);
    assert.deepEqual(bytes('DJNZ $2081'), [0x10, 0x7f]);
    fails('JR C,$1f81', 'ASM_BRANCH');
    fails('DJNZ $2082', 'ASM_BRANCH');
    assert.deepEqual(bytes('JR 0', 0xfffe), [0x18, 0]);
    assert.deepEqual(bytes('JR $ffff', 0), [0x18, 0xfd]);
    assert.deepEqual(bytes('RST 0', 0xffff), [0xc7]);
    fails('JR 0', 'ASM_PC', 0xffff);
    fails('NOP\n.end', 'ASM_PC', 0xffff);
    for (const invalid of [65536, -1, 0.1, Infinity]) fails('NOP', 'ASM_PC', invalid);
});

test('reject unsupported Z80 forms, bad operand syntax, unresolved symbols and truncation', () => {
    for (const source of ['SLL B', 'SLI A', 'MUL D,E', 'NONI', 'DB 1']) fails(source, 'ASM_MNEMONIC');
    for (const source of [
        'LD (HL),(HL)', 'LD (IX+1),(IY-1)', 'LD IXH,A', 'LD A,IYL', 'LD H,(C)', 'LD A,(SP)',
        'LD BC,HL', 'LD (nn),B', 'LD (BC),B', 'LD A,(HL+2)', 'ADD IX,IY', 'INC IXL', 'IN (C)',
        'OUT (C),0', 'JP (IX+0)', 'JP (1234)', 'JR PO,100', 'PUSH SP', 'RET 1', 'RST A',
        'RLC (IX+1),B', 'BIT 3,(IY+2),C', 'RES 2,(IX),A', 'IM', 'EX AF,AF', 'CALL NZ', 'LD A'
    ]) fails(source, 'ASM_MODE');
    for (const source of [
        'LD A,', 'LD A,,1', 'LD A,()', 'LD A,1)', 'LD A,(IX+)', 'LD A,(IY - )',
        'LD A,(IX+1', 'LD A,"abc', 'LD A,#1', 'LD A,1+2+3', 'LD A,12junk', 'IX: RET'
    ]) fails(source, 'ASM_OPERAND');
    for (const source of [
        'LD A,256', 'LD A,-1', 'LD HL,65536', 'BIT 8,A', 'RES -1,B', 'RST 7', 'RST 64', 'IM 3',
        'INC (IX-129)', 'SET 1,(IY+128)', 'LD (IX-128),256', 'IN A,(256)', 'JR 65536',
        'LD HL,9007199254740992-9007199254740992'
    ]) fails(source, 'ASM_RANGE');
    for (const source of [
        'JP missing', 'DJNZ missing', 'LD B,(IX+missing)', 'LD (IY-2),missing', 'BIT missing,A', 'Loop: JR loop'
    ]) fails(source, 'ASM_UNDEFINED');
    fails('loop: NOP\n.loop RET', 'ASM_DUPLICATE');
});

// Flat RAM, with a real return address at $FFFC. The CPU performs the RET.
// This fixture deliberately has no BBC BASIC parser or system-call hooks.
function execute(source, expected) {
    const {bytes: image, entry} = assembleZ80(source);
    if (expected) assert.deepEqual([...image], expected);
    const ram = new Uint8Array(65536);
    ram.set(image, entry);
    ram.set([0x34, 0x12], 0xfffc);
    const cpu = new Z80({read: address => ram[address], write: (address, value) => { ram[address] = value; }});
    cpu.sp = 0xfffc;
    cpu.pc = entry;
    for (let i = 0; i < 1000 && cpu.pc !== 0x1234; i++) cpu.step();
    assert.equal(cpu.pc, 0x1234);
    assert.equal(cpu.sp, 0xfffe);
    return {cpu, ram};
}

test('BBCZ80 multiply and table bodies run with both edited operands on the board CPU', () => {
    for (const n of [6, 9]) {
        const {cpu} = execute(`LD B,${n}
            LD HL,0
            LD DE,7
            .again ADD HL,DE
            DJNZ again
            EXX
            LD HL,0
            RET`, [6, n, 0x21, 0, 0, 0x11, 7, 0, 0x19, 0x10, 0xfd, 0xd9, 0x21, 0, 0, 0xc9]);
        assert.equal(cpu.hl_, 7 * n);
        assert.equal(cpu.hl, 0);
        const {ram} = execute(`LD HL,&3000
            LD B,8
            XOR A
            .again ADD A,${n}
            LD (HL),A
            INC HL
            DJNZ again
            RET`, [0x21, 0, 0x30, 6, 8, 0xaf, 0xc6, n, 0x77, 0x23, 0x10, 0xfa, 0xc9]);
        assert.deepEqual([...ram.slice(0x3000, 0x3008)], Array.from({length: 8}, (_, i) => n * (i + 1)));
    }
});

test('all seven opcode pages cooperate in one executing subroutine', () => {
    const {cpu, ram} = execute(`
        LD IX,&3080
        LD IY,&2f81
        LD (IX-128),21
        SLA (IY+127)
        BIT 1,(IX-128)
        JR NZ,copy
        RET
    copy: LD HL,&3000
        LD DE,&3100
        LD BC,1
        LDIR
        LD A,(&3100)
        BIT 5,A
        RET`);
    assert.equal(cpu.a, 42);
    assert.equal(cpu.f & 0x40, 0);
    assert.equal(ram[0x3000], 42);
    assert.equal(ram[0x3100], 42);
});
