import {CircuitFault, bitPins, bitDrives, readBits} from './digital-circuit.js';

const ADDRESS = bitPins('a', 32).slice(2);
const DATA = bitPins('d', 32);
const ENABLE = bitPins('be', 4).map(pin => `${pin}_n`);
const INPUTS = ['reset', 'ready_n', 'bs16_n'];
const OUTPUTS = [...ADDRESS, ...DATA, ...ENABLE, 'ads_n', 'w_r', 'm_io', 'd_c'];
const RELEASED_DATA = Object.freeze(Object.fromEntries(DATA.map(pin => [pin, 'Z'])));
const IDLE = Object.freeze({
    ...Object.fromEntries(ADDRESS.map(pin => [pin, 'Z'])),
    ...RELEASED_DATA,
    ...Object.fromEntries(ENABLE.map(pin => [pin, 1])),
    ads_n: 1, w_r: 0, m_io: 0, d_c: 0
});
const CYCLES = Object.freeze({
    'code-read': [0, 1, 0],
    'memory-read': [0, 1, 1],
    'memory-write': [1, 1, 1],
    'io-read': [0, 0, 1],
    'io-write': [1, 0, 1]
});

function mirrorUpperWord(word) {
    return (word & 0xffff0000) | (word >>> 16);
}

function input(read, pin) {
    const level = read(pin);
    if (level !== 0 && level !== 1) {
        throw new CircuitFault(level === 'Z' ? 'FLOATING' : 'UNKNOWN', pin);
    }
    return level;
}

/** Non-pipelined 32/16-bit bus phase model. See docs/I80386DX-BUS.md. */
export class I80386DXBus {
    #state = 'reset-required';
    #phase = 1;
    #open = false;
    #cycle = null;
    #writeHold = RELEASED_DATA;

    constructor({enabled = false} = {}) {
        if (enabled !== true) throw new CircuitFault('EXPERIMENT_DISABLED', 'enabled:true required');
    }

    part(id = 'cpu') {
        return {id, pins: [...INPUTS, ...OUTPUTS], outputs: [...OUTPUTS]};
    }

    get canSubmit() {
        return this.#state === 'idle' && this.#phase === 1 && !this.#open;
    }

    submit({kind, address, width, value}) {
        if (!this.canSubmit) {
            throw new CircuitFault('BUS_UNAVAILABLE', 'requires reset and the start of an idle bus period');
        }
        if (!Object.hasOwn(CYCLES, kind)) throw new RangeError('unsupported 386DX bus cycle');
        const [write, memory, data] = CYCLES[kind];
        const maxAddress = memory ? 0xffffffff : 0xffff;
        if (!Number.isInteger(address) || address < 0 || address > maxAddress ||
            !Number.isInteger(width) || width < 1 || width + (address & 3) > 4) {
            throw new RangeError('cycle must fit within one aligned bus word');
        }
        if (write && (!Number.isInteger(value) || value < 0 || value >= 2 ** (8 * width))) {
            throw new RangeError('write value does not fit the byte lanes');
        }
        const lane = address & 3;
        const enables = ((1 << width) - 1) << lane;
        const word = write ? value << (lane * 8) : 0;
        this.#cycle = {
            kind, address, width, lane, write, word, waits: 0, secondBeat: false, lowerWord: 0,
            pins: {
                ...bitDrives(ADDRESS, address >>> 2),
                ...bitDrives(ENABLE, ~enables),
                w_r: write, m_io: memory, d_c: data
            },
            // Upper-only writes always mirror their bytes to the lower pins.
            data: write ? bitDrives(DATA, lane >= 2 ? mirrorUpperWord(word) : word) : RELEASED_DATA
        };
        this.#state = 'T1';
    }

    beginPhase(read) {
        if (this.#open) throw new CircuitFault('CLOCK_ORDER', 'endPhase required');
        const reset = input(read, 'reset');
        if (reset) this.#reset();
        if (this.#state === 'reset-required' || this.#state === 'fault') {
            throw new CircuitFault('RESET_REQUIRED', 'assert RESET to start or recover');
        }
        if (this.#state === 'reset' && !reset) this.#state = 'idle';
        this.#open = true;

        const cycle = this.#cycle;
        // Hold the previous write through phase one of the following state.
        const data = this.#phase === 1 && this.#state !== 'T2'
            ? this.#writeHold : cycle?.data ?? RELEASED_DATA;
        return {...IDLE, ...cycle?.pins, ...data, ads_n: this.#state === 'T1' ? 0 : 1};
    }

    endPhase(read) {
        if (!this.#open) throw new CircuitFault('CLOCK_ORDER', 'beginPhase required');
        this.#open = false;
        try {
            if (input(read, 'reset')) {
                this.#reset();
                return null;
            }
            if (this.#phase === 1) {
                this.#phase = 2;
                this.#writeHold = RELEASED_DATA;
                return null;
            }
            this.#phase = 1;
            if (this.#state === 'T1') {
                this.#state = 'T2';
                return null;
            }
            if (this.#state !== 'T2') return null;

            const cycle = this.#cycle;
            if (input(read, 'ready_n')) {
                cycle.waits++;
                return null;
            }
            return this.#acknowledge(read, cycle);
        } catch (error) {
            this.#reset();
            this.#state = 'fault';
            throw error;
        }
    }

    #acknowledge(read, cycle) {
        const narrow = input(read, 'bs16_n') === 0;
        if (cycle.secondBeat && !narrow) {
            throw new CircuitFault('BUS_SIZE_MISMATCH', 'BS16# must remain asserted for the second beat');
        }

        // Even when logical bytes are ignored, every read pin needs a defined level.
        const data = cycle.write ? 0 : readBits(DATA, pin => input(read, pin));
        if (cycle.write) this.#writeHold = cycle.data;
        if (narrow && !cycle.secondBeat && cycle.lane < 2 && cycle.lane + cycle.width > 2) {
            cycle.secondBeat = true;
            cycle.lowerWord = data & 0xffff;
            cycle.pins = {...cycle.pins, be0_n: 1, be1_n: 1};
            if (cycle.write) cycle.data = bitDrives(DATA, mirrorUpperWord(cycle.word));
            this.#state = 'T1';
            return null;
        }

        // An upper logical word arrives on D0–D15 for any 16-bit upper beat.
        const upperWordRemapped = narrow && (cycle.secondBeat || cycle.lane >= 2);
        const word = upperWordRemapped ? (cycle.lowerWord | (data << 16)) >>> 0 : data;
        const value = cycle.write ? undefined : (word >>> (8 * cycle.lane)) % 2 ** (8 * cycle.width);
        this.#cycle = null;
        this.#state = 'idle';
        return {kind: cycle.kind, address: cycle.address, width: cycle.width, waits: cycle.waits, value};
    }

    #reset() {
        this.#state = 'reset';
        this.#phase = 1;
        this.#cycle = null;
        this.#writeHold = RELEASED_DATA;
    }
}
