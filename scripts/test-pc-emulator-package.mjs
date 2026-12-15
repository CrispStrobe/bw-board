// SPDX-License-Identifier: MIT
import {execFileSync} from 'node:child_process';
import {copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const npmCli = process.env.npm_execpath;
if (!npmCli) throw new Error('Usage: npm run test:pc-emulator-package');

const fixture = new URL('../test/packaging/pc-emulator-installed.mjs', import.meta.url);
const packer = fileURLToPath(new URL('./pack-pc-emulator.mjs', import.meta.url));
const manifest = JSON.parse(readFileSync(new URL('../packages/pc-emulator/package.json', import.meta.url), 'utf8'));
const scratch = mkdtempSync(join(tmpdir(), 'bw-pc-installed-'));
try {
    const consumer = join(scratch, 'consumer');
    mkdirSync(consumer);
    writeFileSync(join(consumer, 'package.json'), '{"private":true}\n');
    execFileSync(process.execPath, [packer, scratch], {stdio: 'inherit'});
    const tarball = join(scratch, `${manifest.name.slice(1).replace('/', '-')}-${manifest.version}.tgz`);
    execFileSync(process.execPath, [npmCli, 'install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', tarball],
        {cwd: consumer, stdio: 'inherit'});
    copyFileSync(fixture, join(consumer, 'installed.test.mjs'));
    execFileSync(process.execPath, ['--test', 'installed.test.mjs'], {cwd: consumer, stdio: 'inherit'});
} finally {
    rmSync(scratch, {recursive: true, force: true});
}
