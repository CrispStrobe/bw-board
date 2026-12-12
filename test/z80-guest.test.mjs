// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {assembleZ80} from '../src/z80-assemble.js';
import {createZ80Call, Z80CallError} from '../src/z80-guest.js';

function guest(source, options = {}) {
    const memory = options.memory ?? new Uint8Array(65536);
    const pc = options.pc ?? 0x2000;
    const bytes = typeof source === 'string' ? assembleZ80(source, {origin: pc}).bytes : source;
    memory.set(bytes, pc);
    const executable = [[pc, pc + bytes.length]];
    return {memory, call: createZ80Call({memory, pc, executable, ...options})};
}

function fault(fn, code, pc, steps) {
    assert.throws(fn, error => error instanceof Z80CallError && error.code === code &&
        (pc === undefined || error.pc === pc) && (steps === undefined || error.steps === steps), 'expected ' + code);
}

test('BBCZ80 multiply steps into the body and returns to the caller at 190 T-states', () => {
    for (const n of [6, 9]) {
        const {call} = guest(`LD B,${n}
            LD HL,0
            LD DE,7
            .again ADD HL,DE
            DJNZ again
            EXX
            LD HL,0
            RET`);
        const first = call.step();
        assert.equal(first.before.pc, 0x2000);
        assert.equal(first.before.sp, 0xfffc);
        assert.equal(first.before.result, null);
        assert.equal(first.after.b, n);
        assert.equal(first.after.cycles, 7);
        assert.equal(first.after.steps, 1);
        const trace = [];
        const result = call.run(event => trace.push(event));
        assert.equal(result.done, true);
        assert.equal(result.hl, 0);
        assert.equal(result.hl_, 7 * n);
        assert.equal(result.result, 7 * n);
        assert.equal(result.steps, 6 + n * 2);
        assert.equal(result.cycles, 190 + (n - 6) * 24);
        assert.equal(result.pc, 0x0300);
        assert.equal(result.sp, 0xfffe);
        assert.equal(trace.filter(event => event.text === 'DJNZ $2008').length, n);
        assert.deepEqual(trace.at(-1).after, result);
        assert.deepEqual(call.run(), result);
        fault(() => call.step(), 'RETURNED', 0x0300, result.steps);
    }
});

test('BBCZ80 table exposes eight byte writes in order and preserves RAM across calls', () => {
    const source = `LD HL,&3000
        LD B,8
        XOR A
        .again ADD A,6
        LD (HL),A
        INC HL
        DJNZ again
        RET`;
    const {memory, call} = guest(source);
    const writes = [];
    call.run(event => writes.push(...event.writes));
    assert.deepEqual(writes, Array.from({length: 8}, (_, i) => ({address: 0x3000 + i, previous: 0, value: (i + 1) * 6})));
    memory[0x2007] = 9;
    const second = createZ80Call({memory, pc: 0x2000});
    const edited = [];
    second.run(event => edited.push(...event.writes));
    assert.deepEqual(edited, writes.map(({address, value}, i) => ({address, previous: value, value: 9 * (i + 1)})));
    assert.deepEqual([...memory.slice(0x3000, 0x3008)], [9, 18, 27, 36, 45, 54, 63, 72]);
    const isolated = guest('LD A,(&3000)\nRET');
    assert.equal(isolated.call.run().a, 0);
});

test('both register banks, IX, IY and negative packed results survive real exchanges', () => {
    const main = {af: 0x1234, bc: 0x4567, de: 0x89ab, hl: 0xcdef};
    const shadow = {af_: 0x5432, bc_: 0x7654, de_: 0xba98, hl_: 0xfedc};
    const {call} = guest("EX AF,AF'\nEXX\nRET", {...main, ...shadow, ix: 0x10600});
    const before = call.snapshot();
    assert.equal(before.a, 0x12);
    assert.equal(before.f, 0x34);
    assert.equal(before.ix, 0x0600);
    assert.equal(before.iy, 0x2000);
    const after = call.run();
    for (const pair of Object.keys(main)) {
        assert.equal(after[pair], shadow[pair + '_']);
        assert.equal(after[pair + '_'], main[pair]);
    }
    assert.equal(after.result, 0xfedccdef - 0x100000000);
    assert.equal(guest('RET', {hl: -1, hl_: -1}).call.run().result, -1);
});

test('forward branch, nested CALL and conditional returns retain stack writes', () => {
    const {call} = guest(`XOR A
        JR Z,forward
        HALT
    forward: CALL inner
        RET NZ
        RET Z
    inner: RET NZ
        LD HL,42
        EXX
        RET Z`);
    const trace = [];
    const result = call.run(event => trace.push(event));
    assert.equal(result.result, 42);
    assert.equal(trace[2].text, 'CALL $2009');
    assert.deepEqual(trace[2].writes, [
        {address: 0xfffb, previous: 0, value: 0x20}, {address: 0xfffa, previous: 0, value: 7}
    ]);
    assert.equal(trace[3].after.sp, 0xfffa);
    assert.equal(trace[6].after.pc, 0x2007);
    assert.equal(trace[6].after.sp, 0xfffc);
    assert.equal(trace[7].after.done, false);
    assert.equal(trace[8].after.done, true);
    for (const [condition, flags] of Object.entries({NZ: 0, Z: 0x40, C: 1, NC: 0, P: 0, M: 0x80, PE: 4, PO: 0})) {
        assert.equal(guest('RET ' + condition, {af: flags}).call.run().done, true, condition);
        assert.equal(guest('RET ' + condition + '\nRET', {af: flags ^ 255}).call.run().steps, 2, condition);
    }
});

test('indexed CB writes and self-modified operands are observed at execution time', () => {
    const {call} = guest(`
        LD IX,&3001
        LD (IX-1),40
        SET 1,(IX-1)
        LD A,(IX-1)
        LD (load+1),A
    load: LD HL,0
        EXX
        RET`);
    const trace = [];
    assert.equal(call.run(event => trace.push(event)).result, 42);
    assert.deepEqual(trace[2].bytes, [0xdd, 0xcb, 0xff, 0xce]);
    assert.deepEqual(trace[2].writes, [{address: 0x3000, previous: 40, value: 42}]);
    assert.equal(trace[5].text, 'LD HL,$002A');
    assert.deepEqual(trace[5].bytes, [0x21, 42, 0]);
});

test('all seven pages admit 669 encodings and explicitly refuse 27 machine-only forms', () => {
    const memory = new Uint8Array(65536);
    const executable = [[0, 0x40], [0x2000, 0x2010]];
    const count = {ok: 0, HALT: 0, INTERRUPT: 0, IO: 0, OPCODE: 0};
    for (const page of [[], [0xcb], [0xed], [0xdd], [0xfd], [0xdd, 0xcb, 0x80], [0xfd, 0xcb, 0x7f]]) {
        let accepted = 0;
        for (let op = 0; op <= 255; op++) {
            if (!page.length && [0xcb, 0xdd, 0xed, 0xfd].includes(op)) continue;
            if (page.length === 1 && [0xdd, 0xfd].includes(page[0]) && op === 0xcb) continue;
            const {call} = guest([...page, op, 0x34, 0x12], {memory, executable, hl: 0x3100, de: 0x3200, bc: 1, ix: 0x3300, iy: 0x3400});
            try {
                call.step();
                count.ok++;
                accepted++;
            } catch (error) {
                if (!(error instanceof Z80CallError) || !Object.hasOwn(count, error.code)) throw error;
                count[error.code]++;
                assert.equal(error.steps, 0);
            }
        }
        assert.equal(accepted, page.length === 0 ? 249 : page.length === 3 ? 31 :
            page[0] === 0xed ? 32 : page[0] === 0xcb ? 248 : 39);
    }
    assert.deepEqual(count, {ok: 669, HALT: 1, INTERRUPT: 2, IO: 24, OPCODE: 1090});
});

test('RST needs an executable vector before pushing a return address', () => {
    for (let vector = 0; vector <= 56; vector += 8) {
        const source = 'RST ' + vector + '\nRET';
        const blocked = guest(source);
        fault(() => blocked.call.run(), 'RST', 0x2000, 0);
        assert.equal(blocked.call.snapshot().sp, 0xfffc);
        assert.equal(blocked.memory[0xfffb], 0);
        const {call, memory} = guest(source, {executable: [[0x2000, 0x2002], [vector, vector + 2]]});
        memory.set([0x3c, 0xc9], vector); // INC A / RET
        const restart = call.step();
        assert.equal(restart.after.pc, vector);
        assert.equal(restart.writes.length, 2);
        assert.equal(call.run().a, 1);
        assert.equal(call.snapshot().steps, 4);
    }
});

test('no undocumented prefixes, port bus or interrupt handlers in the guest', () => {
    for (const code of [[0xdd, 0xdd], [0xfd, 0xed], [0xdd, 0x24], [0xcb, 0x30], [0xfd, 0xcb, 1, 0]]) {
        fault(() => guest(code).call.run(), 'OPCODE', 0x2000, 0);
    }
    for (const source of ['OUT (1),A', 'IN B,(C)', 'INIR', 'OTDR']) fault(() => guest(source).call.run(), 'IO', 0x2000, 0);
    fault(() => guest('HALT').call.step(), 'HALT', 0x2000, 0);
    for (const source of ['RETI', 'RETN']) fault(() => guest(source).call.step(), 'INTERRUPT', 0x2000, 0);
});

test('bounds cover whole instructions, return frame, budget and detached RAM', () => {
    for (const bytes of [[0xdd], [0xfd, 0xcb, 1], [0x21, 0], [0xed, 0x43, 1]]) {
        fault(() => guest(bytes).call.step(), 'FETCH', 0x2000, 0);
    }
    const ranges = [[0x2000, 0x2001], [0x2001, 0x2003]];
    const {call} = guest('LD HL,1', {executable: ranges});
    ranges[0][1] = 0x2003;
    fault(() => call.step(), 'FETCH', 0x2000, 0);
    fault(() => guest('JP &300').call.run(), 'FETCH', 0x0300, 1);
    fault(() => guest('POP AF\nRET').call.run(), 'RETURN', 0x2001, 1);
    fault(() => guest('LD (&fffc),HL\nRET').call.run(), 'RETURN', 0x2003, 1);
    const loop = guest('loop: JR loop', {maxInstructions: 5});
    fault(() => loop.call.run(), 'LIMIT', 0x2000, 5);
    assert.equal(loop.call.snapshot().cycles, 60);
    const detached = guest('RET');
    structuredClone(detached.memory, {transfer: [detached.memory.buffer]});
    fault(() => detached.call.run(), 'MEMORY', 0x2000, 0);
});

test('invalid inputs are refused before the synthetic CALL touches RAM', () => {
    const memory = new Uint8Array(65536);
    const invalid = (options, code) => fault(() => createZ80Call({memory, pc: 0x2000, ...options}), code);
    for (const bad of [null, new Uint8Array(65535), new Uint8Array(new SharedArrayBuffer(65536))]) {
        invalid({memory: bad}, 'MEMORY');
    }
    for (const pc of [-1, 0x10000, 0x8000, 0x2000 + 0.5]) invalid({pc}, 'ENTRY');
    for (const executable of [[], [[1, 1]], [[0x2000, 0x2002], [0x2001, 0x2004]], [[0x2000, 0x10000]]]) {
        invalid({executable}, 'RANGES');
    }
    for (const maxInstructions of [0, 1.5, 1000001]) invalid({maxInstructions}, 'BUDGET');
    invalid({af: NaN}, 'REGISTER');
    invalid({de_: 0.5}, 'REGISTER');
    assert.ok(memory.every(value => value === 0));
    assert.throws(() => guest('RET').call.run(1), TypeError);
});
