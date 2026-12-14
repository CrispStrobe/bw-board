import {I8237} from '../i8237.js';
import {CircuitFault} from './digital-circuit.js';

const CHANNEL = 2;

const channel2PagePort = core => ({
    read: () => core.readPage(0x81),
    write: (_, value) => core.writePage(0x81, value),
    getState: () => core.getState(),
    setState: state => core.setState(state)
});

/** Channel 2 of the primary ISA DMA controller, with a byte-stream peripheral. */
export class Wired386DX8237 {
    #peripheral = null;
    #moved = 0;
    #terminalCounts = 0;

    constructor() {
        this.core = new I8237({onTerminalCount: () => { this.#terminalCounts++; }});
        this.preview = new I8237();
        this.page = channel2PagePort(this.core);
        this.pagePreview = channel2PagePort(this.preview);
    }

    reset() {
        this.core.reset();
        this.#peripheral = null;
        this.#moved = 0;
        this.#terminalCounts = 0;
    }

    validate(register, write, value) {
        if (register < 8 && register !== 4 && register !== 5) {
            throw new CircuitFault('UNSUPPORTED_DMA_CHANNEL', 'only channel 2 is connected');
        }
        if (!write) return;
        const supported = {
            8: [0, 4], 9: [2], 10: [2, 6], 11: [0x46, 0x4a], 14: [], 15: [0x0b, 0x0f]
        };
        if (Object.hasOwn(supported, register) && !supported[register].includes(value)) {
            throw new CircuitFault('UNSUPPORTED_DMA_MODE', 'requires channel 2, single, incrementing byte transfers');
        }
    }

    // Only the 64 KiB SRAM page is present in this fixture.
    validatePage(_, write, value) {
        if (write && value !== 0) throw new CircuitFault('UNSUPPORTED_DMA_PAGE', 'only SRAM page zero is wired');
    }

    stage(bytesOrLength) {
        if (this.requesting) return false;
        const intoMemory = bytesOrLength instanceof Uint8Array;
        const length = intoMemory ? bytesOrLength.length : bytesOrLength;
        if (!Number.isInteger(length) || length < 1 || length > 0x10000) {
            throw new RangeError('DMA peripheral requires 1–65536 bytes');
        }
        this.#peripheral = {intoMemory, bytes: intoMemory ? Uint8Array.from(bytesOrLength) : new Uint8Array(length), offset: 0, terminated: false};
        return true;
    }

    get requesting() {
        const device = this.#peripheral;
        return Boolean(device && !device.terminated && device.offset < device.bytes.length);
    }

    sampleRequest(dreq) {
        this.core.dreq(CHANNEL, dreq);
    }

    nextByte() {
        const channel = this.core.pendingChannel();
        if (!channel) return null;
        const device = this.#peripheral;
        if (!this.requesting || channel.transferType !== (device.intoMemory ? 1 : 2) ||
            channel.mode !== 1 || channel.autoinit || channel.decrement) {
            throw new CircuitFault('DMA_PERIPHERAL_DIRECTION', 'program channel 2 for the attached byte stream');
        }
        return {
            kind: device.intoMemory ? 'memory-write' : 'memory-read',
            address: channel.curAddr, width: 1, value: device.intoMemory ? device.bytes[device.offset] : 0
        };
    }

    get terminalByte() {
        return this.core.channels[CHANNEL].curCount === 0;
    }

    acknowledge({kind}, {readByte, terminalCount}) {
        const device = this.#peripheral;
        const moved = this.core.transfer(
            () => kind === 'memory-read' ? readByte : device.bytes[device.offset],
            (address, byte) => {
                if (address === null) device.bytes[device.offset] = byte;
            }, 1
        );
        if (moved !== 1) throw new CircuitFault('DMA_COUNTER_MISMATCH', 'DMA acknowledged without a pending channel');
        device.offset++;
        if (terminalCount) device.terminated = true;
        this.#moved++;
    }

    bytesWrittenToPeripheral() {
        const device = this.#peripheral;
        return device && !device.intoMemory ? device.bytes.slice(0, device.offset) : new Uint8Array();
    }

    inspect() {
        const state = this.core.getState();
        return {channel2: {...state.channels[CHANNEL]}, status: state.status,
            transferred: this.#moved, terminalCounts: this.#terminalCounts, requesting: this.requesting};
    }
}

const spacedPort = core => ({
    read: port => core.read(port >>> 1),
    write: (port, value) => core.write(port >>> 1, value),
    getState: () => core.getState(),
    setState: state => core.setState(state)
});

/** AT channel 4 cascades the primary controller through secondary channel 0. */
export class Wired386DX8237Cascade {
    #core = new I8237();
    port = spacedPort(this.#core);
    preview = spacedPort(new I8237());

    reset() { this.#core.reset(); }

    validate(port, write, value) {
        const register = port >>> 1;
        if ((port & 1) || register < 8) {
            throw new CircuitFault('UNSUPPORTED_DMA_CASCADE_PORT', 'secondary DMA exposes even control ports only');
        }
        if (!write) return;
        const supported = {8: [0, 4], 9: [0], 10: [0, 4], 11: [0xc0], 14: [], 15: [0x0e, 0x0f]};
        if (Object.hasOwn(supported, register) && !supported[register].includes(value)) {
            throw new CircuitFault('UNSUPPORTED_DMA_CASCADE_MODE', 'secondary DMA supports channel 4 cascade only');
        }
    }

    request(dreq4) {
        // The shared I8237 core excludes cascade channels from byte service.
        // This channel grants its child the bus without advancing a local counter.
        this.#core.dreq(0, dreq4);
        const channel = this.#core.channels[0];
        return Boolean(dreq4 && !channel.masked && channel.mode === 3 && !(this.#core.command & 4));
    }

    inspect() {
        const channel = this.#core.channels[0];
        return {masked: channel.masked, cascadeMode: channel.mode === 3, disabled: Boolean(this.#core.command & 4)};
    }
}
