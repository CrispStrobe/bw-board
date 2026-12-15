// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import {argv} from 'node:process';
import {pathToFileURL} from 'node:url';

const [entry] = argv.slice(2);
if (!entry) throw new Error('Pass the installed cpu-cores worker.js path');
const worker = new Worker(pathToFileURL(entry), {type: 'module'});
let nextId = 0;

async function request(command, options = {}, transfer = []) {
    const id = ++nextId;
    const response = await new Promise((resolve, reject) => {
        worker.onmessage = event => resolve(event.data);
        worker.onerror = event => reject(new Error(event.message));
        worker.postMessage({id, command, ...options}, transfer);
    });
    assert.equal(response.id, id);
    return response;
}

async function result(command, options, transfer) {
    const response = await request(command, options, transfer);
    assert.equal(response.ok, true, response.error);
    return response.result;
}

try {
    assert.match((await request('snapshot')).error, /Load a ROM first/);

    const w65 = Uint8Array.of(0xa9, 0x2a, 0x85, 0x10, 0xdb);
    const ready = await result('load', {cpu: 'w65c02', rom: w65, peek: [0x10]}, [w65.buffer]);
    assert.equal(w65.byteLength, 0);
    assert.deepEqual([ready.reason, ready.steps, ready.cycles, ready.memory[0].value], ['ready', 0, 0, 0]);
    const partial = await result('run', {steps: 2, peek: [0x10]});
    assert.deepEqual([partial.reason, partial.steps, partial.cycles, partial.memory[0].value], ['step-limit', 2, 5, 42]);

    assert.match((await request('run', {steps: 100_001})).error, /at most 100000/);
    assert.match((await request('load', {cpu: 'w65c02', rom: new Uint8Array()})).error, /non-empty/);
    assert.match((await request('reset', {peek: [65536]})).error, /0 to 65535/);
    assert.equal((await result('snapshot')).cycles, 5);

    const halted = await result('run', {steps: 5, peek: [0x10]});
    assert.deepEqual([halted.reason, halted.steps, halted.cycles, halted.memory[0].value], ['halted', 1, 8, 42]);
    assert.equal((await result('run', {steps: 5})).steps, 0);
    const reset = await result('reset', {peek: [0x10, 0x0200]});
    assert.deepEqual([reset.cycles, ...reset.memory.map(cell => cell.value)], [0, 0, 0xa9]);
    assert.equal((await result('run', {steps: 3})).reason, 'halted');

    await result('load', {cpu: 'w65c02', rom: Uint8Array.of(0xcb)});
    const waiting = await result('run', {steps: 2});
    assert.deepEqual([waiting.reason, waiting.steps, waiting.cycles], ['waiting', 1, 3]);

    await result('load', {cpu: 'nmos6502', rom: Uint8Array.of(0xa9, 0x2a, 0x85, 0x10)});
    const nmos = await result('run', {steps: 2, peek: [0x10]});
    assert.deepEqual([nmos.reason, nmos.cycles, nmos.memory[0].value], ['step-limit', 5, 42]);

    await result('load', {cpu: 'nmos6502', rom: Uint8Array.of(0x02)});
    assert.match((await request('run', {steps: 1})).error, /Unsupported NMOS 6502 opcode/);
    assert.equal((await result('snapshot')).reason, 'faulted');
    assert.match((await request('run', {steps: 1})).error, /Reset or load/);
    assert.equal((await result('reset')).reason, 'ready');

    const z80 = Uint8Array.of(0x3e, 0x2a, 0x32, 0x10, 0x40, 0x76);
    await result('load', {cpu: 'z80', rom: z80});
    const z80Result = await result('run', {steps: 20, peek: [0x4010]});
    assert.deepEqual(
        [z80Result.reason, z80Result.steps, z80Result.cycles, z80Result.registers.af, z80Result.memory[0].value],
        ['halted', 3, 24, 0x2a00, 42]
    );
    console.log(JSON.stringify(z80Result));
} finally {
    worker.terminate();
}
