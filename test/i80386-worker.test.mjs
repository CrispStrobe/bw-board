import {test} from 'node:test';
import assert from 'node:assert/strict';
import {MessageChannel, Worker} from 'node:worker_threads';
import {createI80386Worker} from '../src/i80386-worker.js';
import {createI80386Target} from '../src/i80386-target.js';
import {PCAT80386_EXPERIMENTAL} from '../src/experimental/i80386-at-machine.js';

function transport() {
    const runtime = new URL('../src/i80386-worker-runtime.js', import.meta.url);
    const {port1, port2} = new MessageChannel();
    const code = `
        import {workerData} from 'node:worker_threads';
        import {attachI80386Worker} from '${runtime}';
        attachI80386Worker(workerData);
    `;
    const thread = new Worker(new URL('data:text/javascript,' + encodeURIComponent(code)), {
        workerData: port2,
        transferList: [port2]
    });
    const worker = new EventTarget();
    port1.on('message', data => worker.dispatchEvent(new MessageEvent('message', {data})));
    thread.on('error', error => worker.dispatchEvent(Object.assign(new Event('error'), {error})));
    worker.postMessage = data => port1.postMessage(data);
    worker.terminate = () => { port1.close(); return thread.terminate(); };
    return worker;
}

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
    const pc = await createI80386Worker(options, {worker: transport()});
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
    const first = pc.advance(10000);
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
    await assert.rejects(pc.readMemory(0, 4097), /4096/);
    await assert.rejects(pc.advance(10000001), /budget/);
    const pending = pc.snapshot();
    pc.close();
    await assert.rejects(pending, /closed/);
    await assert.rejects(pc.snapshot(), /closed/);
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
    }, {worker: transport()});
    t.after(pc.close);
    assert.deepEqual([...await pc.readMemory(0xf0100, 7)], [...bios.subarray(0x100, 0x107)]);
    const captured = await pc.captureFloppy();
    assert.deepEqual(captured, floppy);
    captured[0] = 0;
    assert.equal((await pc.captureFloppy())[0], 0x55);
    assert.equal(await pc.sendSerial(65), true);
    assert.equal(await pc.keyIn(0x1e), true);
    await pc.resume();
    const result = await pc.advance(1000000, {video: false});
    assert.equal(result.registers.halted, true);
    assert.deepEqual([...result.serial], [65]);
    assert.deepEqual([...await pc.readMemory(0x502, 1)], [0x1e]);
    assert.ok(!Object.hasOwn(result, 'frame'));
    assert.ok(!Object.hasOwn(await pc.snapshot(), 'serial'));
    await assert.rejects(createI80386Worker({
        media: {bios, floppy: new Uint8Array(1)}
    }, {worker: transport()}), /floppy image must be/);
});

test('worker validates a batch before injecting and returns the accepted keyboard prefix', async t => {
    const bios = new Uint8Array(0x10000);
    bios.set([0xea, 0x00, 0x01, 0x00, 0xf0], 0xfff0);
    // CLI; CLD; MOV DI,0500h; MOV CX,16; IN AL,60h; STOSB; LOOP;
    // then read one more byte after the host retries the remainder.
    bios.set([0xfa, 0xfc, 0xbf, 0x00, 0x05, 0xb9, 0x10, 0x00, 0xe4, 0x60,
        0xaa, 0xe2, 0xfb, 0xe4, 0x60, 0xaa, 0xf4], 0x100);
    const pc = await createI80386Worker({media: {bios}}, {worker: transport()});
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

test('worker delivers a PS/2 pointer packet after the guest enables reporting', async t => {
    const bios = new Uint8Array(0x10000);
    bios.set([0xea, 0x00, 0x01, 0x00, 0xf0], 0xfff0);
    // Write D4h to 64h and F4h to 60h, then consume the ACK before
    // accepting three PS/2 bytes from port 60h into RAM.
    bios.set([0xfa, 0xb0, 0xd4, 0xe6, 0x64, 0xb0, 0xf4, 0xe6, 0x60, 0xe4, 0x60,
        0xe4, 0x60, 0xa2, 0x00, 0x05, 0xe4, 0x60, 0xa2, 0x01, 0x05, 0xe4, 0x60, 0xa2, 0x02, 0x05,
        0xf4], 0x100);
    const config = {...PCAT80386_EXPERIMENTAL,
        a20: {...PCAT80386_EXPERIMENTAL.a20, mouse: true, inputBusyCycles: 0}};
    const pc = await createI80386Worker({config, media: {bios}}, {worker: transport()});
    t.after(pc.close);
    assert.equal(pc.inputCapabilities.mouse, true);
    assert.equal(await pc.mouseIn({dx: 2, dy: 3, buttons: 1}), false);
    const bp = await pc.setBreakpoint({kind: 'code', addr: 0xf010b});
    await pc.resume();
    assert.equal((await pc.advance(100000)).haltReason.bp, bp);
    await pc.clearBreakpoint(bp);
    await pc.resume();
    const update = await pc.advance(100000, {inputs: [{kind: 'mouse', dx: 2, dy: 3, buttons: 1}]});
    assert.equal(update.acceptedInputs, 1);
    assert.deepEqual([...await pc.readMemory(0x500, 3)], [0x29, 2, 0xfd]);
});

test('aborting worker ownership cancels initialization and an in-flight slice', async () => {
    const start = new AbortController();
    const initializing = createI80386Worker({}, {worker: transport(), signal: start.signal});
    start.abort(new Error('project changed'));
    await assert.rejects(initializing, /project changed/);

    const lifetime = new AbortController();
    const pc = await createI80386Worker({}, {worker: transport(), signal: lifetime.signal});
    await pc.resume();
    const slicing = pc.advance(10000);
    lifetime.abort(new Error('controller closed'));
    await assert.rejects(slicing, /controller closed/);
    await assert.rejects(pc.snapshot(), /closed/);
});
