import {createI80386Target} from './i80386-target.js';
import {applyMedia} from './machine-media.js';
import {I80386_SLICE_NS, I80386_INPUTS_PER_SLICE} from './i80386-worker-protocol.js';

const MAX_SERIAL_BYTES = 4096;
const isByte = byte => Number.isInteger(byte) && byte >= 0 && byte <= 255;

function validInput(event) {
    if (event?.kind === 'key') return isByte(event.byte);
    return event?.kind === 'mouse' && Number.isSafeInteger(event.dx) && Number.isSafeInteger(event.dy) &&
        Number.isInteger(event.buttons) && event.buttons >= 0 && event.buttons <= 7;
}

export function attachI80386Worker(port) {
    let target, adapter, sentFrame;
    let busy = false, haltReason = null;
    const serial = [];
    let droppedSerialBytes = 0;
    let wasmStepsAtReset = 0, wasmBatchesAtReset = 0;

    function snapshot(video, registers = true) {
        const ata = adapter.machine.ata;
        const nativeStats = adapter.nativeDispatcher?.stats;
        const state = {
            status: target.state(),
            timeNs: adapter.timeNs(),
            execution: {
                backend: nativeStats ? 'wasm' : 'interpreter',
                wasmSteps: (nativeStats?.instructions ?? 0) - wasmStepsAtReset,
                wasmBatches: (nativeStats?.blockCalls ?? 0) - wasmBatchesAtReset
            },
            floppyWriteRevision: adapter.floppyWriteRevision(),
            floppyWritePending: adapter.floppyWritePending(),
            ataMasterWriteRevision: ata?.masterWriteRevision ?? 0,
            ataWritePending: ata?.writePending ?? false,
            haltReason
        };
        if (registers || state.status === 'halted') state.registers = target.regs();
        if (serial.length) state.serial = Uint8Array.from(serial.splice(0));
        if (droppedSerialBytes) {
            state.droppedSerialBytes = droppedSerialBytes;
            droppedSerialBytes = 0;
        }
        if (video) {
            const frame = target.video() ?? null;
            if (frame !== sentFrame) state.frame = sentFrame = frame;
        }
        return state;
    }

    function deliverInput(event) {
        return event.kind === 'key' ? target.keyIn(event.byte) : adapter.mouseIn(event);
    }

    async function dispatch({command, args = {}}) {
        if (command === 'init') {
            if (target) throw new Error('386 worker already initialized');
            if (args.board || args.onInterrupt || args.onPortAccess || args.onSerial) {
                throw new Error('386 worker owns a functional PC and does not accept external device callbacks');
            }
            const {media, ...options} = args;
            const pc = await createI80386Target({...options, onSerial: byte => {
                if (serial.length < MAX_SERIAL_BYTES) serial.push(byte);
                else droppedSerialBytes++;
            }});
            if (media) {
                const {errors} = applyMedia(pc, media, {kind: 'i80386'});
                if (errors.length) throw new Error(errors.map(({slot, error}) => slot + ': ' + error).join(', '));
                pc.adapter.machine.reset();
            }
            ({target, adapter} = pc);
            target.onHalt(reason => { haltReason = reason; });
            return {
                keyboard: adapter.machine.canTakeKeys(),
                mouse: adapter.machine.canTakeMouse()
            };
        }
        if (!target) throw new Error('386 worker is not initialized');
        switch (command) {
        case 'resume':
            haltReason = null;
            target.run();
            break;
        case 'pause':
            target.halt();
            break;
        case 'reset':
            target.halt();
            adapter.machine.reset();
            wasmStepsAtReset = adapter.nativeDispatcher?.stats.instructions ?? 0;
            wasmBatchesAtReset = adapter.nativeDispatcher?.stats.blockCalls ?? 0;
            haltReason = null;
            sentFrame = undefined;
            serial.length = 0;
            droppedSerialBytes = 0;
            break;
        case 'advance': {
            if (!Number.isSafeInteger(args.budgetNs) || args.budgetNs < 1 || args.budgetNs > I80386_SLICE_NS) {
                throw new RangeError('386 worker requires a simulated budget of 1–10000000 ns');
            }
            const inputs = args.inputs ?? [];
            if (!Array.isArray(inputs) || inputs.length > I80386_INPUTS_PER_SLICE ||
                Array.from(inputs).some(event => !validInput(event))) {
                throw new RangeError('386 worker accepts up to 64 valid keyboard or mouse events per slice');
            }
            let acceptedInputs = 0;
            for (const event of inputs) {
                if (!deliverInput(event)) break;
                acceptedInputs++;
            }
            return {reason: target.runFor(args.budgetNs), acceptedInputs, ...snapshot(args.video, args.registers !== false)};
        }
        case 'key':
        case 'serial':
            if (!isByte(args.byte)) {
                throw new RangeError('386 input requires a byte');
            }
            if (command === 'key') return target.keyIn(args.byte);
            if (adapter.machine.chips.uart1?.canAcceptRx?.() === false) return false;
            return target.sendSerial(args.byte);
        case 'mouse':
            if (!validInput(args)) throw new RangeError('386 mouse input requires integer motion and a button mask');
            return adapter.mouseIn(args, {reportBusy: args.reportBusy === true});
        case 'snapshotAtaMaster':
            return target.snapshotAtaMaster();
        case 'replaceFloppy':
        case 'ejectFloppy':
            if (target.state() !== 'halted') throw new Error('Pause the guest before changing the floppy');
            if (command === 'ejectFloppy') {
                adapter.ejectFloppy();
                return;
            }
            if (!(args?.bytes instanceof Uint8Array)) throw new TypeError('Floppy replacement requires Uint8Array bytes');
            adapter.replaceFloppy(args.bytes, args.writeProtected);
            return;
        case 'captureFloppy':
            return adapter.captureFloppy();
        case 'stepInstruction': {
            haltReason = null;
            target.step('insn');
            // A positive fractional-budget request starts the instruction. A
            // second call consumes the armed step stop before another retires.
            target.runFor(1);
            if (target.state() === 'running') target.runFor(1);
            break;
        }
        case 'readMemory':
            if (!Number.isSafeInteger(args.length) || args.length < 1 || args.length > 4096) {
                throw new RangeError('386 worker reads require 1–4096 bytes');
            }
            return target.readMem('mem', args.address, args.length);
        case 'setBreakpoint':
            return target.setBreakpoint(args);
        case 'clearBreakpoint':
            return target.clearBreakpoint(args.id);
        case 'snapshot':
            break;
        default:
            throw new RangeError('unknown 386 worker command');
        }
        return snapshot(args.video);
    }

    port.addEventListener('message', async ({data}) => {
        if (busy) {
            port.postMessage({id: data.id, error: '386 worker command already in flight'});
            return;
        }
        busy = true;
        try {
            const result = await dispatch(data);
            const buffer = data.command === 'captureFloppy' ? result.buffer
                : data.command === 'snapshotAtaMaster' ? result.bytes?.buffer : result?.serial?.buffer;
            port.postMessage({id: data.id, result}, buffer ? [buffer] : []);
        } catch (error) {
            port.postMessage({id: data.id, error: error.message});
        } finally {
            busy = false;
        }
    });
    port.start?.();
}
