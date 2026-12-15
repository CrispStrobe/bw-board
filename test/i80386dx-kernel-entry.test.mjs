import {test} from 'node:test';
import assert from 'node:assert/strict';
import {assembleRaw} from '../src/i8086-asm.js';
import {createI80386DXBootROM, createI80386DXMemoryBoard} from '../src/experimental/i80386dx-memory-board.js';

function boot(netBackend, program, payload) {
    const rom = createI80386DXBootROM();
    rom.set(assembleRaw(program, 0x100), 0x100);
    if (payload) rom.set(payload, 0x200);
    const board = createI80386DXMemoryBoard({
        enabled: true, cpuPackage: 'pga132', netBackend, rom, pic: true, interrupts: true, sramBytes: 0x40000
    });
    board.stepPhase({reset: true});
    return board;
}

function read(board, start, length) {
    const lanes = Array.from({length: 4}, (_, lane) => board.inspectMemory(`ram${lane}`).bytes);
    return Uint8Array.from({length}, (_, index) => {
        const address = start + index;
        return lanes[address & 3][address >>> 2];
    });
}

const kernel = new Uint8Array(0xa6).fill(0xcc);
kernel.set([0xeb, 0x7e], 0);
kernel.set(assembleRaw('mov al,5ah\nout 80h,al\nhlt', 0x20), 0x20);
kernel.set(assembleRaw(`
    mov cx,4fh
    push cs
    pop ds
    mov ax,cs
    dec ax
    dec ax
    mov es,ax
    db 93h                       ; XCHG AX, BX
    xor di,di
    cld
    stosb
    db 8bh,0f7h                  ; MOV SI, DI
    rep movsb
    push ds
    pop ax
    db 05h,6eh,12h               ; ADD AX,126Eh
    mov ss,ax
    mov sp,0200h
    xor ax,ax
    db 0ffh,0e0h                 ; JMP AX
`, 0x80), 0x80);

for (const backend of ['reference', 'compiled']) {
    for (const drive of [0, 0x80]) {
        test(`${backend}: kernel entry preserves drive ${drive} and copies its overlapping image down by 32 bytes`, () => {
            const board = boot(backend, `
                mov sp,8000h
                push cs
                pop ds
                mov ax,0060h
                mov es,ax
                mov si,0200h
                mov di,0
                mov cx,${kernel.length}
                cld
                rep movsb
                mov bx,${drive}
                db 0eah
                dw 0,0060h
            `, kernel);
            const result = board.runPhases(24000);
            const expected = kernel.slice(0, 0x50);
            expected[0] = drive;
            assert.equal(result.cpu.status, 'halted');
            assert.equal(result.cpu.cs, 0x60);
            assert.equal(result.cpu.eip, 5);
            assert.equal(result.cpu.sp, 0x200);
            assert.equal(result.postByte, 0x5a);
            assert.deepEqual(read(board, 0x5e0, expected.length), expected);
        });
    }

    test(`${backend}: a near register jump publishes the new IP in the existing code segment`, () => {
        const board = boot(backend, `
            mov ax,0200h
            db 0ffh,0e0h
            db 0ffh
        `, assembleRaw('mov al,3ch\nout 80h,al\nhlt', 0x200));
        const result = board.runPhases(2400);
        assert.equal(result.cpu.status, 'halted');
        assert.equal(result.cpu.cs, 0xf000);
        assert.equal(result.cpu.eip, 0x205);
        assert.equal(result.postByte, 0x3c);
    });
}
