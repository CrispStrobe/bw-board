// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createDebugTarget} from '../src/debug-target-factory.js';

const elf = Uint8Array.from([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1, 0, ...new Array(44).fill(0)]);
const pinConfig = new Array(32).fill(0);

async function checkI2cFeedback(topology) {
    const history = [];
    const injected = [];
    const batches = [];
    const readings = new Map();
    const parts = [{id: 'mcu', kind: 'microbit_breakout'}, {id: 'sensor', kind: 'tcs34725'}];
    const net = (id, ...terminals) => ({id, terminals: terminals.map(([part, terminal]) => ({part, terminal}))});
    const nets = [
        net('clock', ['mcu', 'p0'], ['sensor', 'scl']),
        net('data', ['mcu', 'p1'], ['sensor', 'sda'])
    ];
    if (topology !== 'direct') {
        parts.push({id: 'level', kind: 'level_shifter4'});
        nets.splice(0, 2,
            net('clock-lv', ['mcu', 'p0'], ['level', 'lv1']),
            net('data-lv', ['mcu', 'p1'], ['level', 'lv2']),
            net('clock-hv', ['level', 'hv1'], ['sensor', 'scl']),
            net('data-hv', ['level', topology === 'disconnected' ? 'hv3' : 'hv2'], ['sensor', 'sda']));
    }
    let now = 0;
    let at = 0n;
    let sdaChannel;
    let edge;
    let direction = 0;
    const board = {
        parts,
        nets,
        getNets: () => nets,
        advanceTo(time) { at = time; },
        setPin(pin, mode, high) {
            history.push({pin, mode, high, at});
            readings.set(pin, mode === 'input' ? Number(pin !== 'p1' || now < 64) : Number(high));
        },
        readPin: pin => readings.get(pin)
    };
    const registerState = {odr: 0, pin_cnf: pinConfig};
    const sim = {
        get_pc: () => 0x100,
        watch_logic_signals(refs) {
            sdaChannel = refs.findIndex(ref => ref.peripheral === 'gpio0' && ref.pin === 3);
            return refs.map(() => ({value: true}));
        },
        get_peripheral_snapshot(port) {
            return {...registerState, dir: port === 'gpio0' ? direction : 0};
        },
        pin_routing(refs) {
            return refs.map(ref => ({mode: direction && ref.pin === 3 ? 'output' : 'input'}));
        },
        set_board_io_input(pin, high) { injected.push({pin, high, now}); },
        step_batch(cycles) {
            batches.push(cycles);
            now += cycles;
            direction = now < 64 ? 8 : 0;
            edge = {ch: sdaChannel, cycle: now, value: true};
            return cycles;
        },
        read_logic_edges() {
            const edges = edge ? [edge] : [];
            edge = null;
            return {nowCycle: now, cursor: now, edges};
        }
    };
    const wasm = {WasmSimulator: {new_from_config: () => sim}};
    const {target, adapter, refusals} = await createDebugTarget('labwired', {
        wasm, board, firmware: elf, chipKind: 'microbit_v2'
    });
    assert.deepEqual(refusals, []);
    if (topology === 'disconnected') {
        assert.equal(adapter.maxBatchCycles, undefined);
        return;
    }
    assert.equal(adapter.maxBatchCycles, 32);
    target.run();
    target.runFor(1000);
    assert.deepEqual(batches, [32, 32]);
    assert.deepEqual(history.filter(({pin}) => pin === 'p1'), [
        {pin: 'p1', mode: 'input', high: false, at: 0n},
        {pin: 'p1', mode: 'pushpull', high: false, at: 500n},
        {pin: 'p1', mode: 'input', high: false, at: 1000n}
    ]);
    assert.ok(injected.some(sample => sample.pin === 'p1' && sample.now === 64 && !sample.high));
    assert.ok(!injected.some(sample => sample.pin === 'p1' && sample.now === 32));
}

for (const topology of ['direct', 'shifted']) {
    test(`the micro:bit ${topology} I²C runner samples GPIO direction and latch across ACK`,
        () => checkI2cFeedback(topology));
}
test('a level shifter on the wrong channel cannot supply I²C feedback',
    () => checkI2cFeedback('disconnected'));
