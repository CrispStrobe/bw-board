import test from 'node:test';
import assert from 'node:assert/strict';
import {createI80386WorkerSession, i80386PacedFrameBudget, I80386_MAX_FRAME_NS} from '../src/i80386-worker-session.js';

function gate() {
    let resolve, reject;
    const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
    return {promise, resolve, reject};
}

function fakeWorker() {
    const calls = [];
    let status = 'halted';
    const worker = {
        calls,
        inputCapabilities: {keyboard: true, mouse: true},
        async resume() { calls.push('resume'); status = 'running'; return {status}; },
        async pause() { calls.push('pause'); status = 'halted'; return {status}; },
        async reset() { calls.push('reset'); status = 'halted'; return {status}; },
        async advance(budget, options) {
            calls.push([budget, options]);
            return {status, acceptedInputs: options.inputs.length, timeNs: 10n};
        },
        async snapshot() { calls.push('snapshot'); return {status, frame: {width: 80}}; },
        close() { calls.push('close'); }
    };
    return worker;
}

test('one frame request splits execution, retries the refused input suffix, and publishes output once', async () => {
    const pc = fakeWorker();
    const seen = [];
    const session = createI80386WorkerSession(pc, {onUpdate: update => seen.push(update)});
    const keys = [{kind: 'key', byte: 0x1e}, {kind: 'key', byte: 0x9e}];
    assert.ok(session.keyIn(keys[0].byte));
    assert.ok(session.keyIn(keys[1].byte));
    await session.resume();
    const chunks = [
        {acceptedInputs: 1, serial: Uint8Array.of(65)},
        {acceptedInputs: 1, serial: Uint8Array.of(66), frame: {width: 640}}
    ];
    pc.advance = async (budget, options) => {
        pc.calls.push([budget, options]);
        return {status: 'running', ...chunks.shift()};
    };
    const pending = session.pump(16_000_000);
    assert.equal(pending, session.pump(16_000_000));
    const update = await pending;
    assert.deepEqual(pc.calls, ['resume',
        [10_000_000, {video: false, registers: false, inputs: keys}],
        [6_000_000, {video: true, registers: true, inputs: keys.slice(1)}]]);
    assert.equal(seen.length, 2);
    assert.equal(seen[1], update);
    assert.deepEqual(update.serial, Uint8Array.of(65, 66));
    assert.deepEqual(update.frame, {width: 640});
    assert.equal(session.state().pendingInputs, 0);
});

test('elapsed-time pacing agrees across refresh rates and bounds delayed frames', () => {
    for (const rate of [0.5, 1, 2, 4]) {
        for (const hz of [60, 120]) {
            const total = hz * i80386PacedFrameBudget(1000 / hz, rate);
            assert.ok(Math.abs(total - rate * 1e9) <= hz / 2, `${rate}× at ${hz} Hz`);
        }
    }
    assert.equal(i80386PacedFrameBudget(60_000, 1), 32_000_000);
    assert.equal(i80386PacedFrameBudget(60_000, 4), I80386_MAX_FRAME_NS);
});

test('an accelerated frame uses bounded slices and one display snapshot', async () => {
    const pc = fakeWorker();
    const seen = [];
    const session = createI80386WorkerSession(pc, {maxFrameNs: I80386_MAX_FRAME_NS, onUpdate: update => seen.push(update)});
    await session.resume();
    await session.pump(I80386_MAX_FRAME_NS);
    const slices = pc.calls.slice(1);
    assert.equal(slices.length, 8);
    assert.ok(slices.every(([budget]) => budget === 10_000_000));
    assert.deepEqual(slices.map(([, options]) => options.video), [...new Array(7).fill(false), true]);
    assert.equal(seen.length, 2, 'resume plus one frame update');
    await assert.rejects(session.pump(I80386_MAX_FRAME_NS + 1), /frame budget/);
});

test('pause during an accelerated frame stops further slices and still publishes already emitted bytes', async () => {
    const pc = fakeWorker();
    const session = createI80386WorkerSession(pc, {maxFrameNs: I80386_MAX_FRAME_NS});
    await session.resume();
    const entered = gate(), complete = gate();
    pc.advance = () => { entered.resolve(); return complete.promise; };
    const pumping = session.pump(I80386_MAX_FRAME_NS);
    await entered.promise;
    const paused = session.pause();
    complete.resolve({status: 'running', acceptedInputs: 0, serial: Uint8Array.of(65)});
    assert.equal(await pumping, null);
    assert.deepEqual(await paused, {status: 'halted', serial: Uint8Array.of(65)});
    assert.deepEqual(pc.calls, ['resume', 'pause']);
    assert.equal(await session.pump(), null);
});

test('reset ignores a retired frame and keeps input queued for the new guest', async () => {
    const pc = fakeWorker();
    const seen = [];
    const session = createI80386WorkerSession(pc, {onUpdate: update => seen.push(update)});
    await session.resume();
    session.keyIn(0x1e);
    const entered = gate(), complete = gate();
    pc.advance = () => { entered.resolve(); return complete.promise; };
    const pumping = session.pump();
    await entered.promise;
    const reset = session.reset();
    session.keyIn(0x30);
    complete.resolve({status: 'running', acceptedInputs: 1, frame: {width: 320}});
    assert.equal(await pumping, null);
    assert.deepEqual(await reset, {status: 'halted', frame: null});
    assert.equal(session.state().pendingInputs, 1);
    assert.deepEqual(seen, [{status: 'running'}, {status: 'halted', frame: null}]);
});

test('an early debugger halt publishes its reason and final video without a second execution slice', async () => {
    const pc = fakeWorker();
    const session = createI80386WorkerSession(pc);
    await session.resume();
    pc.advance = async () => ({status: 'halted', acceptedInputs: 0, haltReason: {cause: 'breakpoint'}});
    const update = await session.pump();
    assert.deepEqual(update.haltReason, {cause: 'breakpoint'});
    assert.deepEqual(update.frame, {width: 80});
    assert.deepEqual(pc.calls, ['resume', 'snapshot']);
    assert.equal(session.state().intent, 'paused');
});

test('closing a session clears queued inputs and retires the in-flight response', async () => {
    const pc = fakeWorker();
    const seen = [];
    const session = createI80386WorkerSession(pc, {onUpdate: update => seen.push(update)});
    await session.resume();
    const entered = gate(), complete = gate();
    pc.advance = () => { entered.resolve(); return complete.promise; };
    const pumping = session.pump();
    await entered.promise;
    session.keyIn(0x1e);
    session.close();
    complete.reject(new Error('worker closed'));
    assert.equal(await pumping, null);
    assert.equal(seen.length, 1);
    assert.equal(session.state().pendingInputs, 0);
    assert.equal(session.keyIn(0x30), false);
    await assert.rejects(session.resume(), /closed/);
});

test('the host queue and time per frame have fixed limits', async () => {
    const pc = fakeWorker();
    const session = createI80386WorkerSession(pc);
    await session.resume();
    assert.equal(session.keyIn(256), false);
    assert.equal(session.mouseIn({dx: 0.5, dy: 0, buttons: 0}), false);
    for (let i = 0; i < 256; i++) assert.ok(session.keyIn(0x1e));
    assert.equal(session.keyIn(0x30), false);
    await assert.rejects(session.pump(20_000_001), /budget/);
    await session.pump(20_000_000);
    assert.deepEqual(pc.calls.slice(1).map(([, options]) => options.inputs.length), [64, 64]);
    assert.equal(session.state().pendingInputs, 128);
});

test('Controller can read an initial frame and serialize a single UART byte', async () => {
    const pc = fakeWorker();
    pc.sendSerial = async byte => { pc.calls.push(byte); return true; };
    const seen = [];
    const session = createI80386WorkerSession(pc, {onUpdate: update => seen.push(update)});
    const display = session.snapshot();
    const serial = session.sendSerial(65);
    assert.deepEqual((await display).frame, {width: 80});
    assert.equal(await serial, true);
    assert.deepEqual(pc.calls, ['snapshot', 65]);
    assert.deepEqual(seen, [{status: 'halted', frame: {width: 80}}]);
});

test('a Controller frame may omit ordinary register snapshots', async () => {
    const pc = fakeWorker();
    const session = createI80386WorkerSession(pc);
    await session.resume();
    await session.pump(16_000_000, {registers: false});
    assert.deepEqual(pc.calls.slice(1).map(([, options]) => options.registers), [false, false]);
});

test('enhanced keyboard sequences enter the queue atomically and retain byte order', async () => {
    const pc = fakeWorker();
    const session = createI80386WorkerSession(pc);
    await session.resume();
    assert.equal(session.keySequence([0xe0, 256]), false);
    assert.equal(session.keySequence(new Array(2)), false);
    assert.equal(session.state().pendingInputs, 0);
    for (let i = 0; i < 255; i++) assert.ok(session.keyIn(0x1e));
    assert.equal(session.keySequence([0xe0, 0x48]), false);
    assert.equal(session.state().pendingInputs, 255);
    await session.pump(10_000_000);
    assert.ok(session.keySequence([0xe0, 0x48, 0xe0, 0xc8]));
    while (session.state().pendingInputs) await session.pump(10_000_000);
    const received = pc.calls.slice(1).flatMap(([, options]) => options.inputs.map(({byte}) => byte));
    assert.deepEqual(received, [...Array(255).fill(0x1e), 0xe0, 0x48, 0xe0, 0xc8]);
    session.close();
    assert.equal(session.keySequence([0xe0, 0x48]), false);
});

test('a refused direct pointer sample leaves the keyboard queue runnable', async () => {
    const pc = fakeWorker();
    pc.mouseIn = async event => { pc.calls.push(event); return false; };
    const session = createI80386WorkerSession(pc);
    await session.resume();
    assert.equal(await session.sendMouse({dx: 2, dy: 3, buttons: 1}), false);
    assert.ok(session.keyIn(0x30));
    await session.pump(10_000_000);
    assert.deepEqual(pc.calls.at(-1)[1].inputs, [{kind: 'key', byte: 0x30}]);
    assert.equal(session.state().pendingInputs, 0);
});
