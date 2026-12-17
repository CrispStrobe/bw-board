#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import {constants} from 'node:fs';
import {open, writeFile} from 'node:fs/promises';
import {basename} from 'node:path';
import {parseArgs} from 'node:util';
import {createI80386FloppyFromFiles} from '../src/i80386-blank-floppy.js';
import {createI80386DemoRom} from '../src/i80386-demo-rom.js';
import {parseAtaLayout} from '../src/i80386-ata-layout.js';
import {createI80386Worker} from '../src/i80386-worker.js';
import {I80386_SLICE_NS} from '../src/i80386-worker-protocol.js';
import {createNodeI80386Worker} from './lib/i80386-worker-node.mjs';

const help = `Usage: bw-pc-run (--bios FILE | --demo) [options]

Media
  --demo                     Boot the built-in AT/CGA demo
  --profile at|freedos-vga    Functional 386 profile (default at)
  --vga-rom FILE             VGA option ROM for freedos-vga
  --floppy FILE              Raw 360, 1200 or 1440 KiB floppy
  --blank-floppy KIB         Create and mount a FAT12 floppy (360, 1200 or 1440)
  --floppy-file FILE         Add a file to the new floppy using its DOS 8.3 name (repeatable)
  --floppy-read-only         Mount the floppy with guest write protection
  --hdd FILE                 Raw ATA disk (default layout 4x17)
  --ata-layout HEADSxSECTORS  Explicit raw disk layout, such as 16x63
  --boot-order ORDER         floppy-first (default) or disk-first, VGA only

Execution
  --native-blocks            Enable experimental WASM blocks for eligible 32-bit code
  --guest-ms N               Simulated budget, 1–60000 ms (default 1000)
  --rtc-utc TIMESTAMP        Guest clock at boot in YYYY-MM-DDTHH:MM:SSZ
  --key MS:BYTE              Schedule a raw keyboard scancode (repeatable)
  --serial-in MS:BYTE        Schedule a COM1 receive byte (repeatable)
  --wall-ms N                Worker deadline, 1–300000 ms (default 120000)

Output
  stdout                     Guest COM1 bytes
  --screen FILE              Final video frame as binary PPM
  --save-floppy FILE         Copy the resulting floppy
  --save-hdd FILE            Copy the idle ATA master disk
  --report FILE              JSON with final counters, registers and stop reason

Bytes accept decimal or 0x-prefixed hex. Outputs require new file paths.
`;

const mediaLimits = {bios: 64 * 1024, 'vga-rom': 40 * 1024, floppy: 1440 * 1024, hdd: 64 * 1024 * 1024};
const valueOptions = Object.fromEntries([...Object.keys(mediaLimits), 'profile', 'guest-ms', 'wall-ms', 'rtc-utc',
    'blank-floppy', 'screen', 'save-floppy', 'save-hdd', 'report', 'ata-layout', 'boot-order'].map(name => [name, {type: 'string'}]));
const options = {...valueOptions, help: {type: 'boolean', short: 'h'}, demo: {type: 'boolean'},
    'native-blocks': {type: 'boolean'}, 'floppy-read-only': {type: 'boolean'}, 'floppy-file': {type: 'string', multiple: true},
    key: {type: 'string', multiple: true}, 'serial-in': {type: 'string', multiple: true}};

function duration(value, name, maximum) {
    const number = Number(value);
    if (!/^[0-9]+$/.test(value) || number < 1 || number > maximum) {
        throw new RangeError(`--${name} must be an integer from 1 to ${maximum}`);
    }
    return number;
}

function parseRtcUtc(value) {
    if (value === undefined) return undefined;
    const millis = Date.parse(value);
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value) ||
        !Number.isFinite(millis) || millis < 0 || millis >= Date.UTC(2100, 0, 1) ||
        new Date(millis).toISOString() !== value.slice(0, -1) + '.000Z') {
        throw new RangeError('--rtc-utc must be a valid UTC time in YYYY-MM-DDTHH:MM:SSZ from 1970 through 2099');
    }
    return millis / 1000;
}

function schedule(entries, kind, budget) {
    return entries.map(entry => {
        const match = /^([0-9]+):(0x[0-9a-f]+|[0-9]+)$/i.exec(entry);
        if (!match || Number(match[1]) >= budget || Number(match[2]) > 255) {
            throw new RangeError(`${kind} input requires MS:BYTE with MS below --guest-ms and BYTE in 0–255`);
        }
        return {at: Number(match[1]) * 1e6, byte: Number(match[2]), kind};
    });
}

async function readLocalFile(file, limit, allowEmpty = false) {
    const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
        const stat = await handle.stat();
        if (!stat.isFile() || (!allowEmpty && stat.size === 0) || stat.size > limit) {
            const description = allowEmpty ? 'a local file' : 'a non-empty local file';
            throw new Error(`${file} must be ${description} of at most ${limit} bytes`);
        }
        const bytes = new Uint8Array(stat.size);
        let offset = 0;
        while (offset < bytes.length) {
            const {bytesRead} = await handle.read(bytes, offset, bytes.length - offset, offset);
            if (!bytesRead) throw new Error(`${file} changed while loading`);
            offset += bytesRead;
        }
        return bytes;
    } finally {
        await handle.close();
    }
}

function ppm(frame) {
    if (!frame?.rgba) throw new Error(frame?.unsupported || 'The guest has no video frame to save');
    const {width, height, rgba} = frame;
    const rgb = Buffer.alloc(width * height * 3);
    for (let src = 0, dest = 0; dest < rgb.length; src += 4, dest += 3) {
        rgb[dest] = rgba[src];
        rgb[dest + 1] = rgba[src + 1];
        rgb[dest + 2] = rgba[src + 2];
    }
    return Buffer.concat([Buffer.from(`P6\n${width} ${height}\n255\n`), rgb]);
}

async function emitSerial(update) {
    if (update.serial?.length) {
        await new Promise((resolve, reject) => {
            process.stdout.write(update.serial, error => error ? reject(error) : resolve());
        });
    }
    return update.droppedSerialBytes ?? 0;
}

async function run(values) {
    if (!values.bios && !values.demo) throw new Error('--bios or --demo is required');
    if (values.demo && (Object.keys(mediaLimits).some(slot => values[slot] !== undefined) ||
        (values.profile !== undefined && values.profile !== 'at'))) {
        throw new Error('--demo uses its built-in AT/CGA ROM and accepts no local media');
    }
    const profile = values.profile ?? 'at';
    if (profile !== 'at' && profile !== 'freedos-vga') throw new Error('--profile must be at or freedos-vga');
    if (values['vga-rom'] !== undefined && profile === 'at') throw new Error('--vga-rom requires --profile freedos-vga');
    const blankFloppy = values['blank-floppy'];
    const floppyFiles = values['floppy-file'] ?? [];
    if (floppyFiles.length && blankFloppy === undefined) throw new Error('--floppy-file requires --blank-floppy');
    if (blankFloppy !== undefined && values.floppy !== undefined) {
        throw new Error('Choose either --blank-floppy or --floppy');
    }
    const hasFloppy = blankFloppy !== undefined || Boolean(values.floppy);
    if (values['floppy-read-only'] && !hasFloppy) throw new Error('--floppy-read-only requires --floppy or --blank-floppy');
    if (values['save-floppy'] && !hasFloppy) throw new Error('--save-floppy requires --floppy or --blank-floppy');
    if (values['save-hdd'] && !values.hdd) throw new Error('--save-hdd requires --hdd');
    if (values['ata-layout'] !== undefined && !values.hdd) throw new Error('--ata-layout requires --hdd');
    const guestMs = duration(values['guest-ms'] ?? '1000', 'guest-ms', 60000);
    const wallMs = duration(values['wall-ms'] ?? '120000', 'wall-ms', 300000);
    const rtcUnixSeconds = parseRtcUtc(values['rtc-utc']);
    const inputs = [
        ...schedule(values.key ?? [], 'Keyboard', guestMs),
        ...schedule(values['serial-in'] ?? [], 'Serial', guestMs)
    ].sort((a, b) => a.at - b.at);
    const media = values.demo ? {bios: createI80386DemoRom()} : {};
    if (blankFloppy !== undefined) {
        if (!/^(360|1200|1440)$/.test(blankFloppy)) throw new RangeError('Blank floppy size must be 360, 1200 or 1440 KiB');
        media.floppy = await createI80386FloppyFromFiles(Number(blankFloppy), floppyFiles, async (path, maximum) => ({
            name: basename(path),
            bytes: await readLocalFile(path, maximum, true)
        }));
    }
    for (const [slot, limit] of Object.entries(mediaLimits)) {
        if (values[slot] !== undefined) media[slot] = await readLocalFile(values[slot], limit);
    }

    const ataGeometry = values['ata-layout'] === undefined ? undefined : parseAtaLayout(values['ata-layout'], media.hdd.length);
    const deadline = AbortSignal.timeout(wallMs);
    const pc = await createI80386Worker({
        profile: profile === 'at' ? undefined : profile,
        bootOrder: values['boot-order'],
        nativeBlocks: values['native-blocks'],
        floppyWriteProtected: values['floppy-read-only'],
        media, ataGeometry, rtcUnixSeconds
    },
        {worker: createNodeI80386Worker(), signal: deadline});
    const budget = guestMs * 1e6;
    let elapsed = 0, cursor = 0, droppedSerialBytes = 0;
    try {
        const startedAt = performance.now();
        let state = await pc.resume();
        const startNs = state.timeNs;
        droppedSerialBytes += await emitSerial(state);
        while (elapsed < budget && state.status === 'running') {
            deadline.throwIfAborted();
            while (cursor < inputs.length && inputs[cursor].at <= elapsed) {
                const {at, kind, byte} = inputs[cursor++];
                const accepted = kind === 'Keyboard' ? await pc.keyIn(byte) : await pc.sendSerial(byte);
                if (!accepted) throw new Error(`${kind} input was refused at ${at / 1e6} ms`);
            }
            const boundary = inputs[cursor]?.at ?? budget;
            // A sub-microsecond request may round down to no cycles.
            const slice = Math.min(I80386_SLICE_NS, Math.max(1000, boundary - elapsed));
            state = await pc.advance(slice, {video: false, registers: false});
            const advanced = Number(state.timeNs - startNs);
            if (advanced <= elapsed && state.status === 'running') throw new Error('386 guest clock did not advance');
            elapsed = advanced;
            droppedSerialBytes += await emitSerial(state);
        }

        const final = await pc.snapshot({video: Boolean(values.screen)});
        droppedSerialBytes += await emitSerial(final);
        const runWallMs = performance.now() - startedAt;
        if (values.screen) await writeFile(values.screen, ppm(final.frame), {flag: 'wx'});
        if (values['save-floppy']) await writeFile(values['save-floppy'], await pc.captureFloppy(), {flag: 'wx'});
        if (values['save-hdd']) {
            if (final.status !== 'halted') droppedSerialBytes += await emitSerial(await pc.pause());
            const snapshot = await pc.snapshotAtaMaster();
            if (snapshot.refused) throw new Error(snapshot.refused.reason);
            await writeFile(values['save-hdd'], snapshot.bytes, {flag: 'wx'});
        }
        if (values.report) {
            const guestElapsedNs = final.timeNs - startNs;
            const report = {
                schema: 'bw.pc-run.v1', profile, rtcUnixSeconds, timeNs: final.timeNs.toString(), inputsDelivered: cursor,
                stop: final.status === 'halted' ? 'halted' : 'budget', haltReason: final.haltReason,
                execution: {...final.execution, guestElapsedNs: guestElapsedNs.toString(), runWallMs,
                    realtimeFactor: runWallMs > 0 ? Number(guestElapsedNs) / (runWallMs * 1e6) : null},
                droppedSerialBytes, registers: final.registers
            };
            await writeFile(values.report, JSON.stringify(report, null, 2) + '\n', {flag: 'wx'});
        }
        if (droppedSerialBytes) throw new Error(`The worker dropped ${droppedSerialBytes} serial bytes`);
    } finally {
        pc.close();
    }
}

try {
    const {values} = parseArgs({options});
    if (values.help) process.stdout.write(help);
    else await run(values);
} catch (error) {
    console.error(`bw-pc-run: ${error.message}`);
    process.exitCode = 1;
}
