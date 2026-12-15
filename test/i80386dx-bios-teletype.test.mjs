import {test} from 'node:test';
import assert from 'node:assert/strict';
import {assembleRaw} from '../src/i8086-asm.js';
import {createI80386DXFloppyBootImage, createI80386DXFloppyBootROM, createI80386DXMemoryBoard} from '../src/experimental/i80386dx-memory-board.js';

for (const netBackend of ['reference', 'compiled']) {
    test(`${netBackend}: BIOS teletype writes COM1 and restores a relocated interrupt frame`, () => {
        const media = createI80386DXFloppyBootImage();
        media.floppyImage.set(assembleRaw(`
            mov ax,0200h
            mov ss,ax
            mov sp,0605h
            mov dx,4567h
            mov ax,0e2eh
            stc
            int 10h
            jnc failed
            cmp ax,0e2eh
            jne failed
            mov ax,dx
            cmp ax,4567h
            jne failed
            mov ax,0041h
            int 10h
            mov ax,0e0ah
            int 10h
            mov al,0dah
            out 80h,al
            hlt
        failed:
            mov al,0ffh
            out 80h,al
            hlt
        `, 0x7c00));
        const board = createI80386DXMemoryBoard({
            enabled: true, cpuPackage: 'pga132', netBackend, floppy: true, floppyBIOS: true, com1: true,
            atDMA: true, interrupts: true, pic: true, ...media
        });
        board.stepPhase({reset: true});
        let writes = 0;
        let result;
        for (let phase = 0; phase < 12000; phase++) {
            const cycle = board.stepPhase();
            if (cycle?.kind === 'io-write' && cycle.address === 0x3f8) writes++;
            if (!cycle || cycle.kind !== 'code-read' || cycle.value !== 0xf4) continue;
            result = board.snapshot();
            if (result.cpu.status === 'halted' && !(result.cpu.eflags & 0x200)) break;
        }
        assert.equal(result?.cpu.status, 'halted');
        assert.equal(result.postByte, 0xda);
        assert.equal(result.cpu.softwareInterruptCount, 3);
        assert.equal(result.cpu.interruptCount, 1);
        assert.equal(result.cpu.sp, 0x0605);
        assert.equal(writes, 2);
        assert.deepEqual(board.drainSerial(), [0x2e, 0x0a]);
    });
}

test('compiled: the boot loader can translate a floppy LBA into legacy BIOS CHS', () => {
    const media = createI80386DXFloppyBootImage();
    media.floppyImage.set(assembleRaw(`
        mov bp,0600h
        mov word ptr [bp+0],18
        mov word ptr [bp+2],2
        mov word ptr [bp+4],0
        mov cx,350
        mov dx,0
        mov al,[bp+0]
        mul byte ptr [bp+2]
        xchg ax,cx
        div cx
        xchg ax,dx
        div byte ptr [bp+0]
        mov cx,dx
        mov dh,al
        xchg ch,cl
        ror cl,1
        ror cl,1
        or cl,ah
        inc cx
        mov dl,[bp+4]
        test dl,dl
        jnz failed
        mov ax,cx
        hlt
    failed:
        mov ax,0ffffh
        hlt
    `, 0x7c00));
    const board = createI80386DXMemoryBoard({
        enabled: true, cpuPackage: 'pga132', netBackend: 'compiled', floppy: true,
        atDMA: true, interrupts: true, pic: true, rom: createI80386DXFloppyBootROM(), ...media
    });
    board.stepPhase({reset: true});
    const {cpu} = board.runPhases(12000);
    assert.equal(cpu.status, 'halted');
    assert.equal(cpu.eax & 0xffff, 0x0909);
    assert.equal(cpu.edx & 0xffff, 0x0100);
});
