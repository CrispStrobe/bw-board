import {test} from 'node:test';
import assert from 'node:assert/strict';
import {assembleRaw} from '../src/i8086-asm.js';
import {createI80386DXFloppyBootImage, createI80386DXMemoryBoard} from '../src/experimental/i80386dx-memory-board.js';

function read(board, start, length) {
    const bank = start >>> 17;
    const lanes = Array.from({length: 4}, (_, lane) => board.inspectMemory(`ram${bank * 4 + lane}`).bytes);
    return Array.from({length}, (_, index) => {
        const address = start + index;
        return lanes[address & 3][(address & 0x1ffff) >>> 2];
    });
}

const relocated = new Uint8Array(0x32);
relocated.set(assembleRaw(`
    db 2eh,8eh,1eh,30h,02h        ; MOV DS, CS:[0230h]
    mov bx,0080h
    mov [0069h],bl
    mov ax,ss
    mov [006ah],ax
    mov ax,0e33h
    int 10h
    cli
    hlt
`, 0x200));
relocated.set([0, 2], 0x30);

for (const netBackend of ['reference', 'compiled']) {
    test(`${netBackend}: the FreeDOS startup sequence relocates code and stack near 640 KiB`, () => {
        const media = createI80386DXFloppyBootImage();
        media.floppyImage.set(assembleRaw(`
            int 12h
            mov cl,6
            shl ax,cl
            mov dx,61b9h
            mov cl,4
            shr dx,cl
            sub ax,dx
            mov es,ax
            mov dx,3e30h
            shr dx,cl
            add ax,dx
            mov ss,ax
            mov sp,236ah

            mov ax,0100h
            mov ds,ax
            mov ax,1122h
            mov [0001h],ax
            mov ax,3344h
            mov [0003h],ax
            mov ax,5566h
            mov [0005h],ax
            mov si,5
            lea cx,[si+2]
            mov di,si
            shr cx,1
            std
            rep movsw

            xor ax,ax
            mov ds,ax
            mov si,7d00h
            mov di,0200h
            mov cx,${relocated.length}
            cld
            rep movsb
            push es
            mov ax,0200h
            push ax
            retf
        `, 0x7c00));
        media.floppyImage.set(relocated, 0x100);
        const board = createI80386DXMemoryBoard({
            enabled: true, cpuPackage: 'pga132', netBackend, sramBytes: 640 * 1024, com1: true,
            floppy: true, floppyBIOS: true, pic: true, interrupts: true, atDMA: true, ...media
        });
        board.stepPhase({reset: true});
        const result = board.runPhases(24000);
        assert.equal(result.cpu.status, 'halted');
        assert.equal(result.cpu.cs, 0x99e5);
        assert.equal(result.cpu.sp, 0x236a);
        assert.equal(result.cpu.softwareInterruptCount, 2);
        assert.deepEqual(board.drainSerial(), [0x33]);
        assert.deepEqual(read(board, 0x99e51, 6), [0x22, 0x11, 0x44, 0x33, 0x66, 0x55]);
        assert.deepEqual(read(board, 0x9a050, relocated.length), [...relocated]);
        assert.deepEqual(read(board, 0x2069, 3), [0x80, 0xc8, 0x9d]);
        assert.deepEqual(read(board, 0x69, 3), [0, 0, 0]);
    });
}
