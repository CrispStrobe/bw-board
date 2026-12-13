import {CircuitFault} from './digital-circuit.js';
import {ExperimentalI80386, SEG_CS} from './i80386.js';
import {I80386DXBus} from './i80386dx-bus.js';

// Lengths for the admitted unprefixed 16-bit reset instructions. The core
// still decodes and executes them, using only the bytes read from the bus.
const LENGTHS = new Map([
    [0xea, 5], // JMP FAR ptr16:16
    [0xfa, 1], // CLI
    [0xb0, 2], // MOV AL, imm8
    [0xe6, 2], // OUT imm8, AL
    [0xf4, 1]  // HLT
]);

export class I80386DXBootCPU {
    #bus;
    #cpu;
    #status = 'reset-required';
    #visibleState;
    #bytes = [];
    #instructionAddress = 0;
    #fetchIndex = 0;
    #pendingOutput = null;

    constructor({enabled = false} = {}) {
        this.#bus = new I80386DXBus({enabled});
        const reject = () => {
            throw new CircuitFault('UNSUPPORTED_CPU_ACCESS', 'reset subset allows code fetches and byte OUT');
        };
        this.#cpu = new ExperimentalI80386({
            fetch: address => this.#takeByte(address),
            read: reject,
            write: reject,
            inPort: reject,
            outPort: (address, value, width) => {
                if (width !== 8 || this.#pendingOutput) reject();
                this.#pendingOutput = {kind: 'io-write', address, width: 1, value};
            }
        }, {hardwareReset: true, cpuProfile: 'strict386'});
        this.#publish();
    }

    part(id = 'cpu') {
        return this.#bus.part(id);
    }

    snapshot() {
        return {...this.#visibleState, status: this.#status};
    }

    beginPhase(read) {
        try {
            if (read('reset') === 1) this.#reset();
            else if (this.#status === 'reset') this.#status = 'running';
            else if (this.#status === 'faulted') {
                throw new CircuitFault('RESET_REQUIRED', 'assert RESET to recover boot CPU');
            }
            if (this.#status === 'running' && this.#bus.canSubmit) {
                this.#bus.submit(this.#pendingOutput ?? {
                    kind: 'code-read', address: this.#codeAddress(this.#bytes.length), width: 1
                });
            }
            return this.#bus.beginPhase(read);
        } catch (error) {
            this.#status = 'faulted';
            throw error;
        }
    }

    endPhase(read) {
        try {
            const result = this.#bus.endPhase(read);
            if (read('reset') === 1) this.#reset();
            if (result?.kind === 'code-read') this.#acceptByte(result.value);
            if (result?.kind === 'io-write') {
                this.#pendingOutput = null;
                this.#publish();
            }
            return result;
        } catch (error) {
            this.#status = 'faulted';
            throw error;
        }
    }

    #codeAddress(index) {
        const cache = this.#cpu.segmentCaches[SEG_CS];
        const offset = this.#cpu.eip + index;
        if (offset > cache.limit) {
            throw new CircuitFault('CODE_LIMIT', 'instruction fetch exceeds the real-mode CS limit');
        }
        return (cache.base + offset) >>> 0;
    }

    #acceptByte(value) {
        this.#bytes.push(value);
        const length = LENGTHS.get(this.#bytes[0]);
        if (length === undefined) {
            throw new CircuitFault('UNSUPPORTED_BOOT_OPCODE',
                `opcode 0x${this.#bytes[0].toString(16).padStart(2, '0')}`);
        }
        if (this.#bytes.length < length) return;

        this.#instructionAddress = this.#codeAddress(0);
        this.#fetchIndex = 0;
        this.#cpu.step();
        if (this.#fetchIndex !== length) {
            throw new CircuitFault('BOOT_FETCH_MISMATCH', 'core did not consume the wired instruction');
        }
        this.#bytes = [];
        if (!this.#pendingOutput) this.#publish();
    }

    #takeByte(address) {
        const index = this.#fetchIndex;
        if (index >= this.#bytes.length || address !== ((this.#instructionAddress + index) >>> 0)) {
            throw new CircuitFault('BOOT_FETCH_MISMATCH', 'core requested a byte outside the wired instruction');
        }
        this.#fetchIndex++;
        return this.#bytes[index];
    }

    #publish() {
        const cpu = this.#cpu;
        this.#visibleState = {
            cs: cpu.cs, eip: cpu.eip, csBase: cpu.segmentCaches[SEG_CS].base,
            eax: cpu.eax, edx: cpu.edx, eflags: cpu.eflags, retired: cpu.cycles
        };
        if (cpu.halted) this.#status = 'halted';
    }

    #reset() {
        if (this.#status === 'reset') return;
        this.#cpu.hardwareReset();
        this.#status = 'reset';
        this.#bytes = [];
        this.#pendingOutput = null;
        this.#publish();
    }
}
