import test from 'node:test';
import assert from 'node:assert/strict';
import {createI80386Target} from '../src/i80386-target.js';

async function pair(bytes, address = 0x100, mode = true) {
    return Promise.all([false, mode].map(async cachedDecode16 => {
        const {target, adapter} = await createI80386Target({cachedDecode16});
        const machine = adapter.machine;
        machine.mem.set(bytes, address);
        machine.cpu.eip = address;
        machine.cpu._loadSeg(1, 0);
        let fetches = 0;
        const read = machine._read386.bind(machine);
        machine._read386 = addr => { fetches++; return read(addr); };
        return {target, machine, fetches: () => fetches};
    }));
}

function stepBoth(boards, count) {
    for (let i = 0; i < count; i++) {
        const [reference, cached] = boards;
        assert.equal(cached.machine.step(), reference.machine.step());
        assert.deepEqual(cached.target.regs(), reference.target.regs());
    }
}

test('cached real-mode operations match ordinary instruction and flag state', async () => {
    const boards = await pair([
        0xb8, 0x34, 0x12, // MOV AX,1234h
        0x40, 0x48,       // INC/DEC AX
        0x89, 0xc3,       // MOV BX,AX
        0x31, 0xc3,       // XOR BX,AX
        0xb4, 0x80,       // MOV AH,80h
        0xa9, 0, 0x80,    // TEST AX,8000h
        0x74, 0x02,       // JZ (untaken)
        0x3c, 0x34,       // CMP AL,34h
        0x75, 0x02,       // JNZ (untaken)
        0x90, 0xeb, 0xfe  // NOP; JMP to itself
    ]);
    stepBoth(boards, 22);
    assert.ok(boards[1].fetches() < boards[0].fetches());
});

test('direct guest or host byte changes are visible even at an already cached IP', async () => {
    const boards = await pair([0xb0, 0x12, 0xeb, 0xfc]);
    stepBoth(boards, 2);
    for (const {machine} of boards) machine.mem[0x101] = 0x34;
    stepBoth(boards, 2);
    assert.equal(boards[1].machine.cpu.al, 0x34);
    for (const {machine} of boards) machine.mem[0x100] = 0x90;
    stepBoth(boards, 1);
    assert.equal(boards[1].machine.cpu.eip, 0x101);
});

test('cross-page fetch and debugger breakpoint retain their regular boundaries', async () => {
    const boards = await pair([0xb8, 0x34, 0x12, 0x90, 0xf4], 0xfff);
    stepBoth(boards, 1);
    assert.equal(boards[1].fetches(), boards[0].fetches());
    const results = boards.map(({target}) => {
        target.setBreakpoint({kind: 'code', addr: 0x1002});
        target.run();
        assert.equal(target.runFor(10000), 'halted');
        return target.regs();
    });
    assert.deepEqual(...results);
});

test('segment-limit faults and trace traps stay on the ordered fetch path', async () => {
    const limited = await pair([0xb0, 0x34]);
    for (const {machine} of limited) machine.cpu.segmentCaches[1].limit = 0x100;
    stepBoth(limited, 1);
    assert.equal(limited[1].fetches(), limited[0].fetches());
    assert.equal(limited[1].machine.cpu.al, 0);

    const trace = await pair([0x40, 0x90]);
    for (const {machine} of trace) machine.cpu.eflags |= 0x100;
    stepBoth(trace, 1);
    assert.equal(trace[1].fetches(), trace[0].fetches());
    assert.equal(trace[1].machine.cpu.ax, 1);
});

test('a block keeps REP iterations and memory effects in interpreter order', async () => {
    const boards = await pair([
        0xa1, 0x00, 0x01,             // MOV AX,[0100h]
        0xa3, 0x00, 0x02,             // MOV [0200h],AX
        0xbe, 0x10, 0x01,             // MOV SI,0110h
        0xbf, 0x10, 0x02,             // MOV DI,0210h
        0xb9, 0x03, 0x00,             // MOV CX,3
        0xf3, 0xa4, 0xac, 0xaa         // REP MOVSB; LODSB; STOSB
    ], 0x300, 'blocks');
    for (const {machine} of boards) {
        machine.mem.set([0xcd, 0xab], 0x100);
        machine.mem.set([1, 2, 3, 4], 0x110);
    }
    for (let i = 0; i < 10; i++) {
        stepBoth(boards, 1);
        assert.deepEqual(boards[1].machine.mem.slice(0x200, 0x214),
            boards[0].machine.mem.slice(0x200, 0x214));
    }
    assert.deepEqual([...boards[1].machine.mem.slice(0x210, 0x214)], [1, 2, 3, 4]);
    assert.ok(boards[1].fetches() < boards[0].fetches());
});

test('a warmed block checks later code bytes and keeps the fault rollback path', async () => {
    const boards = await pair([0x90, 0xb0, 0x12, 0xeb, 0xfb], 0x100, 'blocks');
    stepBoth(boards, 4);
    for (const {machine} of boards) machine.mem[0x102] = 0x34;
    stepBoth(boards, 1);
    assert.equal(boards[1].machine.cpu.al, 0x34);

    const faults = await pair([0x90, 0xa1, 0x00, 0x01], 0x300, 'blocks');
    for (const {machine} of faults) machine.cpu.segmentCaches[3].limit = 0xff;
    stepBoth(faults, 2);
    assert.equal(faults[1].machine.cpu.ax, 0);
});

test('an interrupt leaves an active decode block at the next instruction boundary', async () => {
    const boards = await pair([0x90, 0x40, 0xeb, 0xfc], 0x100, 'blocks');
    for (const {machine} of boards) {
        machine.mem.set([0, 2, 0, 0], 8); // NMI vector to 0000:0200
        machine.mem[0x200] = 0x90;
        machine.cpu.sp = 0x800;
    }
    stepBoth(boards, 1);
    for (const {machine} of boards) machine.nmi();
    stepBoth(boards, 1);
    assert.equal(boards[1].machine.cpu.eip, 0x201);
    assert.equal(boards[1].machine.cpu.ax, 0);
    assert.equal(boards[1].machine.mem[0x7fa], 1); // saved IP was 0101h
    assert.equal(boards[1].machine.mem[0x7fb], 1);
});
