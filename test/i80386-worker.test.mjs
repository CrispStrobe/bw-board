import {test} from 'node:test';
import assert from 'node:assert/strict';
import {MessageChannel, Worker} from 'node:worker_threads';
import {createI80386Worker} from '../src/i80386-worker.js';
import {createI80386Target} from '../src/i80386-target.js';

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
    const pc = await createI80386Worker({
        nativeBlocks: true, media: {bios, floppy: new Uint8Array(368640)}
    }, {worker: transport()});
    t.after(pc.close);
    assert.deepEqual([...await pc.readMemory(0xf0100, 7)], [...bios.subarray(0x100, 0x107)]);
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
