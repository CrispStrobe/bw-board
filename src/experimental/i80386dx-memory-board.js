import {getDevice} from '../devices.js';
import {registerBusMemory} from '../devices/bus-memory.js';
import {CompiledDigitalCircuit} from './compiled-digital-circuit.js';
import {CircuitFault, DigitalCircuit, bitPins, readBits} from './digital-circuit.js';
import {I80386DXBootCPU} from './i80386dx-boot-cpu.js';
import {DigitalBusMemoryAdapter, settleBusMemories} from './latched-memory-components.js';

const ADDRESS = bitPins('a', 32).slice(2);
const CHIP_ADDRESS = bitPins('a', 14);
const DATA = bitPins('d', 32);
const ENABLE = bitPins('be', 4).map(pin => `${pin}_n`);
const DECODE_INPUTS = [...ADDRESS, ...ENABLE, 'w_r', 'm_io'];
const ROM_SIZE = 0x10000;
const wire = (from, fromTerminal, to, toTerminal = fromTerminal) => ({from, fromTerminal, to, toTerminal});
const ramSelect = lane => `ram${lane}_cs_n`;

export function createI80386DXBootROM() {
    const rom = new Uint8Array(ROM_SIZE).fill(0xff);
    rom.set([0xea, 0x00, 0x01, 0x00, 0xf0], 0xfff0); // JMP FAR F000:0100
    rom.set([
        0x66, 0xb8, 0x5a, 0xc3, 0x96, 0x17, // MOV EAX,0x1796c35a
        0x66, 0xa3, 0x03, 0x05,             // MOV [0x0503],EAX
        0x66, 0xb8, 0x00, 0x00, 0x00, 0x00, // MOV EAX,0
        0x66, 0xa1, 0x03, 0x05,             // MOV EAX,[0x0503]
        0xe6, 0x80,                         // OUT 0x80,AL
        0xf4                                // HLT
    ], 0x100);
    return rom;
}

function memoryDecoder(romLowAlias) {
    const outputs = ['rom_cs_n', 'ram_oe_n', 'ram_selected', 'post_selected', ...ENABLE.map((_, lane) => ramSelect(lane))];
    return {
        id: 'decode', pins: [...DECODE_INPUTS, ...outputs], outputs,
        evaluate(read) {
            const word = readBits(ADDRESS, read);
            const address = word === null ? -1 : word * 4;
            const memory = read('m_io') === 1;
            const write = read('w_r') === 1;
            const ram = memory && address >= 0 && address < 0x10000;
            const rom = memory && !write && (address >= 0xffff0000 ||
                (romLowAlias && address >= 0xf0000 && address < 0x100000));
            const post = address === 0x80 && read('m_io') === 0 && write &&
                read('be0_n') === 0 && ENABLE.slice(1).every(pin => read(pin) === 1);
            return {
                rom_cs_n: Number(!rom),
                ram_oe_n: Number(!ram || write),
                ram_selected: Number(ram),
                post_selected: Number(post),
                ...Object.fromEntries(ENABLE.map((pin, lane) => [
                    ramSelect(lane), Number(!ram || (write && read(pin) !== 0))
                ]))
            };
        }
    };
}

export function createI80386DXMemoryBoard({
    enabled = false,
    rom = createI80386DXBootROM(),
    romLowAlias = true,
    netBackend = 'reference',
    editWires = wires => wires
} = {}) {
    const cpu = new I80386DXBootCPU({enabled});
    if (!(rom instanceof Uint8Array) || rom.length !== ROM_SIZE) throw new RangeError('ROM must be a 64 KiB Uint8Array');
    if (typeof romLowAlias !== 'boolean') throw new TypeError('romLowAlias');
    if (!['reference', 'compiled'].includes(netBackend)) throw new RangeError('netBackend');
    if (!getDevice('62256') || !getDevice('28c256')) registerBusMemory();

    const memories = new Map();
    const parts = [
        cpu.part(), memoryDecoder(romLowAlias),
        {id: 'control', pins: ['ads_n', 'w_r', 'ram_selected', 'post_selected', 'ready_n', 'ram_we_n'],
            outputs: ['ready_n', 'ram_we_n']},
        {id: 'post', pins: DATA.slice(0, 8)},
        {id: 'inputs', pins: ['reset', 'bs16_n', 'vcc', 'gnd'], outputs: ['reset', 'bs16_n', 'vcc', 'gnd']}
    ];
    const wires = [
        ...DECODE_INPUTS.map(pin => wire('cpu', pin, 'decode')),
        ...['ads_n', 'w_r'].map(pin => wire('cpu', pin, 'control')),
        ...['ram_selected', 'post_selected'].map(pin => wire('decode', pin, 'control')),
        wire('control', 'ready_n', 'cpu'),
        ...['reset', 'bs16_n'].map(pin => wire('inputs', pin, 'cpu')),
        ...DATA.slice(0, 8).map(pin => wire('cpu', pin, 'post'))
    ];
    for (const [prefix, kind] of [['ram', '62256'], ['rom', '28c256']]) {
        const isROM = prefix === 'rom';
        for (let lane = 0; lane < ENABLE.length; lane++) {
            const id = `${prefix}${lane}`;
            const chip = new DigitalBusMemoryAdapter({
                enabled, id, kind, model: getDevice(kind), readOnly: isROM,
                contents: isROM ? rom.filter((_, offset) => (offset & 3) === lane) : new Uint8Array()
            });
            memories.set(id, chip);
            parts.push(chip.part());
            wires.push(wire('decode', isROM ? 'rom_cs_n' : ramSelect(lane), id, chip.select));
            wires.push(wire('decode', isROM ? 'rom_cs_n' : 'ram_oe_n', id, 'oeb'));
            wires.push(isROM ? wire('inputs', 'vcc', id, 'web') : wire('control', 'ram_we_n', id, 'web'));
            for (const pin of ['vcc', 'gnd']) wires.push(wire('inputs', pin, id));
            wires.push(wire('inputs', 'gnd', id, 'a14'));
            for (const [i, pin] of CHIP_ADDRESS.entries()) wires.push(wire('cpu', ADDRESS[i], id, pin));
            for (const [i, pin] of bitPins('d', 8).entries()) wires.push(wire('cpu', DATA[lane * 8 + i], id, pin));
        }
    }

    const Circuit = netBackend === 'compiled' ? CompiledDigitalCircuit : DigitalCircuit;
    const circuit = new Circuit({enabled, parts, wires: editWires(wires)});
    const chips = [...memories.values()];
    const readCPU = pin => circuit.require('cpu', pin);
    const readControl = pin => circuit.require('control', pin);
    let busPhase = 0, phases = 0, fault = null;
    let postByte = null, postWrites = 0;
    let signals = {posting: false, writingRam: false};

    function stepPhase({reset = false, holdReady = false} = {}) {
        if (fault) throw new CircuitFault('BOARD_FAULTED', 'reconstruct the memory board after a circuit fault');
        if (typeof reset !== 'boolean' || typeof holdReady !== 'boolean') throw new TypeError('phase inputs must be boolean');
        try {
            circuit.drive('inputs', {reset: Number(reset), bs16_n: 1, vcc: 1, gnd: 0});
            circuit.drive('control', {ready_n: 1, ram_we_n: 1});
            circuit.settle();
            circuit.drive('cpu', cpu.beginPhase(readCPU));
            circuit.settle();

            const write = readControl('w_r') === 1;
            signals = {
                posting: readControl('post_selected') === 1,
                writingRam: write && readControl('ram_selected') === 1
            };
            if (reset) busPhase = 0;
            else if (busPhase || readControl('ads_n') === 0) busPhase++;
            const acknowledge = !holdReady && busPhase >= 4 && busPhase % 2 === 0;
            circuit.drive('control', {ready_n: Number(!acknowledge)});
            settleBusMemories(circuit, chips);
            if (readCPU('ready_n') !== Number(!acknowledge)) {
                throw new CircuitFault('READY_MISMATCH', 'controller and CPU disagree on READY#');
            }

            let nextPost = null;
            if (acknowledge) {
                if (readCPU('bs16_n') !== 1) {
                    throw new CircuitFault('UNSUPPORTED_INPUT', 'this memory board only has 32-bit banks');
                }
                if (signals.posting) nextPost = readBits(DATA.slice(0, 8), pin => circuit.require('post', pin));
                else if (signals.writingRam) {
                    circuit.drive('control', {ram_we_n: 0});
                    settleBusMemories(circuit, chips);
                    circuit.drive('control', {ram_we_n: 1});
                    settleBusMemories(circuit, chips);
                } else if (write) throw new CircuitFault('UNMAPPED_CYCLE', 'no wired write target selected');
            }

            const completed = cpu.endPhase(readCPU);
            if (Boolean(completed) !== acknowledge) {
                throw new CircuitFault('BUS_PHASE_MISMATCH', 'controller and CPU disagree on completion');
            }
            if (acknowledge) busPhase = 0;
            if (nextPost !== null) {
                postByte = nextPost;
                postWrites++;
            }
            phases++;
            return completed;
        } catch (error) {
            fault = {code: error.code ?? 'ERROR', message: error.message};
            throw error;
        }
    }

    function snapshot() {
        return {
            phases, cpu: cpu.snapshot(), signals: {...signals},
            postByte, postWrites, fault: fault ? {...fault} : null
        };
    }

    return {
        stepPhase,
        snapshot,
        runPhases(budget) {
            if (!Number.isSafeInteger(budget) || budget < 1) throw new RangeError('positive phase budget required');
            for (let i = 0; i < budget && cpu.snapshot().status !== 'halted'; i++) stepPhase();
            return snapshot();
        },
        inspectMemory(id) {
            const chip = memories.get(id);
            if (!chip) throw new RangeError(`unknown memory chip ${id}`);
            return chip.inspect();
        }
    };
}
