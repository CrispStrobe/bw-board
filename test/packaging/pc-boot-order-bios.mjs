// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const cli = fileURLToPath(new URL('../../scripts/pc-run.mjs', import.meta.url));
const rom = name => fileURLToPath(new URL(`../../roms/free-at-bios/${name}`, import.meta.url));

function image(size, marker) {
    const bytes = new Uint8Array(size);
    if (marker) {
        bytes.set([0xfa, 0xba, 0xf8, 0x03, 0xb0, marker.charCodeAt(0), 0xee, 0xf4]);
        bytes.set([0x55, 0xaa], 510);
    }
    return bytes;
}

test('Bochs BIOS tries the selected disk first and falls back when it cannot boot it', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'pc-boot-order-'));
    t.after(() => rm(dir, {recursive: true, force: true}));
    const path = name => join(dir, name);
    const ataSize = 6 * 8 * 32 * 512;
    await writeFile(path('floppy.img'), image(1440 * 1024, 'F'));
    await writeFile(path('hard.img'), image(ataSize, 'D'));
    await writeFile(path('unbootable.img'), image(ataSize));
    const base = [
        cli, '--profile', 'freedos-vga', '--bios', rom('BIOS-bochs-legacy'),
        '--vga-rom', rom('vgabios-lgpl.bin'), '--guest-ms', '6000', '--wall-ms', '30000',
        '--ata-layout', '8x32'
    ];
    for (const [options, expected] of [
        [['--floppy', path('floppy.img'), '--hdd', path('hard.img')], 'F'],
        [['--boot-order', 'floppy-first', '--floppy', path('floppy.img'), '--hdd', path('hard.img')], 'F'],
        [['--boot-order', 'disk-first', '--floppy', path('floppy.img'), '--hdd', path('hard.img')], 'D'],
        [['--boot-order', 'disk-first', '--floppy', path('floppy.img'), '--hdd', path('unbootable.img')], 'F'],
        [['--boot-order', 'floppy-first', '--hdd', path('hard.img')], 'D'],
        [['--blank-floppy', '1440', '--hdd', path('hard.img')], 'D']
    ]) {
        const result = spawnSync(process.execPath, [...base, ...options], {encoding: 'utf8', timeout: 35000});
        assert.ifError(result.error);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, expected, options.join(' '));
    }
});
