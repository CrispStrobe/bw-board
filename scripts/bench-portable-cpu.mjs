// SPDX-License-Identifier: MIT
import W65C02 from '../src/w65c02.js';
import Z80 from '../src/z80.js';

const entry = 0x0200;
const warmupIterations = 25_000;
const measuredIterations = 250_000;

function run(Cpu, program, outputAddress, instructionsPerLoop, cyclesPerLoop, iterations) {
    const ram = new Uint8Array(0x10000);
    ram.set(program, entry);
    const cpu = new Cpu({
        read: address => ram[address],
        write: (address, value) => { ram[address] = value; }
    });
    cpu.pc = entry;
    const steps = iterations * instructionsPerLoop;
    const started = Date.now();
    for (let step = 0; step < steps; step++) cpu.step();
    const milliseconds = Date.now() - started;
    const output = iterations & 0xff;
    const cycles = iterations * cyclesPerLoop;
    if (cpu.pc !== entry || cpu.a !== output || ram[outputAddress] !== output || cpu.cycles !== cycles) {
        throw new Error('CPU loop produced the wrong final state');
    }
    return {steps, cycles, output, milliseconds};
}

const workloads = [
    {core: 'w65c02', Cpu: W65C02, program: [0xe8, 0x8a, 0x85, 0x10, 0x4c, 0x00, 0x02],
        outputAddress: 0x10, instructionsPerLoop: 4, cyclesPerLoop: 10}, // INX, TXA, STA, JMP
    {core: 'z80', Cpu: Z80, program: [0x3c, 0x32, 0x00, 0x40, 0xc3, 0x00, 0x02],
        outputAddress: 0x4000, instructionsPerLoop: 3, cyclesPerLoop: 27} // INC A, LD, JP
];

for (const {core, Cpu, program, outputAddress, instructionsPerLoop, cyclesPerLoop} of workloads) {
    run(Cpu, program, outputAddress, instructionsPerLoop, cyclesPerLoop, warmupIterations);
    const result = run(Cpu, program, outputAddress, instructionsPerLoop, cyclesPerLoop, measuredIterations);
    console.log(JSON.stringify({core, ...result}));
}
