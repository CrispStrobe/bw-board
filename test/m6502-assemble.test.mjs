// SPDX-License-Identifier: MIT
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {assemble6502} from '../src/m6502-assemble.js';

test('assemble a loop, map source instructions and retain both branch directions', () => {
    const source = [
        '  entry: LDA #0 ; accumulate multiples of 7',
        'CPX #0', 'BEQ done', '.again CLC', 'ADC #%111', 'DEX',
        'BNE again', 'done: STA entry + 31', 'RTS'
    ].join('\r\n');
    const {bytes, symbols, listing, entry} = assemble6502(source);
    assert.equal(entry, 0x2000);
    assert.equal(symbols.get('again'), 0x2006);
    assert.equal(symbols.get('done'), 0x200c);
    assert.deepEqual([...bytes], [
        0xa9, 0, 0xe0, 0, 0xf0, 6, 0x18, 0x69, 7, 0xca, 0xd0, 0xfa, 0x8d, 31, 32, 0x60
    ]);
    assert.deepEqual(listing[0], {
        line: 1, column: 10, address: 0x2000, mode: 'imm', bytes: Uint8Array.of(0xa9, 0)
    });
    assert.equal(listing[7].column, 7);
    assert.equal(listing.length, 9);
});

test('symbolic widths stay stable in zero page, while literals use the shortest form', () => {
    const {bytes, symbols} = assemble6502(
        'start: LDA end\nSTA start,X\nLDA $10\nLDA &11\nend: RTS', {origin: 0});
    assert.equal(symbols.get('end'), 10);
    assert.deepEqual([...bytes], [0xad, 10, 0, 0x9d, 0, 0, 0xa5, 16, 0xa5, 17, 0x60]);
});

test('report duplicate and missing labels, invalid expressions, addresses and branches', () => {
    assert.throws(() => assemble6502('start:\n  start: NOP'), {code: 'ASM_DUPLICATE', line: 2, column: 3});
    assert.throws(() => assemble6502('\n  BNE lost'), {code: 'ASM_UNDEFINED', line: 2, column: 3});
    assert.throws(() => assemble6502('INC A'), {code: 'ASM_MODE'});
    assert.throws(() => assemble6502('JMP start()'), {code: 'ASM_OPERAND'});
    assert.throws(() => assemble6502('LDA #&100'), {code: 'ASM_RANGE'});
    assert.throws(() => assemble6502('LDA #1', {origin: -1}), {code: 'ASM_PC'});
    assert.throws(() => assemble6502('RTS\npast:', {origin: 65535}), {code: 'ASM_PC', line: 2});
    assert.throws(() => assemble6502('BEQ far\n' + 'NOP\n'.repeat(128) + 'far: RTS'),
        {code: 'ASM_BRANCH', line: 1});
});
