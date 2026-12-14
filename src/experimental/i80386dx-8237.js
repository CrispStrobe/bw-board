import {I8237} from '../i8237.js';
import {CircuitFault} from './digital-circuit.js';

const pagePort = (core, port) => ({
    read: () => core.readPage(port),
    write: (_, value) => core.writePage(port, value),
    getState: () => core.getState(),
    setState: state => core.setState(state)
});

/** A wired DMA channel and its staged peripheral stream. */
export class Wired386DX8237 {
    #peripheral = null;
    #moved = 0;
    #terminalCounts = 0;

    constructor({core = new I8237(), channel = 2, width = 1, page = 0x81} = {}) {
        this.core = core;
        this.channel = channel;
        this.width = width;
        this.preview = new I8237();
        this.page = pagePort(core, page);
        this.pagePreview = pagePort(this.preview, page);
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

    stage(dataOrLength) {
        if (this.requesting) return false;
        const ArrayType = this.width === 1 ? Uint8Array : Uint16Array;
        const intoMemory = dataOrLength instanceof ArrayType;
        const length = intoMemory ? dataOrLength.length : dataOrLength;
        if (!Number.isInteger(length) || length < 1 || length > 0x10000) {
            throw new RangeError('DMA peripheral requires 1–65536 transfer units');
        }
        this.#peripheral = {intoMemory, data: intoMemory ? ArrayType.from(dataOrLength) : new ArrayType(length), offset: 0, terminated: false};
        return true;
    }

    get requesting() {
        const device = this.#peripheral;
        return Boolean(device && !device.terminated && device.offset < device.data.length);
    }

    sampleRequest(dreq) {
        this.core.dreq(this.channel, dreq);
    }

    nextTransfer() {
        const channel = this.core.pendingChannel();
        if (channel?.n !== this.channel) return null;
        const device = this.#peripheral;
        if (!this.requesting || channel.transferType !== (device.intoMemory ? 1 : 2) ||
            channel.mode !== 1 || channel.autoinit || channel.decrement) {
            throw new CircuitFault('DMA_PERIPHERAL_DIRECTION', 'program the DMA channel for the attached stream');
        }
        const address = channel.curAddr * this.width;
        if (address + this.width > 0x10000) throw new CircuitFault('DMA_SRAM_SELECT', 'DMA address is outside wired SRAM');
        return {
            kind: device.intoMemory ? 'memory-write' : 'memory-read',
            address, width: this.width, value: device.intoMemory ? device.data[device.offset] : 0
        };
    }

    get terminalUnit() {
        return this.core.channels[this.channel].curCount === 0;
    }

    acknowledge({kind}, {readValue, terminalCount}) {
        const device = this.#peripheral;
        const wasTerminal = this.terminalUnit;
        // The wired master has already transferred the unit. Advance only
        // the 8237 counters so the byte-oriented callback cannot narrow a word.
        const moved = this.core.transfer(undefined, undefined, 1);
        if (moved !== 1) throw new CircuitFault('DMA_COUNTER_MISMATCH', 'DMA acknowledged without a pending channel');
        if (kind === 'memory-read') device.data[device.offset] = readValue;
        device.offset++;
        if (terminalCount) device.terminated = true;
        if (wasTerminal) this.#terminalCounts++;
        this.#moved++;
    }

    output() {
        const device = this.#peripheral;
        if (device && !device.intoMemory) return device.data.slice(0, device.offset);
        return this.width === 1 ? new Uint8Array() : new Uint16Array();
    }

    inspect() {
        const state = this.core.getState();
        return {[this.width === 1 ? 'channel2' : 'channel5']: {...state.channels[this.channel]}, status: state.status,
            transferred: this.#moved, terminalCounts: this.#terminalCounts, requesting: this.requesting};
    }
}

const spacedPort = core => ({
    read: port => core.read(port >>> 1),
    write: (port, value) => core.write(port >>> 1, value),
    getState: () => core.getState(),
    setState: state => core.setState(state)
});

/** The secondary 8237 serves the primary cascade and the word peripheral. */
export class Wired386DX8237Cascade {
    #core = new I8237();
    port = spacedPort(this.#core);
    preview = spacedPort(new I8237());
    // The core's channel 1 page slot is 0x83. The board maps AT port 0x8B to it.
    word = new Wired386DX8237({core: this.#core, channel: 1, width: 2, page: 0x83});

    reset() { this.word.reset(); }

    validate(port, write, value) {
        const register = port >>> 1;
        if ((port & 1) || (register < 8 && register !== 2 && register !== 3)) {
            throw new CircuitFault('UNSUPPORTED_DMA_CASCADE_PORT', 'secondary DMA exposes even control and channel 5 ports only');
        }
        if (!write) return;
        const supported = {8: [0, 4], 9: [0], 10: [0, 1, 4, 5], 11: [0xc0, 0x45, 0x49], 14: [], 15: [0x0c, 0x0d, 0x0e, 0x0f]};
        if (Object.hasOwn(supported, register) && !supported[register].includes(value)) {
            throw new CircuitFault('UNSUPPORTED_DMA_CASCADE_MODE', 'secondary DMA supports channel 4 cascade and channel 5 single mode');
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
