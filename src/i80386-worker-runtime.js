import {createI80386Target} from './i80386-target.js';
import {applyMedia} from './machine-media.js';

const MAX_BATCH_NS = 10_000_000;
const MAX_SERIAL_BYTES = 4096;

export function attachI80386Worker(port) {
    let target, adapter, sentFrame;
    let busy = false;
    const serial = [];
    let droppedSerialBytes = 0;

    function snapshot(video) {
        const state = {status: target.state(), registers: target.regs()};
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
            return snapshot(false);
        }
        if (!target) throw new Error('386 worker is not initialized');
        switch (command) {
        case 'resume':
            target.run();
            break;
        case 'pause':
            target.halt();
            break;
        case 'reset':
            target.halt();
            adapter.machine.reset();
            sentFrame = undefined;
            serial.length = 0;
            droppedSerialBytes = 0;
            break;
        case 'advance':
            if (!Number.isSafeInteger(args.budgetNs) || args.budgetNs < 1 || args.budgetNs > MAX_BATCH_NS) {
                throw new RangeError('386 worker requires a simulated budget of 1–10000000 ns');
            }
            return {reason: target.runFor(args.budgetNs), ...snapshot(args.video)};
        case 'key':
        case 'serial':
            if (!Number.isInteger(args.byte) || args.byte < 0 || args.byte > 255) {
                throw new RangeError('386 input requires a byte');
            }
            return command === 'key' ? target.keyIn(args.byte) : target.sendSerial(args.byte);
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
            port.postMessage({id: data.id, result: await dispatch(data)});
        } catch (error) {
            port.postMessage({id: data.id, error: error.message});
        } finally {
            busy = false;
        }
    });
    port.start?.();
}
