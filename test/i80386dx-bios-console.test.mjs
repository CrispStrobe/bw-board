import {test} from 'node:test';
import assert from 'node:assert/strict';
import {assembleRaw} from '../src/i8086-asm.js';
import {WIRED_VIDEO_ENTRY} from '../src/experimental/i80386dx-video-rom.js';
import {createI80386DXFloppyBootImage, createI80386DXMemoryBoard} from '../src/experimental/i80386dx-memory-board.js';

function boot(netBackend, source, options = {}) {
    const media = createI80386DXFloppyBootImage();
    media.floppyImage.set(assembleRaw(source, 0x7c00));
    const board = createI80386DXMemoryBoard({
        enabled: true, cpuPackage: 'pga132', netBackend, atDMA: true, floppy: true,
        floppyBIOS: true, com1: true, pic: true, interrupts: true, ...media, ...options
    });
    board.stepPhase({reset: true});
    return {board, media};
}

function read(board, start, size) {
    const banks = Array.from({length: 4}, (_, lane) => board.inspectMemory(`ram${lane}`).bytes);
    return Array.from({length: size}, (_, index) => {
        const address = start + index;
        return banks[address & 3][address >>> 2];
    });
}

for (const backend of ['reference', 'compiled']) {
    test(`${backend}: the serial BIOS writes exact bytes and preserves registers, flags and a nonzero stack`, () => {
        const {board, media} = boot(backend, `
            mov ax,0100h
            mov ss,ax
            mov sp,0701h
            mov ax,0200h
            mov ds,ax
            mov ax,0b17eh
            mov [05f0h],ax
            mov dx,0a1b2h
            mov ax,0e2eh
            sti
            stc
            int 10h
            jnc failed
            cmp ax,0e2eh
            jne failed
            mov ax,dx
            cmp ax,0a1b2h
            jne failed
            mov ax,[05f0h]
            cmp ax,0b17eh
            jne failed
            mov ax,0e0dh
            int 10h
            mov ax,0e0ah
            int 10h
            cli
            mov al,5ah
            out 80h,al
            hlt
        failed:
            cli
            mov al,0ffh
            out 80h,al
            hlt
        `);
        const result = board.runPhases(16000);
        assert.equal(result.cpu.status, 'halted');
        assert.equal(result.postByte, 0x5a);
        assert.equal(result.cpu.sp, 0x701);
        assert.equal(result.cpu.softwareInterruptCount, 3);
        assert.equal(result.cpu.interruptCount, 1);
        assert.equal(result.isa8237.transferred, 512);
        assert.deepEqual(board.drainSerial(), [0x2e, 0x0d, 0x0a]);
        assert.deepEqual(board.drainSerial(), []);
        assert.deepEqual(read(board, 0x40, 4), [WIRED_VIDEO_ENTRY & 0xff, WIRED_VIDEO_ENTRY >>> 8, 0x00, 0xf0]);
        assert.deepEqual(board.exportFloppyImage(), media.floppyImage);
    });

    test(`${backend}: the relocated loader's CHS conversion builds the request from stack locals`, () => {
        const {board} = boot(backend, `
            mov bp,0600h
            mov word ptr [bp+18h],18
            mov word ptr [bp+1ah],2
            mov word ptr [bp+24h],0
            mov word ptr [bp-38h],827
            mov word ptr [bp-36h],0
            push bp
            mov dl,[bp+24h]
            test dl,dl
            jnz failed
            mov cx,[bp-38h]
            mov dx,[bp-36h]
            mov al,[bp+18h]
            mul byte ptr [bp+1ah]
            xchg ax,cx
            div cx
            xchg ax,dx
            div byte ptr [bp+18h]
            mov cx,dx
            mov dh,al
            xchg ch,cl
            ror cl,1
            ror cl,1
            or cl,ah
            inc cx
            mov dl,[bp+24h]
            mov ax,dx
            cmp ax,0100h
            jne failed
            mov ax,cx
            cmp ax,1612h
            jne failed
            mov al,5ah
            out 80h,al
            hlt
        failed:
            mov al,0ffh
            out 80h,al
            hlt
        `);
        const result = board.runPhases(14000);
        assert.equal(result.cpu.status, 'halted');
        assert.equal(result.postByte, 0x5a);
        assert.deepEqual(read(board, 0x7ffe, 2), [0, 6]);
    });
}

for (const [name, com1, ax] of [
    ['COM1 is absent', false, '0e41h'],
    ['the guest requests another video function', true, '0f41h']
]) {
    test(`compiled: INT 10h is refused when ${name}`, () => {
        const {board} = boot('compiled', `mov ax,${ax}\nint 10h\nhlt`, {com1});
        assert.throws(() => board.runPhases(14000), /UNSUPPORTED_BOOT_OPCODE: INT 10h/);
        const result = board.snapshot();
        assert.equal(result.cpu.status, 'faulted');
        assert.equal(result.cpu.sp, 0x8000);
        assert.equal(result.cpu.softwareInterruptCount, undefined);
        assert.deepEqual(board.drainSerial(), []);
    });
}

for (const backend of ['reference', 'compiled']) {
    test(`${backend}: DOS text cells retain the cursor and use their foreground and background colors`, () => {
        const {board} = boot(backend, `
            mov ax,0140h
            mov ds,ax
            xor bx,bx
            mov dx,004fh
            mov ax,0200h
            int 10h
            mov ax,0e41h
            int 10h
            mov ax,0300h
            int 10h
            cmp dx,0100h
            jne failed
            cmp cx,0607h
            jne failed

            mov bx,001fh
            mov cx,1
            mov ax,09dbh
            stc
            int 10h
            jnc failed
            cmp ax,09dbh
            jne failed
            cmp bx,001fh
            jne failed
            cmp cx,1
            jne failed
            mov ax,0300h
            int 10h
            cmp dx,0100h
            jne failed
            mov ax,ds
            cmp ax,0140h
            jne failed

            mov ax,0e08h
            int 10h
            mov ax,0e42h
            int 10h
            mov ax,0e08h
            int 10h
            mov ax,0e0dh
            int 10h
            mov ax,0e0ah
            int 10h
            mov ax,0300h
            int 10h
            cmp dx,0200h
            jne failed
            cli
            mov al,5bh
            out 80h,al
            hlt
        failed:
            cli
            mov al,0ffh
            out 80h,al
            hlt
        `);
        const result = board.runPhases(24000);
        assert.equal(result.cpu.status, 'halted');
        assert.equal(result.postByte, 0x5b);
        assert.deepEqual(read(board, 0x450, 2), [0, 2]);
        assert.equal(Buffer.from(board.drainSerial()).toString('utf8'),
            '\x1b[01;80HA\x1b7\x1b[0;97;44m█\x1b8\bB\b\r\n');
    });
}
