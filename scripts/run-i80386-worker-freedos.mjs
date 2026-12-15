#!/usr/bin/env node
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {parseArgs} from 'node:util';
import {createI80386Worker} from '../src/i80386-worker.js';
import {createI80386WorkerSession} from '../src/i80386-worker-session.js';
import {createNodeI80386Worker} from './lib/i80386-worker-node.mjs';

const {values, positionals} = parseArgs({
    options: {json: {type: 'boolean'}, 'boot-frames': {type: 'string'}},
    allowPositionals: true
});
if (positionals.length !== 1) {
    throw new Error('Usage: run-i80386-worker-freedos.mjs [--json] [--boot-frames N] x86BOOT.img');
}
const bootFrames = values['boot-frames'] === undefined ? null : Number(values['boot-frames']);
if (bootFrames !== null && (!Number.isInteger(bootFrames) || bootFrames < 1 || bootFrames > 3600)) {
    throw new RangeError('--boot-frames requires an integer from 1 to 3600');
}
const [floppyPath] = positionals;

function readVerified(path, sha256) {
    const bytes = new Uint8Array(readFileSync(path));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256);
    return bytes;
}
const bios = readVerified(new URL('../roms/free-at-bios/BIOS-bochs-legacy', import.meta.url),
    '6481181809b58a9f805346a7ecf9bebdaf5b322c32825fb49ee89da51552c4ac');
const vga = readVerified(new URL('../roms/free-at-bios/vgabios-lgpl.bin', import.meta.url),
    '76af53f14955df3edd6365daa64393e91fafe55241c2c00384ff05b740431da1');
const floppy = readVerified(floppyPath, '552f7cbb0625960c050a3e682a4d2121cc2ffdfa9dc9d592ccd49edf179333dc');

function screenText(bytes) {
    return Array.from({length: 25}, (_, row) => Array.from({length: 80}, (_, column) => {
        const byte = bytes[(row * 80 + column) * 2];
        return byte >= 32 && byte <= 126 ? String.fromCharCode(byte) : ' ';
    }).join('').trimEnd()).filter(Boolean).join('\n');
}

const started = performance.now();
const cpuStarted = process.cpuUsage();
const pc = await createI80386Worker({profile: 'freedos-vga', media: {bios, 'vga-rom': vga, floppy}},
    {worker: createNodeI80386Worker()});
let frames = 0;
const session = createI80386WorkerSession(pc, {onUpdate: update => { if (update.frame?.rgba) frames++; }});
const scancodes = {n: 0x31, d: 0x20, i: 0x17, r: 0x13, '\r': 0x1c};
function type(text) {
    for (const char of text) {
        assert.ok(session.keyIn(scancodes[char]));
        assert.ok(session.keyIn(scancodes[char] | 0x80));
    }
}

try {
    await session.resume();
    let screen = '', lastEnter = -100, declined = false, didDir = false;
    let pumps = 0;
    for (let frame = 0; frame < (bootFrames ?? 3600); frame++) {
        const showVideo = frame % 12 === 0;
        const receipt = await session.pump(undefined, {video: showVideo, registers: false});
        pumps++;
        assert.equal(receipt?.status, 'running', JSON.stringify(receipt?.haltReason));
        if (!showVideo) continue;
        const text = screenText(await session.readMemory(0xb8000, 4000));
        if (text !== screen) {
            screen = text;
            if (!values.json) console.log('frame', frame, 'guest ms', Number(receipt.timeNs) / 1e6,
                screen.split('\n').slice(-5).join(' | '));
        }
        if (bootFrames !== null) continue;
        if (!declined && /Do you want to proceed/i.test(screen)) {
            type('n\r');
            declined = true;
        } else if (!declined && frame - lastEnter > 90 && /press \[ENTER\]|Select from Menu/i.test(screen)) {
            lastEnter = frame;
            type('\r');
        }
        if (!didDir && /^A:\\>/m.test(screen)) {
            type('dir\r');
            didDir = true;
        } else if (declined && !didDir && frame - lastEnter > 120 && /has been aborted/i.test(screen)) {
            lastEnter = frame;
            type('\r');
        }
        if (didDir && /bytes free/i.test(screen)) break;
    }
    if (bootFrames === null) {
        assert.ok(declined && didDir && /bytes free/i.test(screen), 'FreeDOS did not return a DIR listing');
    }
    assert.ok(frames > 0);
    const halt = await session.pause();
    assert.equal(halt.status, 'halted');
    const wallSeconds = (performance.now() - started) / 1000;
    const {user, system} = process.cpuUsage(cpuStarted);
    const textPage = await session.readMemory(0xb8000, 4000);
    const result = {
        workload: bootFrames === null ? 'boot-and-dir' : 'boot-window',
        wallSeconds,
        cpuSeconds: (user + system) / 1e6,
        guestMs: Number(halt.timeNs) / 1e6,
        pumps,
        frames,
        registers: halt.registers,
        textPageSha256: createHash('sha256').update(textPage).digest('hex'),
        text: screenText(textPage).split('\n').slice(-8)
    };
    if (values.json) console.log(JSON.stringify(result));
    else console.log('PASS', result);
} finally {
    session.close();
}
