import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {assembleRaw} from '../src/i8086-asm.js';
import {GEOMETRIES, imageSize} from '../src/upd765.js';
import {createI80386DXFloppyBootImage} from '../src/experimental/i80386dx-memory-board.js';

const cli = fileURLToPath(new URL('../scripts/run-i80386dx-memory-board.mjs', import.meta.url));

function runImage(context, change, ...flags) {
    const directory = mkdtempSync(join(tmpdir(), 'wired-386dx-raw-floppy-'));
    context.after(() => rmSync(directory, {force: true, recursive: true}));
    const raw = Buffer.alloc(imageSize(GEOMETRIES['360k']));
    raw.set(createI80386DXFloppyBootImage().floppyImage);
    change(raw);
    const path = join(directory, 'boot disk.img');
    writeFileSync(path, raw);
    const processResult = spawnSync(process.execPath, [cli, '--experimental', '--pga', '--compiled', `--floppy-image=${path}`, ...flags], {encoding: 'utf8'});
    assert.ifError(processResult.error);
    const showProgress = flags.some(flag => flag.startsWith('--progress-every='));
    if (!showProgress) assert.equal(processResult.stderr, '');
    assert.deepEqual(readFileSync(path), raw);
    const progress = processResult.stderr.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    return {status: processResult.status, report: JSON.parse(processResult.stdout), progress};
}

test('raw floppy CLI uses the image geometry and preserves the disk file', context => {
    const {status, report} = runImage(context, () => {});
    assert.equal(status, 0);
    assert.equal(report.outcome, 'guest-halt');
    assert.equal(report.postByte, 0xb7);
    assert.deepEqual(report.floppyGeometry, GEOMETRIES['360k']);
    assert.equal(report.floppy.writeProtected, true);
    assert.equal(report.isa8237.transferred, 512);
});

test('raw floppy CLI reports the stopped CS:IP and phase budget separately', context => {
    const {status, report} = runImage(context, () => {}, '--phase-budget=5');
    assert.equal(status, 1);
    assert.equal(report.outcome, 'phase-budget');
    assert.equal(report.phaseBudget, 5);
    assert.equal(report.fault, null);
});

test('raw floppy CLI accepts a longer budget and stops at the guest halt', context => {
    const {status, report} = runImage(context, () => {}, '--phase-budget=2400000');
    assert.equal(status, 0);
    assert.equal(report.phaseBudget, 2400000);
    assert.equal(report.outcome, 'guest-halt');
    assert.ok(report.phases < report.phaseBudget);
    assert.equal(report.isa8237.transferred, 512);
});

test('raw floppy CLI emits progress only at intermediate phase boundaries', context => {
    const {status, report, progress} = runImage(context, () => {}, '--phase-budget=5', '--progress-every=2');
    assert.equal(status, 1);
    assert.equal(report.phases, 6);
    assert.equal(report.outcome, 'phase-budget');
    assert.deepEqual(progress.map(({phases, dmaBytes}) => [phases, dmaBytes]), [[3, 0], [5, 0]]);
});

test('raw floppy progress keeps the final serial output and circuit fault on stdout', context => {
    const {status, report, progress} = runImage(context, raw => raw.set(assembleRaw(`
        mov ax,0e2eh
        int 10h
        db 0cch
    `, 0x7c00)), '--progress-every=1000');
    assert.equal(status, 1);
    assert.equal(report.outcome, 'fault');
    assert.equal(report.serial, '.');
    assert.equal(report.fault.code, 'UNSUPPORTED_BOOT_OPCODE');
    assert.equal(report.isa8237.transferred, 512);
    assert.ok(progress.length > 1);
    assert.ok(progress.every((event, index) => event.phases === (index + 1) * 1000 + 1 &&
        Number.isInteger(event.cs) && Number.isInteger(event.ip) && event.phases < report.phases));
});

for (const [description, flags, diagnostic] of [
    ['a phase budget above the raw execution ceiling', ['--floppy-image=unused.img', '--phase-budget=50000001'], /--phase-budget/],
    ['progress without a raw floppy', ['--progress-every=1'], /--progress-every/],
    ['a progress interval past the budget', ['--floppy-image=unused.img', '--phase-budget=5', '--progress-every=6'], /--progress-every/],
    ['duplicate progress intervals', ['--floppy-image=unused.img', '--progress-every=2', '--progress-every=3'], /--progress-every/]
]) {
    test(`raw floppy CLI rejects ${description}`, () => {
        const result = spawnSync(process.execPath, [cli, '--experimental', ...flags], {encoding: 'utf8'});
        assert.ifError(result.error);
        assert.equal(result.status, 1);
        assert.match(result.stderr, diagnostic);
        assert.equal(result.stdout, '');
    });
}

test('raw floppy CLI reports an unsupported guest opcode at the boot entry point', context => {
    const {status, report} = runImage(context, raw => { raw[0] = 0xcc; });
    assert.equal(status, 1);
    assert.equal(report.outcome, 'fault');
    assert.equal(report.fault.code, 'UNSUPPORTED_BOOT_OPCODE');
    assert.equal(report.cpu.cs, 0);
    assert.equal(report.cpu.eip, 0x7c00);
    assert.equal(report.isa8237.transferred, 512);
});

test('raw floppy CLI keeps BIOS teletype output when guest execution later faults', context => {
    const {status, report} = runImage(context, raw => raw.set(assembleRaw(`
        mov ax,0e2eh
        int 10h
        db 0cch
    `, 0x7c00)));
    assert.equal(status, 1);
    assert.equal(report.outcome, 'fault');
    assert.equal(report.serial, '.');
    assert.equal(report.fault.code, 'UNSUPPORTED_BOOT_OPCODE');
    assert.equal(report.cpu.softwareInterruptCount, 1);
    assert.equal(report.cpu.eip, 0x7c05);
    assert.equal(report.isa8237.transferred, 512);
});

test('raw floppy CLI exposes the chosen conventional memory through INT 12h', context => {
    const {status, report} = runImage(context, raw => raw.set(assembleRaw(`
        int 12h
        cmp ax,640
        jne failed
        mov ax,632
        mov [0413h],ax
        mov ax,0200h
        mov ds,ax
        int 12h
        cmp ax,632
        jne failed
        mov al,0d6h
        out 80h,al
        hlt
    failed:
        mov al,0ffh
        out 80h,al
        hlt
    `, 0x7c00)), '--ram-kib=640');
    assert.equal(status, 0);
    assert.equal(report.ramKiB, 640);
    assert.equal(report.postByte, 0xd6);
});

test('raw floppy CLI prints the kernel-style teletype marker and restores BX and flags', context => {
    const {status, report} = runImage(context, raw => raw.set(assembleRaw(`
        mov sp,0705h
        mov bx,0a5b6h
        stc
        push bx
        pushf
        mov ax,0e31h
        mov bx,0f0h
        int 10h
        xor ax,ax
        popf
        pop bx
        jnc failed
        mov ax,bx
        cmp ax,0a5b6h
        jne failed
        mov al,0d7h
        out 80h,al
        hlt
    failed:
        mov al,0ffh
        out 80h,al
        hlt
    `, 0x7c00)));
    assert.equal(status, 0);
    assert.equal(report.serial, '1');
    assert.equal(report.postByte, 0xd7);
    assert.equal(report.cpu.sp, 0x0705);
    assert.equal(report.cpu.softwareInterruptCount, 1);
});
