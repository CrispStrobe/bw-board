import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createZ80Adapter} from '../src/z80-adapter.js';

const BDOS = 0xfe00;

function bootCom (bytes) {
    const adapter = createZ80Adapter({cpm: {com: Uint8Array.from(bytes)}});
    adapter.attachBoard({});
    let output = '';
    adapter.onSerial(byte => { output += String.fromCharCode(byte); });
    return {
        adapter,
        advance: () => adapter.advanceNs(1_000_000),
        type: text => {
            for (const char of text) adapter.sendSerial(char.charCodeAt(0));
        },
        output: () => output
    };
}

test('CP/M resumes the same buffered call and keeps characters across serial input fragments', () => {
    const buffer = 0x0110;
    const {adapter, advance, type, output} = bootCom([
        0x11, 0x10, 0x01, // LD DE,0110h
        0x0e, 10,         // LD C,10 (read console buffer)
        0xcd, 5, 0,       // CALL 5
        0xcd, 5, 0,       // CALL 5 again using the same buffer
        0x0e, 0,          // LD C,0 (exit)
        0xcd, 5, 0,       // CALL 5
        8, 0              // capacity, then returned length
    ]);
    const {cpu, mem} = adapter.machine;
    const initialSp = cpu.sp;
    advance();
    for (const [fragment, echo] of [['H', 'H'], ['I', 'HI']]) {
        type(fragment);
        advance();
        assert.equal(cpu.pc, BDOS);
        assert.equal(cpu.sp, initialSp - 2);
        assert.equal(mem[buffer + 1], 0);
        assert.equal(output(), echo);
        assert.equal(adapter.exited(), false);
    }
    type('\r');
    advance();
    assert.deepEqual([...mem.subarray(buffer + 1, buffer + 4)], [2, 72, 73]);
    assert.equal(output(), 'HI\r\n');
    assert.equal(cpu.sp, initialSp - 2);
    assert.equal(adapter.exited(), false);

    type('Q\r');
    advance();
    assert.equal(adapter.exited(), true);
    assert.equal(cpu.sp, initialSp);
    assert.deepEqual([...mem.subarray(buffer + 1, buffer + 3)], [1, 81]);
    assert.equal(output(), 'HI\r\nQ\r\n');
});

for (const fn of [1, 6]) {
    test(`CP/M function ${fn} leaves a dry blocking call on the stack until input arrives`, () => {
        const {adapter, advance, type, output} = bootCom([
            0x1e, 0xfd,    // LD E,0FDh (blocking direct input for function 6)
            0x0e, fn,      // LD C,fn
            0xcd, 5, 0,    // CALL 5
            0x5f,          // LD E,A
            0x0e, 2,       // LD C,2 (console output)
            0xcd, 5, 0,    // CALL 5
            0x0e, 0,       // LD C,0 (exit)
            0xcd, 5, 0     // CALL 5
        ]);
        const {cpu} = adapter.machine;
        const initialSp = cpu.sp;
        advance();
        assert.equal(cpu.pc, BDOS);
        assert.equal(cpu.sp, initialSp - 2);
        assert.equal(output(), '');

        type('Q');
        advance();
        assert.equal(output(), 'Q');
        assert.equal(cpu.sp, initialSp);
        assert.equal(adapter.exited(), true);
    });
}
