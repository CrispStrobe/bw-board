import {test} from 'node:test';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {createNodeI80386Worker} from '../scripts/lib/i80386-worker-node.mjs';
import {createI80386Worker} from '../src/i80386-worker.js';
import {createI80386Target} from '../src/i80386-target.js';
import {PCAT80386_EXPERIMENTAL} from '../src/experimental/i80386-at-machine.js';
import {floppyWriteRom} from './fixtures/i80386-floppy-write-rom.mjs';
import {protectedLoopRom} from './fixtures/i80386-protected-loop-rom.mjs';
import {createI80386FloppyFromFiles, readI80386FloppyFiles} from '../src/i80386-blank-floppy.js';

function program() {
    const rom = new Uint8Array(0x10000);
    rom.set([0xea, 0x00, 0x01, 0x00, 0xf0], 0xfff0);
    rom.set([
        0xfa, 0xb8, 0x34, 0x12, 0xa3, 0x00, 0x05, 0x40, // Write RAM, then INC AX.
        0x89, 0xc3, 0xba, 0xd8, 0x03, 0xb0, 0x09, 0xee, // Save AX and enable CGA text.
        0xba, 0x00, 0xb8, 0x8e, 0xc2,                   // MOV ES,B800h.
        0x26, 0xc7, 0x06, 0x00, 0x00, 0x41, 0x07,       // Write 'A' in light grey.
        0x89, 0xd8, 0xf4
    ], 0x100);
    return rom;
}

test('worker owns persistent CPU and RAM, with the same breakpoint and reset state as the direct target', async t => {
    const rom = program();
    const options = {media: {bios: rom}};
    const {target, adapter} = await createI80386Target({});
    adapter.loadBiosRom(rom);
    adapter.machine.reset();
    const pc = await createI80386Worker(options, {worker: createNodeI80386Worker()});
    t.after(pc.close);
    const initial = await pc.snapshot();
    assert.deepEqual(initial.registers, target.regs());
    assert.ok(Object.hasOwn(initial, 'frame'));
    assert.ok(!Object.hasOwn(await pc.snapshot(), 'frame'));
    const spec = {kind: 'code', addr: 0xf0107};
    const id = await pc.setBreakpoint(spec);
    target.setBreakpoint(spec);
    target.run();
    await pc.resume();
    const intermediate = await pc.advance(1, {video: false, registers: false});
    assert.equal(intermediate.status, 'running');
    assert.equal(Object.hasOwn(intermediate, 'registers'), false);
    assert.equal(target.runFor(1), intermediate.reason);
    const first = pc.advance(10000, {registers: false});
    await assert.rejects(pc.snapshot(), /in flight/);
    const stop = await first;
    assert.equal(stop.reason, target.runFor(10000));
    assert.deepEqual(stop.registers, target.regs());
    assert.equal(stop.registers.pc, spec.addr);
    assert.deepEqual(stop.haltReason, {cause: 'breakpoint', bp: id});
    assert.ok(stop.timeNs > initial.timeNs);
    assert.deepEqual([...await pc.readMemory(0x500, 2)], [0x34, 0x12]);
    await pc.clearBreakpoint(id);
    await pc.resume();
    const done = await pc.advance(10000);
    assert.equal(done.registers.eax, 0x1235);
    assert.equal(done.registers.halted, true);
    assert.ok(done.frame?.rgba instanceof Uint8ClampedArray);
    assert.notDeepEqual(done.frame.rgba, initial.frame?.rgba);
    assert.ok(!Object.hasOwn(await pc.snapshot(), 'frame'));
    assert.equal((await pc.pause()).status, 'halted');
    const reset = await pc.reset();
    assert.equal(reset.registers.pc, initial.registers.pc);
    assert.equal(reset.registers.halted, false);
    await pc.resume();
    const stepped = await pc.stepInstruction();
    assert.equal(stepped.status, 'halted');
    assert.equal(stepped.haltReason.cause, 'step');
    assert.equal(stepped.registers.pc, 0xf0100);
    assert.equal(stepped.registers.cpuCycles, reset.registers.cpuCycles + 1);

    await assert.rejects(pc.readMemory(0, 4097), /4096/);
    await assert.rejects(pc.advance(10000001), /budget/);
    const pending = pc.snapshot();
    pc.close();
    await assert.rejects(pending, /closed/);
    await assert.rejects(pc.snapshot(), /closed/);
});

test('worker counts real protected-mode WASM batches and resets the counters', async t => {
    const media = {bios: protectedLoopRom()};
    const fast = await createI80386Worker({media, nativeBlocks: true}, {worker: createNodeI80386Worker()});
    t.after(fast.close);
    const slow = await createI80386Worker({media}, {worker: createNodeI80386Worker()});
    t.after(slow.close);
    const initial = {backend: 'wasm', wasmSteps: 0, wasmBatches: 0};
    assert.deepEqual((await fast.resume()).execution, initial);
    await slow.resume();

    const update = await fast.advance(1_000_000, {video: false, registers: false});
    assert.equal(update.registers, undefined);
    assert.ok(update.execution.wasmBatches > 0);
    assert.ok(update.execution.wasmSteps > update.execution.wasmBatches);
    const reference = await slow.advance(1_000_000, {video: false});
    assert.deepEqual(reference.execution, {backend: 'interpreter', wasmSteps: 0, wasmBatches: 0});
    assert.equal(reference.registers.ecx, 0x12345678);
    assert.equal(reference.registers.protectedMode, true);
    assert.equal(reference.timeNs, update.timeNs);
    const paused = await fast.pause();
    assert.deepEqual(paused.execution, update.execution);
    assert.deepEqual(paused.registers, reference.registers);

    assert.deepEqual((await fast.reset()).execution, initial);
    await fast.resume();
    const restarted = await fast.advance(1_000_000, {video: false});
    assert.ok(restarted.execution.wasmSteps > 0);
    assert.ok(restarted.execution.wasmSteps <= restarted.registers.cpuCycles);
    assert.ok(restarted.execution.wasmBatches <= restarted.execution.wasmSteps);
});

test('worker loads BIOS and floppy media, receives keyboard input and publishes UART output once', async t => {
    const bios = new Uint8Array(0x10000);
    // Jump to F000, echo COM1 input, then copy the 8042 scancode to RAM.
    bios.set([0xea, 0x00, 0x01, 0x00, 0xf0], 0xfff0);
    bios.set([0xfa, 0xba, 0xf8, 0x03, 0xec, 0xee, 0xe4, 0x60, 0xa2, 0x02, 0x05, 0xf4], 0x100);
    const floppy = new Uint8Array(368640);
    floppy[0] = 0x55;
    const pc = await createI80386Worker({
        nativeBlocks: true, media: {bios, floppy}
    }, {worker: createNodeI80386Worker()});
    t.after(pc.close);
    assert.deepEqual([...await pc.readMemory(0xf0100, 7)], [...bios.subarray(0x100, 0x107)]);
    const captured = await pc.captureFloppy();
    assert.deepEqual(captured, floppy);
    captured[0] = 0;
    assert.equal((await pc.captureFloppy())[0], 0x55);
    assert.equal(await pc.sendSerial(65), true);
    assert.equal(await pc.sendSerial(66), false, "full COM1 must keep the original byte");
    assert.equal(await pc.keyIn(0x1e), true);
    await pc.resume();
    const result = await pc.advance(1000000, {video: false});
    assert.equal(result.registers.halted, true);
    assert.deepEqual([...result.serial], [65]);
    assert.deepEqual([...await pc.readMemory(0x502, 1)], [0x1e]);
    assert.ok(!Object.hasOwn(result, 'frame'));
    assert.ok(!Object.hasOwn(await pc.snapshot(), 'serial'));
    assert.equal(await pc.sendSerial(66), true, "draining COM1 makes room for a retry");
    await assert.rejects(createI80386Worker({
        media: {bios, floppy: new Uint8Array(1)}
    }, {worker: createNodeI80386Worker()}), /floppy image must be/);
});

test('worker replaces only idle floppy media and signals the live guest', async t => {
    const bios = new Uint8Array(0x10000);
    bios.set([0xea, 0x00, 0x01, 0x00, 0xf0], 0xfff0);
    const waitForKey = code => [0xe4, 0x60, 0x3c, code, 0x75, 0xfa];
    const sendFdc = byte => [0xb0, byte, 0xee];
    bios.set([
        0xfa, 0xba, 0xf2, 0x03, ...sendFdc(0x1c), // Enable controller and the A: motor.
        0xba, 0xf5, 0x03, ...sendFdc(0x03), // Begin SPECIFY and leave its FIFO incomplete.
        ...waitForKey(0x30),
        ...sendFdc(0xdf), ...sendFdc(0x03),
        ...sendFdc(0x0f), ...sendFdc(0x00), ...sendFdc(0x01), // Seek one track to clear DISK CHANGE.
        ...waitForKey(0x2e),
        0xb9, 0x05, 0x00, // Sense the four reset interrupts and the seek completion.
        ...sendFdc(0x08), 0xec, 0xec, 0xe2, 0xf9,
        0xba, 0xf7, 0x03, 0xec, 0xa2, 0x00, 0x05, // Store DIR before change.
        ...waitForKey(0x20),
        0xec, 0xa2, 0x01, 0x05, // Store DIR after change.
        0xba, 0xf5, 0x03,
        ...[0x46, 0, 1, 0, 1, 2, 1, 0x1b, 0xff].flatMap(sendFdc), // Read track 1, sector 1 using PIO.
        0xec, 0xa2, 0x02, 0x05, 0xf4 // Store the first byte and leave the transfer active.
    ], 0x100);
    const floppy = new Uint8Array(368640).fill(0x55);
    const next = new Uint8Array(1474560).fill(0x42);
    const pc = await createI80386Worker({media: {bios, floppy}}, {worker: createNodeI80386Worker()});
    t.after(pc.close);

    await pc.resume();
    await assert.rejects(pc.replaceFloppy(next), /Pause the guest/);
    await pc.advance(1000000, {video: false});
    await pc.pause();
    await assert.rejects(pc.replaceFloppy(next), /drive is busy/);
    await pc.resume();
    assert.equal(await pc.keyIn(0x30), true);
    await pc.advance(1000000, {video: false});
    await pc.pause();
    await assert.rejects(pc.replaceFloppy(next), /drive is busy/, 'await the seek result');
    await pc.resume();
    assert.equal(await pc.keyIn(0x2e), true);
    await pc.advance(1000000, {video: false});
    const before = await pc.pause();
    assert.deepEqual([...await pc.readMemory(0x500, 2)], [0x7f, 0]);
    await assert.rejects(pc.replaceFloppy([0]), /Uint8Array/);
    await assert.rejects(pc.replaceFloppy(Uint8Array.of(0)), /floppy image must be/);
    assert.deepEqual(await pc.captureFloppy(), floppy);

    await pc.replaceFloppy(next);
    assert.deepEqual((await pc.snapshot()).registers, before.registers);
    assert.deepEqual(await pc.captureFloppy(), next);
    assert.equal(next.byteLength, 1474560, 'replacement keeps ownership of the supplied buffer');
    await pc.resume();
    assert.equal(await pc.keyIn(0x20), true);
    await pc.advance(1000000, {video: false});
    assert.deepEqual([...await pc.readMemory(0x500, 3)], [0x7f, 0xff, 0x42]);
    await pc.pause();
    await assert.rejects(pc.replaceFloppy(floppy), /drive is busy/, 'await the outstanding sector read');
    await assert.rejects(pc.ejectFloppy(), /drive is busy/, 'keep the disk during the outstanding read');
    await pc.reset();
    assert.deepEqual(await pc.captureFloppy(), next, 'reset cancels the active transfer and keeps the disk');
});

test('worker ejects an idle disk and the running guest sees an empty drive', async t => {
    const bios = new Uint8Array(0x10000);
    bios.set([0xea, 0x00, 0x01, 0x00, 0xf0], 0xfff0);
    const waitForKey = code => [0xe4, 0x60, 0x3c, code, 0x75, 0xfa];
    const readId = [0xb0, 0x0a, 0xee, 0x30, 0xc0, 0xee];
    bios.set([
        0xfa, 0xba, 0xf2, 0x03, 0xb0, 0x1c, 0xee, // Release reset and power the drive motor.
        0xba, 0xf5, 0x03, ...readId, 0xec, 0xa2, 0x00, 0x05, // Store ST0 with media present.
        0xb9, 0x06, 0x00, 0xec, 0xe2, 0xfd, // Drain the result FIFO.
        ...waitForKey(0x30),
        ...readId, 0xec, 0xa2, 0x01, 0x05, 0xec, 0xa2, 0x02, 0x05, 0xf4 // ST0 and ST1 after ejection.
    ], 0x100);
    const floppy = new Uint8Array(368640).fill(0x55);
    const pc = await createI80386Worker({media: {bios, floppy}}, {worker: createNodeI80386Worker()});
    t.after(pc.close);

    await pc.resume();
    await assert.rejects(pc.ejectFloppy(), /Pause the guest/);
    await pc.advance(1000000, {video: false});
    const before = await pc.pause();
    assert.deepEqual([...await pc.readMemory(0x500, 3)], [0, 0, 0]);
    assert.deepEqual(await pc.captureFloppy(), floppy);
    await pc.ejectFloppy();
    await pc.ejectFloppy();
    assert.deepEqual((await pc.snapshot()).registers, before.registers);
    await assert.rejects(pc.captureFloppy(), /No floppy is mounted/);

    await pc.resume();
    assert.equal(await pc.keyIn(0x30), true);
    await pc.advance(1000000, {video: false});
    assert.deepEqual([...await pc.readMemory(0x500, 3)], [0, 0x48, 0x01], 'drive reports not ready and missing address mark');
    await pc.reset();
    await assert.rejects(pc.captureFloppy(), /No floppy is mounted/);
    await pc.replaceFloppy(floppy);
    assert.deepEqual(await pc.captureFloppy(), floppy);
});

test('guest floppy writes honor per-mount protection and keep it through reset', async t => {
    const floppy = new Uint8Array(368640).fill(0xcc);
    const pc = await createI80386Worker({
        floppyWriteProtected: true, media: {bios: floppyWriteRom(), floppy}
    }, {worker: createNodeI80386Worker()});
    t.after(pc.close);

    async function runGuestWrite(expected, revision) {
        await pc.resume();
        const result = await pc.advance(10000000, {video: false});
        assert.equal(result.registers.halted, true);
        assert.equal(new TextDecoder().decode(result.serial), expected);
        assert.equal(result.floppyWriteRevision, revision);
        await pc.pause();
        return pc.captureFloppy();
    }

    assert.deepEqual(await runGuestWrite('2', 0), floppy);
    await pc.reset();
    assert.deepEqual(await runGuestWrite('2', 0), floppy, 'reset does not change write protection');

    // With no options the new image is writable, even after a protected mount.
    await pc.replaceFloppy(floppy);
    await pc.reset();
    const written = await runGuestWrite('0', 1);
    const expected = floppy.slice();
    expected.fill(0x5a, 0, 512);
    assert.deepEqual(written, expected);
    assert.equal((await pc.reset()).floppyWriteRevision, 1, 'reset keeps the write revision of the mounted disk');

    await pc.replaceFloppy(floppy, {writeProtected: true});
    await assert.rejects(pc.replaceFloppy(written, {writeProtected: 'false'}), /requires a boolean/);
    await pc.reset();
    assert.deepEqual(await runGuestWrite('2', 0), floppy);
    await pc.ejectFloppy();
    assert.equal((await pc.snapshot()).floppyWriteRevision, 0);
});

test('Worker reports a pending floppy write before the first sector commits', async t => {
    const floppy = new Uint8Array(368640).fill(0xcc);
    const bios = floppyWriteRom();
    const beforePayload = Buffer.from(bios).indexOf(Buffer.from([0xb9, 0, 2, 0xb0, 0x5a, 0xee]));
    assert.ok(beforePayload >= 0x100);
    const pc = await createI80386Worker({media: {bios, floppy}}, {worker: createNodeI80386Worker()});
    t.after(pc.close);
    assert.equal((await pc.snapshot()).floppyWritePending, false);
    const breakpoint = await pc.setBreakpoint({kind: 'code', addr: 0xf0000 + beforePayload});
    await pc.resume();
    const pending = await pc.advance(10000000);
    assert.equal(pending.haltReason.bp, breakpoint);
    assert.equal(pending.floppyWriteRevision, 0);
    assert.equal(pending.floppyWritePending, true);
    await assert.rejects(pc.captureFloppy(), /drive is busy/);
    await pc.clearBreakpoint(breakpoint);
    await pc.resume();
    const completed = await pc.advance(10000000);
    assert.equal(completed.floppyWritePending, false);
    assert.equal(completed.floppyWriteRevision, 1);
    const written = await pc.captureFloppy();
    assert.deepEqual(written.subarray(0, 512), new Uint8Array(512).fill(0x5a));
});

test('extracts file bytes written by the guest to the mounted floppy', async t => {
    const floppy = await createI80386FloppyFromFiles(360,
        [{name: 'output.txt', bytes: new Uint8Array(32)}], async file => file);
    const pc = await createI80386Worker({
        media: {bios: floppyWriteRom({head: 1, sector: 4}), floppy} // LBA 12, cluster 2.
    }, {worker: createNodeI80386Worker()});
    t.after(pc.close);
    await pc.resume();
    const update = await pc.advance(10000000, {video: false});
    assert.equal(update.registers.halted, true);
    assert.equal(new TextDecoder().decode(update.serial), '0');
    await pc.pause();
    const files = readI80386FloppyFiles(await pc.captureFloppy());
    assert.deepEqual(files, [{name: 'OUTPUT.TXT', bytes: new Uint8Array(32).fill(0x5a)}]);
    assert.deepEqual(readI80386FloppyFiles(floppy)[0].bytes, new Uint8Array(32));
});

test('worker validates a batch before injecting and returns the accepted keyboard prefix', async t => {
    const bios = new Uint8Array(0x10000);
    bios.set([0xea, 0x00, 0x01, 0x00, 0xf0], 0xfff0);
    // CLI; CLD; MOV DI,0500h; MOV CX,16; IN AL,60h; STOSB; LOOP;
    // then read one more byte after the host retries the remainder.
    bios.set([0xfa, 0xfc, 0xbf, 0x00, 0x05, 0xb9, 0x10, 0x00, 0xe4, 0x60,
        0xaa, 0xe2, 0xfb, 0xe4, 0x60, 0xaa, 0xf4], 0x100);
    const pc = await createI80386Worker({media: {bios}}, {worker: createNodeI80386Worker()});
    t.after(pc.close);
    assert.equal(pc.inputCapabilities.keyboard, true);
    const inputs = Array.from({length: 17}, (_, byte) => ({kind: 'key', byte: byte + 1}));
    await assert.rejects(pc.advance(1, {inputs: [inputs[0], {kind: 'key', byte: 256}]}), /64 valid/);
    const admit = await pc.advance(1, {inputs});
    assert.equal(admit.acceptedInputs, 16);
    assert.equal(await pc.keyIn(18), false);
    const breakpoint = await pc.setBreakpoint({kind: 'code', addr: 0xf010d});
    await pc.resume();
    assert.equal((await pc.advance(100000)).haltReason.bp, breakpoint);
    await pc.clearBreakpoint(breakpoint);
    await pc.resume();
    assert.equal((await pc.advance(100000, {inputs: inputs.slice(admit.acceptedInputs)})).acceptedInputs, 1);
    assert.deepEqual([...await pc.readMemory(0x500, 17)], inputs.map(({byte}) => byte));
});

test('worker delivers a PS/2 pointer packet after the guest enables 2:1 scaling and reporting', async t => {
    const bios = new Uint8Array(0x10000);
    bios.set([0xea, 0x00, 0x01, 0x00, 0xf0], 0xfff0);
    // Send E7h and F4h through the 8042, consuming each ACK
    // before copying three PS/2 movement bytes into RAM.
    bios.set([0xfa,
        0xb0, 0xd4, 0xe6, 0x64, 0xb0, 0xe7, 0xe6, 0x60, 0xe4, 0x60,
        0xb0, 0xd4, 0xe6, 0x64, 0xb0, 0xf4, 0xe6, 0x60, 0xe4, 0x60,
        0xe4, 0x60, 0xa2, 0x00, 0x05, 0xe4, 0x60, 0xa2, 0x01, 0x05, 0xe4, 0x60, 0xa2, 0x02, 0x05,
        0xf4], 0x100);
    const config = {...PCAT80386_EXPERIMENTAL,
        a20: {...PCAT80386_EXPERIMENTAL.a20, mouse: true, inputBusyCycles: 0}};
    const pc = await createI80386Worker({config, media: {bios}}, {worker: createNodeI80386Worker()});
    t.after(pc.close);
    assert.equal(pc.inputCapabilities.mouse, true);
    assert.equal(await pc.mouseIn({dx: 2, dy: 4, buttons: 1}), true);
    const bp = await pc.setBreakpoint({kind: 'code', addr: 0xf0115});
    await pc.resume();
    assert.equal((await pc.advance(100000)).haltReason.bp, bp);
    await pc.clearBreakpoint(bp);
    await pc.resume();
    const update = await pc.advance(100000, {inputs: [{kind: 'mouse', dx: 2, dy: 4, buttons: 1}]});
    assert.equal(update.acceptedInputs, 1);
    assert.deepEqual([...await pc.readMemory(0x500, 3)], [0x29, 1, 0xfa]);
});

test('worker reports mouse backpressure and accepts the retried packet after draining', async t => {
    const bios = new Uint8Array(0x10000);
    bios.set([0xea, 0, 1, 0, 0xf0], 0xfff0);
    bios.set([
        0xfa, 0xb0, 0xd4, 0xe6, 0x64, 0xb0, 0xf4, 0xe6, 0x60, 0xe4, 0x60, // Enable reporting and read ACK.
        0xfc, 0xbf, 0, 5, 0xb9, 3, 0, 0xe4, 0x60, 0xaa, 0xe2, 0xfb, // Store first packet at 0500h.
        0xb9, 3, 0, 0xe4, 0x60, 0xaa, 0xe2, 0xfb, 0xf4 // Store second packet, then halt.
    ], 0x100);
    const config = {...PCAT80386_EXPERIMENTAL,
        a20: {...PCAT80386_EXPERIMENTAL.a20, mouse: true, queueLimit: 3, inputBusyCycles: 0}};
    const pc = await createI80386Worker({config, media: {bios}}, {worker: createNodeI80386Worker()});
    t.after(pc.close);
    const first = {dx: 1, dy: 0, buttons: 0};
    const second = {dx: 2, dy: 3, buttons: 1};
    const options = {reportBusy: true};
    assert.equal(await pc.mouseIn(first, options), true);
    const beforeFirst = await pc.setBreakpoint({kind: 'code', addr: 0xf010b});
    const beforeSecond = await pc.setBreakpoint({kind: 'code', addr: 0xf0117});
    await pc.resume();
    assert.equal((await pc.advance(100000)).haltReason.bp, beforeFirst);
    await pc.clearBreakpoint(beforeFirst);
    assert.equal(await pc.mouseIn(first, options), true);
    assert.equal(await pc.mouseIn(second), false);
    assert.equal(await pc.mouseIn(second, options), 'busy');
    await pc.resume();
    assert.equal((await pc.advance(100000)).haltReason.bp, beforeSecond);
    await pc.clearBreakpoint(beforeSecond);
    assert.equal(await pc.mouseIn(second, options), true);
    await pc.resume();
    await pc.advance(100000);
    assert.deepEqual([...await pc.readMemory(0x500, 6)], [8, 1, 0, 9 | 0x20, 2, 0xfd]);
});

for (const [mode, command] of [['remote mode', 0xf0], ['disabled streaming', 0xf5]]) {
    test(`guest polling in ${mode} reads accumulated pointer input through the Worker`, async t => {
        const bios = new Uint8Array(0x10000);
        bios.set([0xea, 0, 1, 0, 0xf0], 0xfff0);
        const poll = [
            0xb0, 0xd4, 0xe6, 0x64, 0xb0, 0xeb, 0xe6, 0x60, // Read Data through the controller.
            0xb9, 4, 0, 0xe4, 0x60, 0xaa, 0xe2, 0xfb // Store ACK and packet.
        ];
        bios.set([
            0xfa, 0xb0, 0xd4, 0xe6, 0x64, 0xb0, command, 0xe6, 0x60, 0xe4, 0x60, // Configure polling, read ACK.
            0xfc, 0xbf, 0, 5, ...poll, ...poll, 0xf4
        ], 0x100);
        const config = {...PCAT80386_EXPERIMENTAL,
            a20: {...PCAT80386_EXPERIMENTAL.a20, mouse: true, inputBusyCycles: 0}};
        const pc = await createI80386Worker({config, media: {bios}}, {worker: createNodeI80386Worker()});
        t.after(pc.close);
        const beforePoll = await pc.setBreakpoint({kind: 'code', addr: 0xf010b});
        await pc.resume();
        assert.equal((await pc.advance(100000)).haltReason.bp, beforePoll);
        await pc.clearBreakpoint(beforePoll);
        assert.equal(await pc.mouseIn({dx: 10, dy: -7, buttons: 1}), true);
        assert.equal(await pc.mouseIn({dx: -2, dy: 4, buttons: 2}), true);
        await pc.resume();
        await pc.advance(100000);
        assert.deepEqual([...await pc.readMemory(0x500, 8)], [0xfa, 0x0a, 8, 3, 0xfa, 0x0a, 0, 0]);
    });
}

test('guest PS/2 wrap diagnostics echo aux bytes and resume streaming through the Worker', async t => {
    const bios = new Uint8Array(0x10000);
    bios.set([0xea, 0, 1, 0, 0xf0], 0xfff0);
    const command = byte => [0xb0, 0xd4, 0xe6, 0x64, 0xb0, byte, 0xe6, 0x60, 0xe4, 0x60, 0xaa];
    const enter = [0xfa, 0xfc, 0xbf, 0, 5, ...command(0xf4), ...command(0xee)];
    const wrap = [0xe4, 0x64, 0xaa, ...command(0x39), ...command(0xe9), ...command(0xec)];
    bios.set([...enter, ...wrap, 0xe4, 0x60, 0xaa, 0xe4, 0x60, 0xaa, 0xe4, 0x60, 0xaa, 0xf4], 0x100);
    const config = {...PCAT80386_EXPERIMENTAL,
        a20: {...PCAT80386_EXPERIMENTAL.a20, mouse: true, inputBusyCycles: 0}};
    const pc = await createI80386Worker({config, media: {bios}}, {worker: createNodeI80386Worker()});
    t.after(pc.close);
    const beforeEcho = await pc.setBreakpoint({kind: 'code', addr: 0xf0100 + enter.length});
    const afterEcho = await pc.setBreakpoint({kind: 'code', addr: 0xf0100 + enter.length + wrap.length});
    await pc.resume();
    assert.equal((await pc.advance(100000)).haltReason.bp, beforeEcho);
    await pc.clearBreakpoint(beforeEcho);
    assert.equal(await pc.mouseIn({dx: 5, dy: 2, buttons: 1}), false);
    await pc.resume();
    assert.equal((await pc.advance(100000)).haltReason.bp, afterEcho);
    await pc.clearBreakpoint(afterEcho);
    assert.equal(await pc.mouseIn({dx: 2, dy: 3, buttons: 1}), true);
    await pc.resume();
    await pc.advance(100000);
    const [enable, entered, status, echoed, statusEcho, exited, ...packet] = await pc.readMemory(0x500, 9);
    assert.deepEqual([enable, entered, echoed, statusEcho, exited], [0xfa, 0xfa, 0x39, 0xe9, 0xfa]);
    assert.equal(status & 1, 0);
    assert.deepEqual(packet, [0x29, 2, 0xfd]);
});

test('aborting worker ownership cancels initialization and an in-flight slice', async () => {
    const start = new AbortController();
    const initializing = createI80386Worker({}, {worker: createNodeI80386Worker(), signal: start.signal});
    start.abort(new Error('project changed'));
    await assert.rejects(initializing, /project changed/);

    const lifetime = new AbortController();
    const pc = await createI80386Worker({}, {worker: createNodeI80386Worker(), signal: lifetime.signal});
    await pc.resume();
    const slicing = pc.advance(10000);
    lifetime.abort(new Error('controller closed'));
    await assert.rejects(slicing, /controller closed/);
    await assert.rejects(pc.snapshot(), /closed/);
});


test('WASM-enabled Worker refuses an active ATA transfer and exports the completed guest write', async t => {
    const bios = new Uint8Array(0x10000);
    bios.set([0xea, 0x00, 0x01, 0x00, 0xf0], 0xfff0);
    const program = [
        0xfa, 0xba, 0xf6, 0x01, 0xb0, 0xa0, 0xee, // ATA master, head 0.
        0x4a, 0x30, 0xc0, 0xee, 0x4a, 0xee, 0x4a, 0xb0, 1, 0xee, 0x4a, 0xee, // CHS 0/0/1, count 1.
        0xba, 0xf7, 1, 0xb0, 0x30, 0xee, 0xec, 0xa8, 8, 0x74, 0xfb, // Write sector and wait for DRQ.
        0xba, 0xf0, 1, 0xb8, 0x42, 0x57, 0xb9, 0, 1, 0xef, 0xe2, 0xfd, 0xf4 // Write 256 words.
    ];
    bios.set(program, 0x100);
    const hdd = new Uint8Array(4 * 17 * 512).fill(0xcc);
    const pc = await createI80386Worker({media: {bios, hdd}, nativeBlocks: true}, {worker: createNodeI80386Worker()});
    t.after(pc.close);
    const bp = await pc.setBreakpoint({kind: 'code', addr: 0xf0100 + program.indexOf(0xef)});
    await pc.resume();
    assert.equal((await pc.snapshotAtaMaster()).refused.code, 'snapshot-running');
    const pending = await pc.advance(1_000_000);
    assert.equal(pending.haltReason.bp, bp);
    assert.equal(pending.ataWritePending, true);
    assert.equal(pending.ataMasterWriteRevision, 0);
    assert.equal((await pc.snapshotAtaMaster()).refused.code, 'snapshot-ata-busy');
    await pc.clearBreakpoint(bp);
    await pc.resume();
    await pc.advance(1_000_000);
    const committed = await pc.pause();
    assert.equal(committed.ataWritePending, false);
    assert.equal(committed.ataMasterWriteRevision, 1);
    const snapshot = await pc.snapshotAtaMaster();
    assert.equal(snapshot.refused, undefined);
    assert.equal(snapshot.byteLength, hdd.length);
    assert.deepEqual(snapshot.geometry, {cylinders: 1, heads: 4, sectors: 17});
    const expected = hdd.slice();
    for (let i = 0; i < 512; i += 2) expected.set([0x42, 0x57], i);
    assert.deepEqual(snapshot.bytes, expected);
    assert.equal(snapshot.sha256, createHash('sha256').update(expected).digest('hex'));
    assert.ok(hdd.every(byte => byte === 0xcc));
    snapshot.bytes[0] = 0xff;
    assert.equal((await pc.snapshotAtaMaster()).bytes[0], 0x42);
    const reset = await pc.reset();
    assert.equal(reset.ataMasterWriteRevision, 1);
    assert.equal(reset.ataWritePending, false);
});

test('the functional VGA Worker exposes boot order to the guest after reset', async t => {
    const bios = new Uint8Array(0x10000);
    bios.set([0xea, 0x00, 0x01, 0x00, 0xf0], 0xfff0);
    // Read CMOS 3Dh through ports 70h/71h, write it to RAM, then halt.
    bios.set([0xfa, 0xb0, 0x3d, 0xe6, 0x70, 0xe4, 0x71, 0xa2, 0x00, 0x05, 0xf4], 0x100);
    for (const [bootOrder, expected] of [[undefined, 0x21], ['disk-first', 0x12]]) {
        const pc = await createI80386Worker({profile: 'freedos-vga', bootOrder, media: {bios}},
            {worker: createNodeI80386Worker()});
        t.after(pc.close);
        for (let boot = 0; boot < 2; boot++) {
            await pc.resume();
            await pc.advance(1_000_000);
            assert.deepEqual([...await pc.readMemory(0x500, 1)], [expected]);
            await pc.reset();
        }
    }
    await assert.rejects(createI80386Worker({bootOrder: 'disk-first', media: {bios}},
        {worker: createNodeI80386Worker()}), /requires the freedos-vga profile/);
    await assert.rejects(createI80386Worker({profile: 'freedos-vga', bootOrder: 'usb-first', media: {bios}},
        {worker: createNodeI80386Worker()}), /must be floppy-first or disk-first/);
});
