import {I80386_SLICE_NS, I80386_INPUTS_PER_SLICE} from './i80386-worker-protocol.js';

const FRAME_NS = Math.round(1e9 / 60);
const DEFAULT_MAX_FRAME_NS = 2 * I80386_SLICE_NS;
export const I80386_MAX_FRAME_NS = 8 * I80386_SLICE_NS;

// A delayed repaint gets one bounded burst, so background time never
// turns into a backlog of simulated instructions when the player returns.
export function i80386PacedFrameBudget(elapsedMs, rate) {
    const elapsedNs = Math.round(Math.min(elapsedMs, 32) * rate * 1_000_000);
    return Math.max(1, Math.min(I80386_MAX_FRAME_NS, elapsedNs));
}
const INPUT_CAPACITY = 256;
const SERIAL_CAPACITY = 8192;
const isKeyByte = byte => Number.isInteger(byte) && byte >= 0 && byte <= 255;

/**
 * Drive a functional PC worker on a host's frame clock. Owns the client until
 * close(), with at most one frame outstanding. All controls run between slices.
 */
export function createI80386WorkerSession(pc, {onUpdate = () => {}, maxFrameNs = DEFAULT_MAX_FRAME_NS} = {}) {
    if (!Number.isSafeInteger(maxFrameNs) || maxFrameNs < 1 || maxFrameNs > I80386_MAX_FRAME_NS) {
        throw new RangeError(`386 worker frame ceiling must be 1–${I80386_MAX_FRAME_NS} ns`);
    }
    let intent = 'stopped', epoch = 0, closed = false, inFlight = null;
    let tail = Promise.resolve();
    let resetEpoch = 0, dropped = 0, serial = [], frame;
    const inputs = [];

    function remember(update) {
        if (Object.hasOwn(update, 'frame')) frame = update.frame;
        if (update.serial) {
            const remaining = SERIAL_CAPACITY - serial.length;
            serial.push(...update.serial.subarray(0, remaining));
            dropped += Math.max(0, update.serial.length - remaining);
        }
        dropped += update.droppedSerialBytes ?? 0;
    }

    function publish(update) {
        const {serial: ignoredSerial, droppedSerialBytes: ignoredDropped, ...state} = update;
        if (frame !== undefined) state.frame = frame;
        if (serial.length) state.serial = Uint8Array.from(serial);
        if (dropped) state.droppedSerialBytes = dropped;
        serial = [];
        dropped = 0;
        frame = undefined;
        onUpdate(state);
        return state;
    }

    function submit(operation) {
        if (closed) return Promise.reject(new Error('386 worker session closed'));
        const pending = tail.then(async () => {
            if (closed) return null;
            try {
                return await operation();
            } catch (error) {
                if (closed) return null;
                throw error;
            }
        });
        tail = pending.catch(() => {});
        return pending;
    }

    function change(next, operation, reset = false) {
        if (closed) return Promise.reject(new Error('386 worker session closed'));
        intent = next;
        const turn = ++epoch;
        if (reset) {
            resetEpoch++;
            inputs.length = 0;
            serial = [];
            dropped = 0;
            frame = null;
        }
        const generation = resetEpoch;
        return submit(async () => {
            const update = await operation();
            if (closed || generation !== resetEpoch) return null;
            remember(update);
            return turn === epoch ? publish(update) : null;
        }).catch(error => {
            if (turn === epoch) intent = 'paused';
            throw error;
        });
    }

    function pump(budgetNs = Math.min(FRAME_NS, maxFrameNs), {video = true, registers = true} = {}) {
        if (!Number.isSafeInteger(budgetNs) || budgetNs < 1 || budgetNs > maxFrameNs) {
            return Promise.reject(new RangeError(`386 worker frame budget must be 1–${maxFrameNs} ns`));
        }
        if (closed || intent !== 'running') return Promise.resolve(null);
        if (inFlight) return inFlight;
        const turn = epoch, generation = resetEpoch;
        inFlight = submit(async () => {
            let update;
            let remaining = budgetNs;
            while (turn === epoch && !closed && remaining > 0) {
                const slice = Math.min(remaining, I80386_SLICE_NS);
                remaining -= slice;
                update = await pc.advance(slice, {
                    video: video && remaining === 0,
                    registers: registers && remaining === 0,
                    inputs: inputs.slice(0, I80386_INPUTS_PER_SLICE)
                });
                if (closed || generation !== resetEpoch) return null;
                inputs.splice(0, update.acceptedInputs);
                remember(update);
                if (turn !== epoch) return null;
                if (update.status === 'halted') {
                    intent = 'paused';
                    if (video && remaining > 0) {
                        const display = await pc.snapshot();
                        if (closed || generation !== resetEpoch) return null;
                        remember(display);
                    }
                    break;
                }
            }
            if (!update || closed || turn !== epoch) return null;
            return publish(update);
        }).catch(error => {
            if (turn === epoch) intent = 'paused';
            throw error;
        }).finally(() => { inFlight = null; });
        return inFlight;
    }

    function snapshot({video = true} = {}) {
        const turn = epoch, generation = resetEpoch;
        return submit(async () => {
            const update = await pc.snapshot({video});
            if (closed || generation !== resetEpoch) return null;
            remember(update);
            return turn === epoch ? publish(update) : null;
        });
    }

    function enqueue(event) {
        if (closed || inputs.length === INPUT_CAPACITY) return false;
        inputs.push(event);
        return true;
    }

    return {
        inputCapabilities: pc.inputCapabilities,
        state: () => ({intent, pendingInputs: inputs.length}),
        resume: () => change('running', pc.resume),
        pause: () => change('paused', pc.pause),
        reset: () => change('stopped', pc.reset, true),
        stepInstruction: () => change('paused', pc.stepInstruction),
        pump,
        keyIn(byte) {
            return pc.inputCapabilities.keyboard && isKeyByte(byte) && enqueue({kind: 'key', byte});
        },
        keySequence(bytes) {
            if (closed || !pc.inputCapabilities.keyboard || !Array.isArray(bytes) ||
                inputs.length + bytes.length > INPUT_CAPACITY || !Array.from(bytes).every(isKeyByte)) return false;
            inputs.push(...bytes.map(byte => ({kind: 'key', byte})));
            return true;
        },
        mouseIn({dx, dy, buttons}) {
            return pc.inputCapabilities.mouse && Number.isSafeInteger(dx) && Number.isSafeInteger(dy) &&
                Number.isInteger(buttons) && buttons >= 0 && buttons <= 7 && enqueue({kind: 'mouse', dx, dy, buttons});
        },
        snapshot,
        sendSerial: byte => submit(() => pc.sendSerial(byte)),
        // An inactive PS/2 device can refuse input indefinitely. A player can
        // submit motion separately so the keyboard queue still makes progress.
        sendMouse: (event, options) => submit(() => pc.mouseIn(event, options)),
        readMemory: (address, length) => submit(() => pc.readMemory(address, length)),
        snapshotAtaMaster: () => submit(() => pc.snapshotAtaMaster()),
        ejectFloppy: () => submit(() => pc.ejectFloppy()),
        replaceFloppy: (bytes, options) => submit(() => pc.replaceFloppy(bytes, options)),
        captureFloppy: () => submit(() => pc.captureFloppy()),
        setBreakpoint: spec => submit(() => pc.setBreakpoint(spec)),
        clearBreakpoint: id => submit(() => pc.clearBreakpoint(id)),
        close() {
            if (closed) return;
            closed = true;
            intent = 'stopped';
            inputs.length = 0;
            serial = [];
            frame = undefined;
            pc.close();
        }
    };
}
