import {test} from 'node:test';
import assert from 'node:assert/strict';
import {assembleRaw} from '../src/i8086-asm.js';
import {GEOMETRIES, imageSize} from '../src/upd765.js';
import {createI80386DXBootROM, createI80386DXMemoryBoard} from '../src/experimental/i80386dx-memory-board.js';

const custom = {cylinders: 2, heads: 1, sectors: 2, bytesPerSector: 512};
const baseOptions = {enabled: true, cpuPackage: 'pga132', floppy: true, floppyBIOS: true, pic: true, interrupts: true};

function imageWithBootSector(geometry, source) {
    const floppyImage = new Uint8Array(imageSize(geometry)).fill(0xc3);
    floppyImage.set(assembleRaw(source, 0x7c00));
    floppyImage.set([0x55, 0xaa], 510);
    return floppyImage;
}

function run(image, options) {
    const board = createI80386DXMemoryBoard({...baseOptions, ...options, floppyImage: image});
    board.stepPhase({reset: true});
    return {board, result: board.runPhases(24000)};
}

for (const [netBackend, floppyGeometry, atDMA] of [
    ['reference', '1.44m', true],
    ['compiled', undefined, false]
]) {
    test(`${netBackend}: built-in BIOS reports the controller's ${floppyGeometry ? 'named' : 'inferred'} layout`, () => {
        const image = imageWithBootSector(GEOMETRIES['1.44m'], `
            mov ax,0800h
            mov dx,0
            int 13h
            jc failed
            mov ax,cx
            cmp ax,4f12h
            jne failed
            mov ax,dx
            cmp ax,0101h
            jne failed
            mov ax,bx
            cmp ax,4
            jne failed
            mov ax,es
            mov ds,ax
            mov al,[0704h]
            out 80h,al
            hlt
        failed:
            mov al,0ffh
            out 80h,al
            hlt
        `);
        const {board, result} = run(image, {netBackend, floppyGeometry, atDMA});
        assert.equal(result.cpu.status, 'halted');
        assert.equal(result.postByte, 18);
        assert.equal(result.cpu.interruptCount, 1);
        assert.equal(result.isa8237.transferred, 512);
        assert.deepEqual(board.exportFloppyImage(), image);
    });
}

for (const netBackend of ['reference', 'compiled']) {
    test(`${netBackend}: writes that extend past the configured track leave the entire disk unchanged`, () => {
        const image = imageWithBootSector(custom, `
            mov ax,0b17eh
            mov [8000h],ax
            mov ax,0302h
            mov bx,8000h
            mov cx,2
            mov dx,0
            int 13h
            jnc failed
            cmp ax,0400h
            jne failed
            mov ax,0100h
            int 13h
            jnc failed
            cmp ax,0400h
            jne failed
            mov al,5ah
            out 80h,al
            hlt
        failed:
            mov al,0ffh
            out 80h,al
            hlt
        `);
        const {board, result} = run(image, {netBackend, floppyGeometry: custom, floppyWritable: true, atDMA: true});
        assert.equal(result.cpu.status, 'halted');
        assert.equal(result.postByte, 0x5a);
        assert.equal(result.cpu.interruptCount, 1);
        assert.equal(result.isa8237.transferred, 512);
        assert.deepEqual(board.exportFloppyImage(), image);
    });

    test(`${netBackend}: invalid cylinder, head and start sector leave the read buffer intact`, () => {
        const image = imageWithBootSector(custom, `
            mov ax,0b17eh
            mov [8000h],ax
            mov ax,0201h
            mov bx,8000h
            mov cx,0201h
            mov dx,0
            int 13h
            jnc failed
            cmp ax,4000h
            jne failed

            mov ax,0201h
            mov cx,1
            mov dx,0100h
            int 13h
            jnc failed
            cmp ax,0400h
            jne failed

            mov ax,0201h
            mov cx,3
            mov dx,0
            int 13h
            jnc failed
            cmp ax,0400h
            jne failed
            mov ax,[8000h]
            cmp ax,0b17eh
            jne failed
            mov al,5ah
            out 80h,al
            hlt
        failed:
            mov al,0ffh
            out 80h,al
            hlt
        `);
        const {result} = run(image, {netBackend, floppyGeometry: custom, atDMA: true});
        assert.equal(result.cpu.status, 'halted');
        assert.equal(result.postByte, 0x5a);
        assert.equal(result.cpu.interruptCount, 1);
        assert.equal(result.isa8237.transferred, 512);
    });

    test(`${netBackend}: a valid BIOS write can end on the final sector of the final cylinder`, () => {
        const image = imageWithBootSector(custom, `
            mov ax,0b17eh
            mov [8000h],ax
            mov ax,0302h
            mov bx,8000h
            mov cx,0101h
            mov dx,0
            int 13h
            jc failed
            cmp ax,2
            jne failed
            mov al,5ah
            out 80h,al
            hlt
        failed:
            mov al,0ffh
            out 80h,al
            hlt
        `);
        const {board, result} = run(image, {netBackend, floppyGeometry: custom, floppyWritable: true, atDMA: true});
        const expected = image.slice();
        expected.fill(0, 1024);
        expected.set([0x7e, 0xb1], 1024);
        assert.equal(result.cpu.status, 'halted');
        assert.equal(result.postByte, 0x5a);
        assert.equal(result.cpu.interruptCount, 3);
        assert.equal(result.isa8237.transferred, 1536);
        assert.deepEqual(board.exportFloppyImage(), expected);
    });
}

const mounted = {...baseOptions, floppyGeometry: custom, floppyImage: new Uint8Array(imageSize(custom))};
for (const [name, options, error] of [
    ['no image', {floppyImage: undefined}, /requires mounted media/],
    ['interrupts disabled', {interrupts: false}, /requires mounted media/],
    ['the ROM alias disabled', {romLowAlias: false}, /low ROM alias/],
    ['a conflicting explicit ROM', {rom: createI80386DXBootROM()}, /supplies the ROM/],
    ['a truncated disk image', {floppyImage: new Uint8Array(512)}, /image size must match/],
    ['an unsupported sector numbering scheme', {floppyGeometry: {...custom, sectorBase: 0}}, /wired BIOS requires/]
]) {
    test(`built-in disk BIOS rejects ${name}`, () => {
        assert.throws(() => createI80386DXMemoryBoard({...mounted, ...options}), error);
    });
}
