// SPDX-License-Identifier: MIT
/** Differential check of every documented Z80 encoding against a locally
 * installed SDASZ80. This tool is optional and never runs in the browser. */
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {Z80_FORMS} from '../src/z80-asm.js';
import {assembleZ80} from '../src/z80-assemble.js';

const origin = 0x2000;
const source = [];
const reference = ['.area SAMPLE (ABS)', '.org 0x2000'];
let pc = origin;
for (const [mnemonic, modes] of Object.entries(Z80_FORMS)) {
    for (const [mode, {bytes, fields}] of Object.entries(modes)) {
        const count = fields.includes('im') ? 3 : fields.includes('bit') || fields.includes('v') ? 8 : 1;
        for (let i = 0; i < count; i++) {
            const values = {bit: i, v: i * 8, im: i};
            // Both inputs describe the same displacement and branch target.
            // SDASZ80 spells (IX-7) as -7(IX) and prefixes immediates with #.
            const ours = mode.replace('+d', '-7').replace(/[a-z]+/g,
                field => ({...values, n: '$a5', nn: '$1234', e: pc + 9})[field]);
            const theirs = mode.replace(/\((I[XY])\+d\)/, '-7($1)').replace(/[a-z]+/g,
                field => ({...values, n: mode.includes('(n)') ? '0xa5' : '#0xa5',
                    nn: mnemonic === 'LD' && mode.endsWith(',nn') ? '#0x1234' : '0x1234', e: '.+9'})[field]);
            source.push((mnemonic + ' ' + ours).trim());
            reference.push((mnemonic + ' ' + theirs).trim().toLowerCase());
            pc += bytes.length;
        }
    }
}
assert.equal(source.length, 696);
const {listing, bytes} = assembleZ80(source.join('\n'), {origin});
const dir = mkdtempSync(join(tmpdir(), 'z80-oracle-'));
try {
    writeFileSync(join(dir, 'sweep.asm'), reference.join('\n') + '\n');
    const tool = process.env.SDASZ80 || 'sdasz80';
    const result = spawnSync(/[\\/]/.test(tool) ? resolve(tool) : tool, ['-lpc', 'sweep.asm'],
        {cwd: dir, encoding: 'utf8'});
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr);
    const rows = readFileSync(join(dir, 'sweep.lst'), 'utf8').split(/\r?\n/)
        .map(line => /^\s+([\da-f]{4,8})\s+((?:[\da-f]{2} ){1,4})\s+\d+\s+/i.exec(line))
        .filter(Boolean);
    assert.equal(rows.length, 696, 'unexpected SDASZ80 listing layout');
    for (const [index, [, address, hex]] of rows.entries()) {
        const description = source[index] + ' vs ' + reference[index + 2];
        assert.equal(listing[index].address, parseInt(address, 16), description);
        assert.deepEqual([...listing[index].bytes], hex.trim().split(' ').map(b => parseInt(b, 16)), description);
    }
    console.log(`SDASZ80 matched ${rows.length} Z80 instructions (${bytes.length} bytes).`);
} finally {
    rmSync(dir, {recursive: true, force: true});
}
