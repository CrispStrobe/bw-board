import {test} from 'node:test';
import {assembleRaw} from '../src/i8086-asm.js';
import assert from 'node:assert/strict';
import {
    createI80386DXFloppyBootROM, createI80386DXFloppyStage2Image, createI80386DXMemoryBoard
} from '../src/experimental/i80386dx-memory-board.js';

function boot(netBackend, media) {
    const board = createI80386DXMemoryBoard({
        enabled: true, netBackend, cpuPackage: 'pga132', floppy: true, atDMA: true, pic: true, interrupts: true, com1: true,
        rom: createI80386DXFloppyBootROM({int13: true}), ...media
    });
    board.stepPhase({reset: true});
    return board;
}

function read(board, address, length) {
    const banks = [0, 1, 2, 3].map(lane => board.inspectMemory(`ram${lane}`).bytes);
    return Uint8Array.from({length}, (_, index) => {
        const offset = address + index;
        return banks[offset & 3][offset >>> 2];
    });
}

for (const backend of ['reference', 'compiled']) {
    test(`${backend}: INT 13h distinguishes the wired drive from missing drives`, () => {
        const media = createI80386DXFloppyStage2Image({int13: true});
        media.floppyImage.set(assembleRaw(`
            mov dx,0
            mov ax,15ffh
            stc
            int 13h
            jc failed
            cmp ah,1
            jne failed
            mov dx,1
            mov ax,1500h
            int 13h
            jc failed
            cmp ah,0
            jne failed
            mov dx,0080h
            mov ax,1500h
            int 13h
            jc failed
            cmp ah,0
            jne failed

            xor dx,dx
            mov ax,1600h
            int 13h
            jnc failed
            cmp ah,6
            jne failed
            mov ax,0100h
            int 13h
            jnc failed
            cmp ah,6
            jne failed
            mov dx,1
            mov ax,1600h
            int 13h
            jnc failed
            cmp ah,80h
            jne failed
            mov al,0e7h
            out 80h,al
            hlt
        failed:
            mov al,0ffh
            out 80h,al
            hlt
        `, 0x7c00));
        const board = boot(backend, media);
        const result = board.runPhases(24000);
        assert.equal(result.postByte, 0xe7);
        assert.equal(result.cpu.status, 'halted');
        assert.equal(result.cpu.sp, 0x8000);
        assert.equal(result.cpu.softwareInterruptCount, 6);
        assert.equal(result.cpu.interruptCount, 1);
        assert.equal(result.isa8237.transferred, 512);
    });

    test(`${backend}: INT 13h reads to a low DOS buffer outside the BIOS and stack`, () => {
        const media = createI80386DXFloppyStage2Image({int13: true});
        media.floppyImage.set(assembleRaw(`
            mov ax,0182h
            mov es,ax
            mov bx,000ch
            mov ax,0201h
            mov cx,2
            xor dx,dx
            int 13h
            jc failed
            cmp ax,1
            jne failed
            mov al,0e9h
            out 80h,al
            hlt
        failed:
            mov al,0ffh
            out 80h,al
            hlt
        `, 0x7c00));
        const board = boot(backend, media);
        const result = board.runPhases(24000);
        assert.equal(result.postByte, 0xe9);
        assert.equal(result.cpu.status, 'halted');
        assert.equal(result.cpu.sp, 0x8000);
        assert.equal(result.isa8237.transferred, 1024);
        assert.deepEqual(read(board, 0x182c, 512), media.floppyImage.subarray(512));
    });

    test(`${backend}: INT 13h rejects a buffer that overlaps a relocated stack`, () => {
        const media = createI80386DXFloppyStage2Image({int13: true});
        media.floppyImage.set(assembleRaw(`
            mov ax,0120h
            mov ss,ax
            mov sp,00a0h
            mov bx,1100h
            mov ax,0201h
            mov cx,2
            xor dx,dx
            int 13h
            jnc failed
            cmp ah,9
            jne failed
            mov al,0eah
            out 80h,al
            hlt
        failed:
            mov al,0ffh
            out 80h,al
            hlt
        `, 0x7c00));
        const board = boot(backend, media);
        const result = board.runPhases(18000);
        assert.equal(result.postByte, 0xea);
        assert.equal(result.cpu.status, 'halted');
        assert.equal(result.cpu.sp, 0xa0);
        assert.equal(result.isa8237.transferred, 512);
    });

    test(`${backend}: INT 13h uses the wired IVT and saved FLAGS before returning to the loader`, () => {
        const media = createI80386DXFloppyStage2Image({int13: true});
        const board = boot(backend, media);
        const acks = [];
        let vectorRead = false, flagsWrites = 0;
        for (let phase = 0; phase < 18000; phase++) {
            const receipt = board.stepPhase();
            if (receipt?.kind === 'interrupt-acknowledge') acks.push(receipt.beat);
            if (receipt?.kind === 'memory-read' && receipt.address === 0x4c) vectorRead = true;
            if (vectorRead && receipt?.kind === 'memory-write' && receipt.address === 0x7ffe) flagsWrites++;
            if (receipt?.kind === 'io-write' && receipt.address === 0x80 && board.snapshot().postWrites === 2) break;
        }
        const result = board.runPhases(32);
        assert.equal(vectorRead, true);
        assert.equal(flagsWrites, 2);
        assert.deepEqual(acks, [1, 2, 1, 2, 1, 2]);
        assert.equal(result.cpu.status, 'halted');
        assert.equal(result.cpu.sp, 0x8000);
        assert.equal(result.cpu.softwareInterruptCount, 1);
        assert.equal(result.cpu.interruptCount, 3);
        assert.equal(result.cpu.lastVector, 0x0e);
        assert.equal(result.cpu.eax, 0x335742d2);
        assert.equal(result.postByte, 0xd2);
        assert.equal(result.isa8237.transferred, 1024);
        assert.equal(result.isa8237.terminalCounts, 2);
        assert.deepEqual(read(board, 0x8000, 512), media.floppyImage.subarray(512));
        assert.equal(Buffer.from(board.drainSerial()).toString('ascii'), 'Stage 2\r\n');
    });
}

test('compiled: INT 13h uses the caller sector and destination rather than the demo defaults', () => {
    const media = createI80386DXFloppyStage2Image({int13: true});
    media.floppyImage.set([
        0xb8, 0x01, 0x02, 0xbb, 0x00, 0x84, 0xb9, 0x01, 0x00, 0xba, 0, 0,
        0xf9, 0xcd, 0x13, 0x72, 0x01, 0xf4, 0x88, 0xe0, 0xe6, 0x80, 0xf4
    ]);
    const board = boot('compiled', media);
    const result = board.runPhases(18000);
    assert.equal(result.cpu.status, 'halted');
    assert.equal(result.cpu.eax & 0xffff, 1);
    assert.equal(result.cpu.eflags & 1, 0);
    assert.equal(result.cpu.sp, 0x8000);
    assert.equal(result.postWrites, 0);
    assert.equal(result.isa8237.transferred, 1024);
    assert.deepEqual(read(board, 0x8400, 512), media.floppyImage.subarray(0, 512));
    assert.deepEqual(read(board, 0x8000, 512), new Uint8Array(512));
});

for (const [label, request, status] of [
    ['unsupported command', [0xb8, 0x01, 0x04, 0xbb, 0x00, 0x80], 1],
    ['BIOS scratch overlap', [0xb8, 0x01, 0x02, 0xbb, 0x50, 0x05], 9],
    ['DMA page crossing', [0xb8, 0x01, 0x02, 0xbb, 0x01, 0xfe], 9]
]) {
    test(`compiled: INT 13h rejects ${label} with carry set and no second transfer`, () => {
        const media = createI80386DXFloppyStage2Image({int13: true});
        media.floppyImage.set([
            ...request, 0xb9, 0x02, 0, 0xba, 0, 0, 0xcd, 0x13, 0x73, 0x05,
            0x88, 0xe0, 0xe6, 0x80, 0xf4, 0xf4
        ]);
        const board = boot('compiled', media);
        const result = board.runPhases(16000);
        assert.equal(result.cpu.status, 'halted');
        assert.equal(result.cpu.eflags & 1, 1);
        assert.equal(result.cpu.sp, 0x8000);
        assert.equal(result.cpu.softwareInterruptCount, 1);
        assert.equal(result.cpu.interruptCount, 1);
        assert.equal(result.postByte, status);
        assert.equal(result.isa8237.transferred, 512);
        assert.deepEqual(read(board, 0x8000, 512), new Uint8Array(512));
    });
}

test('compiled: INT 13h returns a missing-sector error through the caller frame', () => {
    const {floppyImage, floppyGeometry} = createI80386DXFloppyStage2Image({int13: true});
    const board = boot('compiled', {floppyImage: floppyImage.slice(0, 512), floppyGeometry: {...floppyGeometry, sectors: 1}});
    const result = board.runPhases(16000);
    assert.equal(result.cpu.status, 'halted');
    assert.equal(result.cpu.eflags & 1, 1);
    assert.equal(result.cpu.sp, 0x8000);
    assert.equal(result.cpu.softwareInterruptCount, 1);
    assert.equal(result.cpu.interruptCount, 3);
    assert.equal(result.postByte, 4);
    assert.equal(result.isa8237.transferred, 512);
    assert.deepEqual(read(board, 0x8000, 512), new Uint8Array(512));
});
