import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
    DigitalCircuit, bitPins, bitDrives, readBits
} from '../src/experimental/digital-circuit.js';
import {CompiledDigitalCircuit} from '../src/experimental/compiled-digital-circuit.js';
import {I80386DXBootCPU} from '../src/experimental/i80386dx-boot-cpu.js';

const addressPins = bitPins('a', 32).slice(2);
const dataPins = bitPins('d', 32);
const enablePins = bitPins('be', 4).map(pin => `${pin}_n`);
const controlPins = ['reset', 'ready_n', 'bs16_n'];
const ioPins = [...addressPins, ...dataPins, ...enablePins, 'ads_n', 'm_io', 'w_r', 'd_c'];
const resetVector = 0xfffffff0;
const released = Object.fromEntries(dataPins.map(pin => [pin, 'Z']));

function fixture(Circuit, program) {
    const cpu = new I80386DXBootCPU({enabled: true});
    const circuit = new Circuit({
        enabled: true,
        parts: [
            cpu.part(),
            {id: 'control', pins: controlPins, outputs: controlPins},
            {id: 'fixture', pins: ioPins, outputs: dataPins}
        ],
        wires: [
            ...controlPins.map(pin => ({from: 'control', fromTerminal: pin, to: 'cpu', toTerminal: pin})),
            ...ioPins.map(pin => ({from: 'fixture', fromTerminal: pin, to: 'cpu', toTerminal: pin}))
        ]
    });
    const readCPU = pin => circuit.require('cpu', pin);
    const readFixture = pin => circuit.require('fixture', pin);
    const transfers = [];

    function phase({reset = false, holdPort = null, input = 0x62} = {}) {
        circuit.drive('control', {reset: Number(reset), ready_n: 1, bs16_n: 1});
        circuit.drive('fixture', released);
        circuit.settle();
        const drive = cpu.beginPhase(readCPU);
        circuit.drive('cpu', drive);
        circuit.settle();
        const lane = enablePins.findIndex(pin => circuit.read('fixture', pin) === 0);
        if (lane < 0) {
            assert.equal(cpu.endPhase(readCPU), null);
            return {selected: false};
        }
        const address = readBits(addressPins, readFixture) * 4 + lane;
        const memory = readFixture('m_io') === 1;
        const write = readFixture('w_r') === 1;
        if (!write) {
            const byte = memory ? program[address - resetVector] : input;
            // The unselected lanes are driven low by this fixture.
            if (byte === null) circuit.drive('fixture', {...bitDrives(dataPins, 0), [dataPins[lane * 8]]: 'Z'});
            else if (byte !== undefined) circuit.drive('fixture', bitDrives(dataPins, byte * 256 ** lane));
        }
        circuit.drive('control', {ready_n: Number(!memory && address === holdPort)});
        circuit.settle();
        const result = cpu.endPhase(readCPU);
        if (result) transfers.push(write ?
            {...result, value: readBits(dataPins.slice(lane * 8, lane * 8 + 8), readFixture)} : result);
        return {address, memory, selected: true, status: [drive.m_io, drive.w_r, drive.d_c]};
    }

    function until(predicate, options) {
        for (let i = 0; i < 160; i++) {
            const current = phase(options);
            if (predicate(current)) return current;
        }
        assert.fail('wired I/O exceeded the phase budget');
    }

    phase({reset: true});
    return {
        cpu, phase, until,
        io: () => transfers.filter(({kind}) => kind.startsWith('io-')),
        run(options) { until(() => cpu.snapshot().status === 'halted', options); }
    };
}

for (const Circuit of [DigitalCircuit, CompiledDigitalCircuit]) {
    test(`${Circuit.name}: a stalled IN from COM1+5 samples the lane on READY# and OUT follows`, () => {
        const f = fixture(Circuit, [0xba, 0xfd, 0x03, 0xec, 0xe6, 0x80, 0xf4]);
        const isInput = cycle => cycle.selected && !cycle.memory && cycle.address === 0x3fd;
        const first = f.until(isInput, {holdPort: 0x3fd, input: 0x23});
        assert.deepEqual(first.status, [0, 0, 1]);
        for (let i = 0; i < 6; i++) f.phase({holdPort: 0x3fd, input: 0x23});
        assert.equal(f.cpu.snapshot().retired, 1);
        assert.equal(f.cpu.snapshot().eax, 0);
        assert.deepEqual(f.io(), []);

        f.run({input: 0x62});
        assert.deepEqual(f.io().map(({kind, address, width, value}) => [kind, address, width, value]), [
            ['io-read', 0x3fd, 1, 0x62],
            ['io-write', 0x80, 1, 0x62]
        ]);
        assert.ok(f.io()[0].waits > 0);
        assert.equal(f.cpu.snapshot().eax, 0x62);
    });

    test(`${Circuit.name}: RESET cancels a held immediate IN and the reboot writes through DX`, () => {
        const f = fixture(Circuit, [0xb8, 0x34, 0x12, 0xe4, 0x81, 0xba, 0xfa, 0x03, 0xee, 0xf4]);
        f.until(cycle => cycle.selected && !cycle.memory, {holdPort: 0x81, input: 0x11});
        for (let i = 0; i < 5; i++) f.phase({holdPort: 0x81, input: 0x11});
        f.phase({reset: true});
        assert.equal(f.cpu.snapshot().retired, 0);
        assert.deepEqual(f.io(), []);
        f.run({input: 0x77});
        assert.deepEqual(f.io().map(({kind, address, width, value}) => [kind, address, width, value]), [
            ['io-read', 0x81, 1, 0x77],
            ['io-write', 0x3fa, 1, 0x77]
        ]);
        assert.equal(f.cpu.snapshot().eax, 0x1277);
    });

    test(`${Circuit.name}: a floating I/O data pin faults before IN can retire`, () => {
        const f = fixture(Circuit, [0xe4, 0x81, 0xe6, 0x80, 0xf4]);
        assert.throws(() => f.run({input: null}), /FLOATING: cpu\.d8/);
        assert.equal(f.cpu.snapshot().retired, 0);
        assert.equal(f.cpu.snapshot().status, 'faulted');
        assert.deepEqual(f.io(), []);
    });
}
