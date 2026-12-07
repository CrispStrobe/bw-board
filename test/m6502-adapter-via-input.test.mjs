import assert from 'node:assert/strict';
import test from 'node:test';
import {createM6502Adapter} from '../src/m6502-adapter.js';

test('VIA input reads see a released, externally driven pin within a CPU slice', () => {
    const adapter = createM6502Adapter();
    let driven = false;
    let pullup = 1;
    const edges = [];
    adapter.attachBoard({
        setPin(pin, mode, high) {
            assert.equal(pin, 'via1.PB7');
            assert.equal(high, false);
            edges.push(mode);
            driven = mode === 'pushpull';
        },
        readPin(pin) {
            return pin === 'via1.PB7' && !driven ? pullup : 0;
        }
    });
    const via = adapter.machine.chips.via1;
    via.write(2, 0x80);
    assert.equal(via.read(0), 0);
    via.write(2, 0);
    assert.equal(via.read(0), 0x80);
    pullup = 0;
    assert.equal(via.read(0), 0);
    via.write(2, 0x80);
    assert.deepEqual(edges, ['pushpull', 'input', 'pushpull']);
});
