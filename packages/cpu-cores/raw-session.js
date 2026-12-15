// SPDX-License-Identifier: MIT
import {NMOS6502, W65C02, Z80} from './index.js';

const memorySize = 0x10000;
const registers6502 = ['pc', 'a', 'x', 'y', 's', 'p'];
export const rawCpuModels = new Map([
    ['w65c02', {Cpu: W65C02, registers: registers6502}],
    ['nmos6502', {Cpu: NMOS6502, registers: registers6502}],
    ['z80', {Cpu: Z80, registers: ['pc', 'sp', 'af', 'bc', 'de', 'hl', 'ix', 'iy', 'i', 'r', 'iff1', 'iff2', 'im']}]
]);

function checkAddress(address, label) {
    if (!Number.isInteger(address) || address < 0 || address >= memorySize) {
        throw new Error(`${label} must be an integer from 0 to 65535`);
    }
    return address;
}

function readAddresses(peek) {
    if (!Array.isArray(peek)) throw new Error('peek must be an array of addresses');
    return Array.from(peek, address => checkAddress(address, 'peek address'));
}

export function createRawCpuSession({cpu: model, rom, loadAddress = 0x0200, startAddress = loadAddress}) {
    const definition = rawCpuModels.get(model);
    if (!definition) throw new Error('cpu must be w65c02, nmos6502 or z80');
    checkAddress(loadAddress, 'load address');
    checkAddress(startAddress, 'start address');
    if (!(rom instanceof Uint8Array) || rom.length === 0) throw new Error('ROM must be a non-empty Uint8Array');
    if (rom.length > memorySize - loadAddress) throw new Error('ROM exceeds memory at the selected load address');

    const initialRom = new Uint8Array(rom);
    const ram = new Uint8Array(memorySize);
    const bus = {
        read: address => ram[address],
        write: (address, value) => { ram[address] = value; }
    };
    let cpu;
    let faulted;

    function restart() {
        ram.fill(0);
        ram.set(initialRom, loadAddress);
        cpu = new definition.Cpu(bus);
        cpu.pc = startAddress;
        faulted = false;
    }

    function stoppedReason() {
        if (faulted) return 'faulted';
        if (cpu.waiting) return 'waiting';
        if (cpu.halted || cpu.stopped) return 'halted';
        return null;
    }

    function describe(addresses, steps, reason) {
        const registers = Object.fromEntries(definition.registers.map(name => [name, cpu[name]]));
        const memory = addresses.map(address => ({address, value: ram[address]}));
        return {
            cpu: model, reason, steps, cycles: cpu.cycles,
            loadAddress, startAddress, romBytes: initialRom.length, registers, memory
        };
    }

    restart();
    return {
        snapshot(peek = []) {
            return describe(readAddresses(peek), 0, stoppedReason() ?? 'ready');
        },
        reset(peek = []) {
            const addresses = readAddresses(peek);
            restart();
            return describe(addresses, 0, 'ready');
        },
        run(limit, peek = []) {
            if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('steps must be a positive safe integer');
            const addresses = readAddresses(peek);
            if (faulted) throw new Error('Reset or load a ROM after a CPU fault');
            let steps = 0;
            try {
                while (steps < limit && !cpu.halted && !cpu.stopped && !cpu.waiting) {
                    cpu.step();
                    steps++;
                }
            } catch (error) {
                faulted = true;
                throw error;
            }
            return describe(addresses, steps, stoppedReason() ?? 'step-limit');
        }
    };
}
