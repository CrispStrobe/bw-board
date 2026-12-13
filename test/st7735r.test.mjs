// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import test from 'node:test';
import {st7735rFrame} from '../src/devices/st7735r.js';
import {getDevice} from '../src/devices.js';
import {registerAllDevices} from '../src/register-all.js';

test('ST7735R decodes SPI into the cropped framebuffer only with power, reset and chip select', () => {
    registerAllDevices();
    const model = getDevice('st7735r');
    const part = {id: 'tft', kind: 'st7735r'};
    const state = model.init(part);
    const pins = {vcc: 3.3, gnd: 0, cs: 3.3, rst: 3.3, dc: 0, mosi: 0, sck: 0};
    const update = () => model.update(part, state, pin => pins[pin]);
    const byte = (value, data) => {
        pins.dc = data ? 3.3 : 0;
        for (let mask = 0x80; mask; mask >>= 1) {
            pins.mosi = value & mask ? 3.3 : 0;
            pins.sck = 3.3;
            update();
            pins.sck = 0;
            update();
        }
    };
    const command = (opcode, ...params) => {
        pins.cs = 0;
        byte(opcode, false);
        for (const value of params) byte(value, true);
        pins.cs = 3.3;
        update();
    };
    byte(0x29, false);
    assert.equal(state.displayOn, false);
    command(0x11);
    command(0x29);
    command(0x3a, 5);
    command(0x2a, 0, 0, 0, 1);
    command(0x2b, 0, 1, 0, 2);
    command(0x2c, 0xff, 0xff, 0xff, 0xff, 0xf8, 0x1f, 0x07, 0xe0);
    assert.deepEqual([state.width, state.height], [128, 160]);
    assert.deepEqual([...state.gram.slice(0, 3)], [0xf81f, 0x07e0, 0]);
    assert.equal(state.writes, 2);
    const frame = st7735rFrame(state);
    assert.deepEqual([...frame.rgba.slice(0, 8)], [255, 0, 255, 255, 0, 255, 0, 255]);
    assert.equal(st7735rFrame(state), frame);
    assert.equal(state.sleeping, false);
    assert.equal(state.displayOn, true);
    for (const pin of ['rst', 'vcc']) {
        pins[pin] = 0;
        update();
        command(0x29);
        assert.equal(state.displayOn, false);
        assert.equal(state.writes, 0);
        assert.deepEqual([...st7735rFrame(state).rgba.slice(0, 4)], [0, 0, 0, 255]);
        pins[pin] = 3.3;
        update();
        command(0x29);
        assert.equal(state.displayOn, true);
    }
});
