// SPDX-License-Identifier: MIT
// Replay data from scripts/electron-reference.mjs. No emulator needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createElectron} from '../src/electron.js';
import {createNMOS6502Call} from '../src/nmos6502-guest.js';

const record = JSON.parse(readFileSync(new URL('fixtures/electron-reference.json', import.meta.url)));

test('BASIC II machine-code stores and the edited first byte light the same number of pixels', () => {
  assert.deepEqual(record.stores.map(s => s.value), [255, 129]);
  for (const {value, lit} of record.stores) {
    const machine = createElectron(), {memory} = machine;
    memory.set([0xa9, value, 0x8d, 0, 0x30, 0x60], 0x2000);
    const call = createNMOS6502Call({machine, memory, pc: 0x2000});
    call.step();
    assert.deepEqual(call.step().writes, [{address: 0x3000, previous: 0, value}]);
    assert.equal(machine.snapshot().pixels.slice(0, 16).filter(Boolean).length, lit);
  }
});

test('BASIC II display starts and all seven normalized raster digests agree', () => {
  assert.deepEqual(record.screens.map(s => s.mode), [0, 1, 2, 3, 4, 5, 6]);
  for (const {mode, base, count, sha256} of record.screens) {
    const machine = createElectron({mode});
    assert.equal(machine.start, base);
    let state = 17;
    for (let address = base; address < 32768; address++) {
      state = (state * 25173 + 13849) & 65535;
      machine.memory[address] = state >>> 8;
    }
    const {width, height, pixels} = machine.snapshot();
    // Drop the two spacer lines after each eight-line text row.
    const active = height === 250 ? pixels.filter((_, i) => Math.floor(i / width) % 10 < 8) : pixels;
    assert.equal(active.length, count);
    assert.equal(createHash('sha256').update(active).digest('hex'), sha256, 'mode ' + mode);
  }
});

test('negative key scans agree with BASIC II for six sets of held keys', () => {
  const codes = {65: -66, 32: -99, 16: -1, 90: -98};
  const machine = createElectron();
  assert.equal(record.scans.length, 6);
  for (const {keys, reply} of record.scans) {
    machine.setKeys(keys.map(k => codes[k]));
    assert.deepEqual([-66, -99, -1, -98].map(k => machine.keyDown(k) ? 255 : 0), reply);
  }
});

test('measured SOUND counter values yield the intended pitch range', () => {
  // A4 = 440 Hz at P=88. The stock eight-bit pitch table is approximate.
  // This checks the divider scale. The external run records no audio.
  assert.deepEqual(record.tones.map(t => t[0]), [0, 52, 88, 100, 136]);
  const machine = createElectron();
  machine.write(0xfe07, 2);
  for (const [pitch, counter] of record.tones) {
    machine.write(0xfe06, counter);
    const target = 440 * (2 ** ((pitch - 88) / 48));
    const {hz, enabled} = machine.snapshot().sound;
    assert.ok(enabled && Math.abs(hz / target - 1) < 0.02);
  }
});
