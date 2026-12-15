// SPDX-License-Identifier: MIT
import {execFileSync} from 'node:child_process';
import {copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';

const [destination, ...extra] = process.argv.slice(2);
const npmCli = process.env.npm_execpath;
if (!destination || extra.length || !npmCli) {
    throw new Error('Usage: npm run pack:pc-emulator -- <output-directory>');
}

const output = resolve(destination);
const metadata = new URL('../packages/pc-emulator/', import.meta.url);
const root = new URL('../', import.meta.url);
const sources = readFileSync(new URL('files.txt', metadata), 'utf8').trim().split(/\r?\n/);
const staging = mkdtempSync(join(tmpdir(), 'bw-pc-pack-'));
try {
    mkdirSync(output, {recursive: true});
    for (const file of ['package.json', 'index.d.ts', 'node.d.ts', 'README.md', 'NOTICE.md']) {
        copyFileSync(new URL(file, metadata), join(staging, file));
    }
    cpSync(new URL('player/', metadata), join(staging, 'player'), {recursive: true});
    for (const file of ['LICENSE', ...sources]) {
        const target = join(staging, file);
        mkdirSync(dirname(target), {recursive: true});
        copyFileSync(new URL(file, root), target);
    }
    execFileSync(process.execPath, [npmCli, 'pack', '--ignore-scripts', '--pack-destination', output], {
        cwd: staging, stdio: 'inherit'
    });
} finally {
    rmSync(staging, {recursive: true, force: true});
}
