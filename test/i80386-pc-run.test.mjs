// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {floppyWriteRom} from './fixtures/i80386-floppy-write-rom.mjs';
import {protectedLoopRom} from './fixtures/i80386-protected-loop-rom.mjs';

const cli = fileURLToPath(new URL('../scripts/pc-run.mjs', import.meta.url));
const run = args => spawnSync(process.execPath, [cli, ...args], {timeout: 20000});

test('headless reports compare configured execution and actual WASM work', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'bw-pc-execution-'));
    t.after(() => rm(dir, {recursive: true, force: true}));
    const bios = join(dir, 'loop.bin');
    await writeFile(bios, protectedLoopRom());
    const reports = [];
    for (const [mode, flags] of [['interpreter', []], ['wasm', ['--native-blocks']]]) {
        const path = join(dir, mode + '.json');
        const result = run(['--bios', bios, '--guest-ms', '2', '--report', path, ...flags]);
        assert.ifError(result.error);
        assert.equal(result.status, 0, result.stderr.toString());
        assert.equal(result.stdout.length, 0);
        const report = JSON.parse(await readFile(path, 'utf8'));
        assert.equal(report.execution.backend, mode);
        assert.ok(report.execution.runWallMs > 0);
        assert.ok(BigInt(report.execution.guestElapsedNs) >= 2_000_000n);
        assert.equal(report.execution.realtimeFactor,
            Number(report.execution.guestElapsedNs) / (report.execution.runWallMs * 1e6));
        reports.push(report);
    }
    const [interpreter, wasm] = reports;
    assert.equal(interpreter.execution.wasmSteps, 0);
    assert.equal(interpreter.execution.wasmBatches, 0);
    assert.ok(wasm.execution.wasmSteps > wasm.execution.wasmBatches);
    assert.ok(wasm.execution.wasmBatches > 0);
    assert.equal(wasm.timeNs, interpreter.timeNs);
    assert.deepEqual(wasm.registers, interpreter.registers);
});

test('headless 386 schedules real keyboard and UART input, saves the framebuffer and copies the floppy', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'bw-pc-run-'));
    t.after(() => rm(dir, {recursive: true, force: true}));
    const path = name => join(dir, name);
    const bios = new Uint8Array(0x10000);
    bios.set([0xea, 0x00, 0x01, 0x00, 0xf0], 0xfff0); // Reset vector to F000:0100.
    bios.set([
        0xfa, 0xba, 0xfd, 0x03, 0xec, 0xa8, 0x01, 0x74, 0xfb, // Wait for UART RX.
        0xba, 0xf8, 0x03, 0xec, 0xee, 0xe4, 0x60, 0xee,       // Echo UART and keyboard via COM1.
        0xba, 0xd8, 0x03, 0xb0, 0x09, 0xee,                   // Enable CGA text.
        0xba, 0x00, 0xb8, 0x8e, 0xc2,                         // MOV ES,B800h.
        0x26, 0xc7, 0x06, 0x00, 0x00, 0x41, 0x07, 0xf4       // Write 'A' and halt.
    ], 0x100);
    const floppy = Buffer.alloc(360 * 1024);
    floppy.write('Brickwright PC runner');
    await writeFile(path('bios.bin'), bios);
    await writeFile(path('floppy.img'), floppy);
    await writeFile(path('disk.img'), Buffer.alloc(4 * 17 * 512));

    const result = run(['--bios', path('bios.bin'), '--floppy', path('floppy.img'), '--hdd', path('disk.img'),
        '--guest-ms', '5', '--key', '2:0x1e', '--serial-in', '2:65',
        '--screen', path('screen.ppm'), '--save-floppy', path('saved.img'), '--save-hdd', path('ata-copy.img'), '--report', path('state.json')]);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr.toString());
    assert.deepEqual([...result.stdout], [65, 0x1e]);
    assert.deepEqual(await readFile(path('saved.img')), floppy);
    assert.deepEqual(await readFile(path('ata-copy.img')), await readFile(path('disk.img')));
    const cannotOverwrite = run(['--bios', path('bios.bin'), '--hdd', path('disk.img'),
        '--guest-ms', '1', '--save-hdd', path('disk.img')]);
    assert.ifError(cannotOverwrite.error);
    assert.equal(cannotOverwrite.status, 1);
    assert.match(cannotOverwrite.stderr.toString(), /EEXIST/);
    const frame = await readFile(path('screen.ppm'));
    const header = /^P6\n(\d+) (\d+)\n255\n/.exec(frame.toString('ascii', 0, 32));
    assert.ok(header);
    assert.equal(frame.length, header[0].length + Number(header[1]) * Number(header[2]) * 3);
    const pixels = frame.subarray(header[0].length);
    assert.ok(pixels.some(byte => byte !== pixels[0]), 'the guest drew a visible glyph');
    const state = JSON.parse(await readFile(path('state.json'), 'utf8'));
    assert.equal(state.schema, 'bw.pc-run.v1');
    assert.equal(state.inputsDelivered, 2);
    assert.equal(state.droppedSerialBytes, 0);
    assert.equal(state.registers.halted, true);
    assert.ok(BigInt(state.timeNs) >= 5000000n);
    const overwrite = run(['--bios', path('bios.bin'), '--guest-ms', '1', '--report', path('state.json')]);
    assert.ifError(overwrite.error);
    assert.equal(overwrite.status, 1);
    assert.match(overwrite.stderr.toString(), /EEXIST/);
    assert.deepEqual(JSON.parse(await readFile(path('state.json'), 'utf8')), state);
});

test('headless 386 rejects out-of-window input, floppy capture without a disk and invalid media', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'bw-pc-run-'));
    t.after(() => rm(dir, {recursive: true, force: true}));
    const bios = join(dir, 'bios.bin');
    const floppy = join(dir, 'floppy.img');
    await writeFile(bios, new Uint8Array(65536));
    await writeFile(floppy, Uint8Array.of(0));
    for (const [arguments_, expected] of [
        [['--guest-ms', '5', '--key', '5:0x1e'], /MS below --guest-ms/],
        [['--serial-in', '0:256'], /BYTE in 0–255/],
        [['--save-floppy', join(dir, 'out.img')], /requires --floppy/],
        [['--save-hdd', join(dir, 'out.img')], /requires --hdd/],
        [['--floppy', floppy], /floppy image must be/],
        [['--hdd', floppy], /ATA image size is not divisible/]
    ]) {
        const result = run(['--bios', bios, ...arguments_]);
        assert.ifError(result.error);
        assert.equal(result.status, 1);
        assert.equal(result.stdout.length, 0);
        assert.match(result.stderr.toString(), expected);
    }
});

test('headless floppy write protection reaches the guest and keeps exported bytes intact', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'bw-pc-protect-'));
    t.after(() => rm(dir, {recursive: true, force: true}));
    const path = name => join(dir, name);
    const floppy = Buffer.alloc(368640, 0xcc);
    await writeFile(path('bios.bin'), floppyWriteRom());
    await writeFile(path('floppy.img'), floppy);
    const base = ['--bios', path('bios.bin'), '--guest-ms', '10'];
    const missing = run([...base, '--floppy-read-only']);
    assert.ifError(missing.error);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr.toString(), /--floppy-read-only requires --floppy/);
    const result = run([...base, '--floppy', path('floppy.img'), '--floppy-read-only', '--save-floppy', path('out.img')]);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr.toString());
    assert.equal(result.stdout.toString(), '2', 'guest observed the not-writable result');
    assert.deepEqual(await readFile(path('out.img')), floppy);
});

test('headless 386 mounts a newly formatted floppy and the guest reads its FAT', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'bw-pc-blank-'));
    t.after(() => rm(dir, {recursive: true, force: true}));
    const path = name => join(dir, name);
    const bios = new Uint8Array(0x10000);
    bios.set([0xea, 0x00, 0x01, 0x00, 0xf0], 0xfff0);
    const out = byte => [0xb0, byte, 0xee];
    bios.set([
        0xfa, 0xba, 0xf2, 0x03, ...out(0x14),
        0xba, 0xf5, 0x03, ...[0x03, 0xdf, 0x03].flatMap(out), // Non-DMA floppy controller.
        ...[0x46, 0, 0, 0, 2, 2, 2, 0x1b, 0xff].flatMap(out), // Read sector 2, the first FAT.
        0xb9, 0x03, 0x00,
        0xec, 0xba, 0xf8, 0x03, 0xee, 0xba, 0xf5, 0x03, 0xe2, 0xf6, // Echo three FAT bytes.
        0xb9, 0xfd, 0x01, 0xec, 0xe2, 0xfd, // Drain the remainder of the sector.
        0xb9, 0x07, 0x00, 0xec, 0xe2, 0xfd, 0xf4
    ], 0x100);
    await writeFile(path('bios.bin'), bios);
    const base = ['--bios', path('bios.bin'), '--guest-ms', '10'];
    const success = run([...base, '--blank-floppy', '1440', '--save-floppy', path('new.img')]);
    assert.ifError(success.error);
    assert.equal(success.status, 0, success.stderr.toString());
    assert.deepEqual([...success.stdout], [0xf0, 0xff, 0xff]);
    const exported = await readFile(path('new.img'));
    assert.equal(exported.length, 1440 * 1024);
    assert.deepEqual([...exported.subarray(512, 515)], [0xf0, 0xff, 0xff]);
    for (const [options, error] of [
        [['--blank-floppy', '720'], /Blank floppy size/],
        [['--blank-floppy', '1440', '--floppy', path('new.img')], /either --blank-floppy or --floppy/]
    ]) {
        const refusal = run([...base, ...options]);
        assert.ifError(refusal.error);
        assert.equal(refusal.status, 1);
        assert.match(refusal.stderr.toString(), error);
    }
});

test('the 386 guest can read an imported DOS directory entry and file content', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'bw-pc-files-'));
    t.after(() => rm(dir, {recursive: true, force: true}));
    const path = name => join(dir, name);
    const source = 'PRINT 42\r\n';
    const bios = new Uint8Array(0x10000);
    bios.set([0xea, 0x00, 0x01, 0x00, 0xf0], 0xfff0);
    const out = byte => [0xb0, byte, 0xee];
    const readSector = (sector, count) => {
        const tail = 512 - count;
        return [
            ...[0x46, 4, 0, 1, sector, 2, sector, 0x1b, 0xff].flatMap(out), // Read C0/H1.
            0xb9, count, 0, 0xec, 0xba, 0xf8, 0x03, 0xee, 0xba, 0xf5, 0x03, 0xe2, 0xf6,
            0xb9, tail & 0xff, tail >> 8, 0xec, 0xe2, 0xfd, // Drain unread data.
            0xb9, 0x07, 0x00, 0xec, 0xe2, 0xfd // Drain the result FIFO.
        ];
    };
    bios.set([
        0xfa, 0xba, 0xf2, 0x03, ...out(0x14),
        0xba, 0xf5, 0x03, ...[0x03, 0xdf, 0x03].flatMap(out),
        ...readSector(2, 11), // LBA 19, first root directory sector.
        ...readSector(16, source.length), // LBA 33, file data at cluster 2.
        0xf4
    ], 0x100);
    await writeFile(path('bios.bin'), bios);
    await writeFile(path('hello.bas'), source);
    await writeFile(path('empty.txt'), '');
    const base = ['--bios', path('bios.bin'), '--guest-ms', '10'];
    const success = run([...base, '--blank-floppy', '1440', '--floppy-file', path('hello.bas'),
        '--floppy-file', path('empty.txt'), '--save-floppy', path('files.img')]);
    assert.ifError(success.error);
    assert.equal(success.status, 0, success.stderr.toString());
    assert.equal(success.stdout.toString('ascii'), 'HELLO   BAS' + source);
    const exported = await readFile(path('files.img'));
    assert.equal(exported.toString('ascii', 19 * 512 + 32, 19 * 512 + 43), 'EMPTY   TXT');
    assert.equal(exported.readUInt32LE(19 * 512 + 60), 0);
    const refused = run([...base, '--floppy-file', path('hello.bas')]);
    assert.ifError(refused.error);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr.toString(), /--floppy-file requires --blank-floppy/);
});

test('headless 386 reopens a raw ATA copy with the same explicit layout', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'bw-pc-layout-'));
    t.after(() => rm(dir, {recursive: true, force: true}));
    const path = name => join(dir, name);
    const bios = new Uint8Array(0x10000);
    bios.set([0xea, 0x00, 0x01, 0x00, 0xf0], 0xfff0);
    bios[0x100] = 0xf4;
    const disk = Buffer.alloc(2 * 8 * 32 * 512, 0x5a);
    await writeFile(path('bios.bin'), bios);
    await writeFile(path('source.img'), disk);
    const base = ['--bios', path('bios.bin'), '--guest-ms', '1'];
    for (const [arguments_, message] of [
        [['--ata-layout', '8x32'], /requires --hdd/],
        [['--hdd', path('source.img')], /not divisible by the default 4x17 geometry/],
        [['--hdd', path('source.img'), '--ata-layout', '8x17'], /does not match the 8x17 layout/],
        [['--hdd', path('source.img'), '--ata-layout', '17x32'], /1–16 heads/]
    ]) {
        const refused = run([...base, ...arguments_]);
        assert.ifError(refused.error);
        assert.equal(refused.status, 1);
        assert.match(refused.stderr.toString(), message);
    }
    for (const [input, output] of [['source.img', 'first.img'], ['first.img', 'second.img']]) {
        const saved = run([...base, '--hdd', path(input), '--ata-layout', '8x32', '--save-hdd', path(output)]);
        assert.ifError(saved.error);
        assert.equal(saved.status, 0, saved.stderr.toString());
        assert.deepEqual(await readFile(path(output)), disk);
    }
});

test('the built-in demo refuses conflicting local firmware or display profiles', () => {
    for (const conflict of [['--bios', 'local.bin'], ['--profile', 'freedos-vga'], ['--floppy', 'disk.img']]) {
        const result = run(['--demo', ...conflict]);
        assert.ifError(result.error);
        assert.equal(result.status, 1);
        assert.match(result.stderr.toString(), /built-in AT\/CGA ROM/);
    }
});
