#!/usr/bin/env node
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createI80386Worker} from '../src/i80386-worker.js';
import {createI80386WorkerSession} from '../src/i80386-worker-session.js';
import {createNodeI80386Worker} from './lib/i80386-worker-node.mjs';

const [floppyPath, mode] = process.argv.slice(2);
if (mode && !['--cached-decode16', '--decode16-blocks'].includes(mode)) throw new Error('unknown execution mode: ' + mode);
if (!floppyPath) throw new Error('Pass the FreeDOS 1.4 1440 KiB x86BOOT.img as the sole argument');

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
const cpuStart = process.cpuUsage();
const pc = await createI80386Worker({profile: 'freedos-vga',
    cachedDecode16: mode === '--decode16-blocks' ? 'blocks' : mode === '--cached-decode16', media: {bios, 'vga-rom': vga, floppy}},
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
    for (let frame = 0; frame < 3600; frame++) {
        const showVideo = frame % 12 === 0;
        const receipt = await session.pump(undefined, {video: showVideo});
        assert.equal(receipt?.status, 'running', JSON.stringify(receipt?.haltReason));
        if (!showVideo) continue;
        const text = screenText(await session.readMemory(0xb8000, 4000));
        if (text !== screen) {
            screen = text;
            console.log('frame', frame, 'guest ms', Number(receipt.timeNs) / 1e6,
                screen.split('\n').slice(-5).join(' | '));
        }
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
    assert.ok(declined && didDir && /bytes free/i.test(screen), 'FreeDOS did not return a DIR listing');
    assert.ok(frames > 0);
    const halt = await session.pause();
    assert.equal(halt.status, 'halted');
    const cpu = process.cpuUsage(cpuStart);
    console.log('PASS', {hostCpuSeconds: (cpu.user + cpu.system) / 1e6, wallSeconds: (performance.now() - started) / 1000, frames,
        guestMs: Number(halt.timeNs) / 1e6, text: screen.split('\n').slice(-8)});
} finally {
    session.close();
}
