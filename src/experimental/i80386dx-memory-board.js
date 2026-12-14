import {getDevice} from '../devices.js';
import {registerBusMemory} from '../devices/bus-memory.js';
import {I8254} from '../i8254.js';
import {NS16C550} from '../ns16c550.js';
import {CompiledDigitalCircuit} from './compiled-digital-circuit.js';
import {CircuitFault, DigitalCircuit, bitDrives, bitPins, readBits} from './digital-circuit.js';
import {I80386DXBootCPU} from './i80386dx-boot-cpu.js';
import {I80386DXPGA, I80386DX_PGA132, I80386DX_PGA_IDLE_INPUTS, i80386DXPackagePin} from './i80386dx-pga.js';
import {DigitalBusMemoryAdapter, settleBusMemories} from './latched-memory-components.js';

const ADDRESS = bitPins('a', 32).slice(2);
const CHIP_ADDRESS = bitPins('a', 14);
const DATA = bitPins('d', 32);
const ENABLE = bitPins('be', 4).map(pin => `${pin}_n`);
const DECODE_INPUTS = [...ADDRESS, ...ENABLE, 'w_r', 'm_io'];
const ROM_SIZE = 0x10000;
const COM1_BASE = 0x3f8;
const PIT_BASE = 0x40;
const PIT_CLOCK_HALF_PERIOD = 4;
const BYTE_IO_PINS = [...ADDRESS, ...ENABLE, 'm_io'];
const RELEASED_DATA = Object.fromEntries(DATA.map(pin => [pin, 'Z']));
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

export function createI80386DXCOM1EchoROM() {
    const rom = createI80386DXBootROM();
    rom.set([
        0xba, 0xfb, 0x03, 0xb0, 0x80, 0xee, // LCR: enable divisor latch
        0xba, 0xf8, 0x03, 0xb0, 0x0c, 0xee, // DLL: divisor 12
        0xba, 0xf9, 0x03, 0xb0, 0x00, 0xee, // DLM: divisor high byte
        0xba, 0xfb, 0x03, 0xb0, 0x03, 0xee, // LCR: 8 data bits, one stop bit, no parity
        0xba, 0xfa, 0x03, 0xb0, 0x01, 0xee, // FCR: enable FIFO
        0xba, 0xfd, 0x03,                   // poll: MOV DX, COM1 + 5
        0xec,                               // check: IN AL, DX
        0xa8, 0x01,                         // TEST AL, 1
        0x74, 0xfb,                         // JZ check
        0xba, 0xf8, 0x03,                   // MOV DX, COM1
        0xec,                               // IN AL, DX
        0xee,                               // OUT DX, AL
        0xeb, 0xf1                          // JMP poll
    ], 0x100);
    return rom;
}

function byteIOAccess(circuit, part, base, size) {
    const read = pin => circuit.read(part, pin);
    if (read('m_io') !== 0) return null;
    const address = readBits(ADDRESS, read);
    if (address === null) return null;
    const offset = address * 4 - base;
    if (offset < 0 || offset >= size) return null;
    const lane = [0b1110, 0b1101, 0b1011, 0b0111].indexOf(readBits(ENABLE, read));
    return lane < 0 ? null : {register: offset + lane, lane};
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
    cpuPackage = 'signals',
    com1 = false,
    pit = false,
    editWires = wires => wires
} = {}) {
    if (!['signals', 'pga132'].includes(cpuPackage)) throw new RangeError('cpuPackage');
    const pga = cpuPackage === 'pga132';
    const cpu = pga ? new I80386DXPGA({enabled}) : new I80386DXBootCPU({enabled});
    if (!(rom instanceof Uint8Array) || rom.length !== ROM_SIZE) throw new RangeError('ROM must be a 64 KiB Uint8Array');
    if (typeof com1 !== 'boolean') throw new TypeError('com1');
    if (typeof pit !== 'boolean') throw new TypeError('pit');
    if (typeof romLowAlias !== 'boolean') throw new TypeError('romLowAlias');
    if (!['reference', 'compiled'].includes(netBackend)) throw new RangeError('netBackend');
    if (!getDevice('62256') || !getDevice('28c256')) registerBusMemory();

    const memories = new Map();
    const serialOutput = [];
    const uart = com1 ? new NS16C550({onTx: byte => serialOutput.push(byte)}) : null;
    // Preview read-to-clear registers before retiring the CPU transfer.
    const uartRead = com1 ? new NS16C550() : null;
    let pitOutput = 0, pitClock = 0, pitTicks = 0, timerLevel = 0, timerPhases = 0;
    const timer = pit ? new I8254({
        holdMode2Low: true,
        onOutput: (channel, level) => { if (channel === 0) pitOutput = level; }
    }) : null;
    const timerRead = pit ? new I8254() : null;
    const packageInputs = pga ? {...I80386DX_PGA_IDLE_INPUTS, clk2: 1} : {};
    const inputPins = ['reset', 'bs16_n', 'vcc', 'gnd', ...Object.keys(packageInputs)];
    const parts = [
        cpu.part(), memoryDecoder(romLowAlias),
        {id: 'control', pins: ['ads_n', 'w_r', 'ram_selected', 'post_selected', 'ready_n', 'ram_we_n'],
            outputs: ['ready_n', 'ram_we_n']},
        {id: 'post', pins: DATA.slice(0, 8)},
        {id: 'inputs', pins: inputPins, outputs: inputPins}
    ];
    const wires = [
        ...DECODE_INPUTS.map(pin => wire('cpu', pin, 'decode')),
        ...['ads_n', 'w_r'].map(pin => wire('cpu', pin, 'control')),
        ...['ram_selected', 'post_selected'].map(pin => wire('decode', pin, 'control')),
        wire('control', 'ready_n', 'cpu'),
        ...['reset', 'bs16_n'].map(pin => wire('inputs', pin, 'cpu')),
        ...DATA.slice(0, 8).map(pin => wire('cpu', pin, 'post'))
    ];
    if (uart) {
        const pins = [...BYTE_IO_PINS, 'w_r', ...DATA];
        parts.push({id: 'com1', pins, outputs: DATA});
        wires.push(...pins.map(pin => wire('cpu', pin, 'com1')));
    }
    if (timer) {
        const busPins = [...BYTE_IO_PINS, 'w_r', ...DATA];
        parts.push({id: 'pit_clock', pins: ['clk'], outputs: ['clk']},
            {id: 'pit', pins: [...busPins, 'clk0', 'gate0', 'reset', 'out0'], outputs: [...DATA, 'out0']},
            {id: 'pit_probe', pins: ['in']});
        wires.push(...busPins.map(pin => wire('cpu', pin, 'pit')),
            wire('pit_clock', 'clk', 'pit', 'clk0'),
            wire('inputs', 'reset', 'pit'),
            wire('inputs', 'vcc', 'pit', 'gate0'),
            wire('pit', 'out0', 'pit_probe', 'in'));
    }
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
    const cpuTerminal = pga ? i80386DXPackagePin : signal => signal;
    const pinWires = wires.map(({from, fromTerminal, to, toTerminal}) => wire(
        from, from === 'cpu' ? cpuTerminal(fromTerminal) : fromTerminal,
        to, to === 'cpu' ? cpuTerminal(toTerminal) : toTerminal
    ));
    if (pga) {
        for (const [pin, signal] of Object.entries(I80386DX_PGA132)) {
            if (signal === 'vcc' || signal === 'vss') {
                pinWires.push(wire('inputs', signal === 'vcc' ? 'vcc' : 'gnd', 'cpu', pin));
            } else if (Object.hasOwn(packageInputs, signal)) {
                pinWires.push(wire('inputs', signal, 'cpu', pin));
            }
        }
    }
    const describeParts = () => parts.map(({id, pins}) => ({
        id,
        terminals: pins.filter(pin => !pga || id !== 'cpu' || I80386DX_PGA132[pin] !== null)
    }));
    const authoredWires = editWires(pinWires, describeParts());
    if (!Array.isArray(authoredWires)) throw new TypeError('editWires must return an array');
    const editedWires = authoredWires.map(({from, fromTerminal, to, toTerminal}) =>
        wire(from, fromTerminal, to, toTerminal));
    if (pga) {
        for (const {from, fromTerminal, to, toTerminal} of editedWires) {
            for (const [part, pin] of [[from, fromTerminal], [to, toTerminal]]) {
                if (part === 'cpu' && I80386DX_PGA132[String(pin).toUpperCase()] === null) {
                    throw new CircuitFault('PGA_NO_CONNECT', `leave pin ${pin} unconnected`);
                }
            }
        }
    }
    const circuit = new Circuit({enabled, parts, wires: editedWires});
    const chips = [...memories.values()];
    const readCPUTerminal = pin => circuit.require('cpu', pin);
    const readCPU = signal => readCPUTerminal(cpuTerminal(signal));
    const readControl = pin => circuit.require('control', pin);
    let busPhase = 0, phases = 0, fault = null;
    let postByte = null, postWrites = 0;
    let signals = {posting: false, writingRam: false};

    function stepPhase({reset = false, holdReady = false} = {}) {
        if (fault) throw new CircuitFault('BOARD_FAULTED', 'reconstruct the memory board after a circuit fault');
        if (typeof reset !== 'boolean' || typeof holdReady !== 'boolean') throw new TypeError('phase inputs must be boolean');
        try {
            circuit.drive('inputs', {...packageInputs, reset: Number(reset), bs16_n: 1, vcc: 1, gnd: 0});
            circuit.drive('control', {ready_n: 1, ram_we_n: 1});
            if (uart) {
                if (reset) uart.reset();
                circuit.drive('com1', RELEASED_DATA);
            }
            if (timer) circuit.drive('pit', {...RELEASED_DATA, out0: pitOutput});
            circuit.settle();
            if (timer) {
                const timerReset = circuit.require('pit', 'reset');
                timerPhases = timerReset ? 0 : (timerPhases + 1) % (2 * PIT_CLOCK_HALF_PERIOD);
                const clockLevel = Math.floor(timerPhases / PIT_CLOCK_HALF_PERIOD) % 2;
                circuit.drive('pit_clock', {clk: clockLevel});
                circuit.settle();
                const clock = circuit.require('pit', 'clk0');
                if (timerReset) {
                    timer.reset();
                    pitOutput = 0;
                    pitTicks = 0;
                } else {
                    timer.counters[0].setGate(circuit.require('pit', 'gate0'));
                    if (pitClock === 1 && clock === 0) {
                        timer.advance(1);
                        pitTicks++;
                    }
                }
                pitClock = clock;
            }
            circuit.drive('cpu', cpu.beginPhase(readCPUTerminal));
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
            let serialAccess = null, serialByte = null;
            let timerAccess = null, timerByte = null;
            if (acknowledge) {
                if (readCPU('bs16_n') !== 1) {
                    throw new CircuitFault('UNSUPPORTED_INPUT', 'this memory board only has 32-bit banks');
                }
                if (uart) serialAccess = byteIOAccess(circuit, 'com1', COM1_BASE, 8);
                if (timer) timerAccess = byteIOAccess(circuit, 'pit', PIT_BASE, 4);
                if (timerAccess && (serialAccess || signals.posting || signals.writingRam)) {
                    throw new CircuitFault('IO_SELECT_OVERLAP', 'PIT and another bus target both selected');
                }
                if (serialAccess) {
                    const {register, lane} = serialAccess;
                    if (circuit.require('com1', 'w_r') !== Number(write)) {
                        throw new CircuitFault('COM1_DIRECTION_MISMATCH', 'COM1 and CPU disagree on W/R#');
                    }
                    if (write) {
                        serialByte = readBits(DATA.slice(lane * 8, lane * 8 + 8),
                            pin => circuit.require('com1', pin));
                    } else {
                        uartRead.setState(uart.getState());
                        const value = uartRead.read(register);
                        circuit.drive('com1', bitDrives(DATA, value * 256 ** lane));
                        circuit.settle();
                    }
                } else if (timerAccess) {
                    const {register, lane} = timerAccess;
                    if (circuit.require('pit', 'w_r') !== Number(write)) {
                        throw new CircuitFault('PIT_DIRECTION_MISMATCH', 'PIT and CPU disagree on W/R#');
                    }
                    if (write) timerByte = readBits(DATA.slice(lane * 8, lane * 8 + 8),
                        pin => circuit.require('pit', pin));
                    if (register !== 0 && (register !== 3 || !write || (timerByte & 0xc0))) {
                        throw new CircuitFault('UNSUPPORTED_PIT_PORT', 'wired PIT supports counter 0 and its control word');
                    }
                    if (register === 3 && (timerByte & 0x30) && ((timerByte & 1) ||
                        ![0, 2, 3].includes((timerByte >> 1) & 7))) {
                        throw new CircuitFault('UNSUPPORTED_PIT_MODE', 'wired PIT supports binary modes 0, 2 and 3');
                    }
                    if (!write) {
                        timerRead.setState(timer.getState());
                        const value = timerRead.read(register);
                        circuit.drive('pit', bitDrives(DATA, value * 256 ** lane));
                        circuit.settle();
                    }
                } else if (signals.posting) nextPost = readBits(DATA.slice(0, 8), pin => circuit.require('post', pin));
                else if (signals.writingRam) {
                    circuit.drive('control', {ram_we_n: 0});
                    settleBusMemories(circuit, chips);
                    circuit.drive('control', {ram_we_n: 1});
                    settleBusMemories(circuit, chips);
                } else if (write) throw new CircuitFault('UNMAPPED_CYCLE', 'no wired write target selected');
            }

            const completed = cpu.endPhase(readCPUTerminal);
            if (Boolean(completed) !== acknowledge) {
                throw new CircuitFault('BUS_PHASE_MISMATCH', 'controller and CPU disagree on completion');
            }
            if (acknowledge) busPhase = 0;
            if (serialAccess) {
                if (write) uart.write(serialAccess.register, serialByte);
                else uart.setState(uartRead.getState());
            }
            if (timerAccess) {
                if (write) timer.write(timerAccess.register, timerByte);
                else timer.setState(timerRead.getState());
            }
            if (timer) {
                circuit.drive('pit', {out0: pitOutput});
                circuit.settle();
                timerLevel = circuit.read('pit_probe', 'in');
            }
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
            postByte, postWrites, fault: fault ? {...fault} : null,
            ...(timer ? {pit: {clock: pitClock, ticks: pitTicks, out: timerLevel}} : {})
        };
    }

    return {
        stepPhase,
        snapshot,
        serialIn(byte) {
            if (!uart) return false;
            if (!Number.isInteger(byte) || byte < 0 || byte > 255) throw new RangeError('serial byte must be 0–255');
            uart.rxPush(byte);
            return true;
        },
        drainSerial() { return serialOutput.splice(0); },
        describeTopology() {
            return {parts: describeParts(), wires: editedWires.map(link => ({...link}))};
        },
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
