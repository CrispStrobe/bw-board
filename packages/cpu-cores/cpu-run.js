#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import {closeSync, constants, fstatSync, openSync, readSync} from 'node:fs';
import {parseArgs} from 'node:util';
import {createRawCpuSession, rawCpuModels} from './raw-session.js';

const usage = 'Usage: bw-cpu-run --cpu <w65c02|nmos6502|z80> [--load <address>] [--start <address>] [--steps <count>] [--peek <address>]... <rom>';
function parseInteger(text, label, min, max) {
    const value = Number(text);
    if (!/^(?:[0-9]+|0x[0-9a-f]+)$/i.test(text) || !Number.isSafeInteger(value) || value < min || value > max) {
        throw new Error(`${label} must be an integer from ${min} to ${max}`);
    }
    return value;
}

function readRom(path, capacity) {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
        if (!fstatSync(fd).isFile()) throw new Error('ROM must be a regular file');
        const bytes = Buffer.alloc(capacity + 1);
        let length = 0;
        while (length < bytes.length) {
            const count = readSync(fd, bytes, length, bytes.length - length, null);
            if (count === 0) break;
            length += count;
        }
        if (length === 0) throw new Error('ROM is empty');
        if (length > capacity) throw new Error('ROM exceeds memory at the selected load address');
        return bytes.subarray(0, length);
    } finally {
        closeSync(fd);
    }
}

function main() {
    const {values, positionals} = parseArgs({
        allowPositionals: true,
        options: {
            help: {type: 'boolean', short: 'h'},
            cpu: {type: 'string'},
            load: {type: 'string', default: '0x0200'},
            start: {type: 'string'},
            steps: {type: 'string', default: '1000'},
            peek: {type: 'string', multiple: true, default: []}
        }
    });
    if (values.help) {
        console.log(usage);
        return;
    }
    if (!rawCpuModels.has(values.cpu) || positionals.length !== 1) throw new Error(usage);

    const loadAddress = parseInteger(values.load, '--load', 0, 0xffff);
    const startAddress = parseInteger(values.start ?? values.load, '--start', 0, 0xffff);
    const limit = parseInteger(values.steps, '--steps', 1, Number.MAX_SAFE_INTEGER);
    const addresses = values.peek.map(address => parseInteger(address, '--peek', 0, 0xffff));
    const rom = readRom(positionals[0], 0x10000 - loadAddress);
    const session = createRawCpuSession({cpu: values.cpu, rom, loadAddress, startAddress});
    console.log(JSON.stringify(session.run(limit, addresses)));
}

try {
    main();
} catch (error) {
    console.error(`bw-cpu-run: ${error.message}`);
    process.exitCode = 1;
}
