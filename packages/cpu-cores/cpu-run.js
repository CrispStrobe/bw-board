#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import {closeSync, constants, fstatSync, openSync, readSync} from 'node:fs';
import {parseArgs} from 'node:util';
import {NMOS6502, W65C02, Z80} from './index.js';

const usage = 'Usage: bw-cpu-run --cpu <w65c02|nmos6502|z80> [--load <address>] [--start <address>] [--steps <count>] [--peek <address>]... <rom>';
const cores = new Map([
    ['w65c02', W65C02],
    ['nmos6502', NMOS6502],
    ['z80', Z80]
]);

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
    const Cpu = cores.get(values.cpu);
    if (!Cpu || positionals.length !== 1) throw new Error(usage);

    const loadAddress = parseInteger(values.load, '--load', 0, 0xffff);
    const startAddress = parseInteger(values.start ?? values.load, '--start', 0, 0xffff);
    const limit = parseInteger(values.steps, '--steps', 1, Number.MAX_SAFE_INTEGER);
    const addresses = values.peek.map(address => parseInteger(address, '--peek', 0, 0xffff));
    const ram = new Uint8Array(0x10000);
    const rom = readRom(positionals[0], ram.length - loadAddress);
    ram.set(rom, loadAddress);

    const cpu = new Cpu({
        read: address => ram[address],
        write: (address, value) => { ram[address] = value; }
    });
    cpu.pc = startAddress;
    let steps = 0;
    while (steps < limit && !cpu.halted && !cpu.stopped && !cpu.waiting) {
        cpu.step();
        steps++;
    }
    const reason = cpu.waiting ? 'waiting' : cpu.halted || cpu.stopped ? 'halted' : 'step-limit';
    const registerNames = Cpu === Z80
        ? ['pc', 'sp', 'af', 'bc', 'de', 'hl', 'ix', 'iy', 'i', 'r', 'iff1', 'iff2', 'im']
        : ['pc', 'a', 'x', 'y', 's', 'p'];
    const registers = Object.fromEntries(registerNames.map(name => [name, cpu[name]]));
    const memory = addresses.map(address => ({address, value: ram[address]}));
    console.log(JSON.stringify({
        cpu: values.cpu, reason, steps, cycles: cpu.cycles,
        loadAddress, startAddress, romBytes: rom.length, registers, memory
    }));
}

try {
    main();
} catch (error) {
    console.error(`bw-cpu-run: ${error.message}`);
    process.exitCode = 1;
}
