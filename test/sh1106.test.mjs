import {test} from 'node:test';
import assert from 'node:assert/strict';
import {getDevice} from '../src/devices.js';
import {registerSSD1306, registerSH1106} from '../src/devices/ssd1306.js';

registerSSD1306();
registerSH1106();

function commands(state, ...bytes) {
    for (const byte of bytes) {
        assert.equal(state.i2cHandlers.onAddress(0x3c, 0), true);
        assert.equal(state.i2cHandlers.onWriteByte(0), true);
        assert.equal(state.i2cHandlers.onWriteByte(byte), true);
        state.i2cHandlers.onStop();
    }
}

test('SH1106 stops at the last column of a 132-column page and projects the visible window', () => {
    const kind = getDevice('sh1106');
    const part = {params: {columnOffset: 2}};
    const state = kind.init(part);

    commands(state, 0xb3, 0x11, 0x08); // Start at column 24.
    assert.equal(state.col, 24);
    commands(state, 0x18, 0x01); // Column 129, the final visible column.
    assert.equal(state.i2cHandlers.onAddress(0x3c, 0), true);
    for (const byte of [0x40, 0xff, 0x81, 0x42])
        assert.equal(state.i2cHandlers.onWriteByte(byte), true);
    state.i2cHandlers.onStop();

    assert.equal(state.page, 3);
    assert.equal(state.col, 131);
    assert.equal(state.i2cHandlers.onAddress(0x3c, 1), false);
    commands(state, 0x10, 0);
    assert.equal(state.i2cHandlers.onAddress(0x3c, 0), true);
    for (const byte of [0x40, 0x24, 0x18, 0x11])
        assert.equal(state.i2cHandlers.onWriteByte(byte), true);
    state.i2cHandlers.onStop();
    const start = 3 * 132;
    assert.deepEqual(Array.from(state.ram.slice(start, start + 3)), [0x24, 0x18, 0x11]);
    assert.deepEqual(Array.from(state.ram.slice(start + 129, start + 132)), [0xff, 0x81, 0x42]);
    assert.equal(state.fb[3 * 128], 0x11);
    assert.equal(state.fb[3 * 128 + 127], 0xff);
    assert.equal(state.fb[4 * 128], 0);

    commands(state, 0xae, 0xad, 0x8a, 0xaf);
    assert.equal(state.chargePump, false);
    assert.equal(state.displayOn, true);
    commands(state, 0xae, 0xad, 0x8b, 0xaf);
    assert.equal(state.chargePump, true);
    kind.control(part, state, 'clear');
    assert.ok(state.ram.every(byte => byte === 0));
    kind.control(part, state, 'pixel', [0, 0, true]);
    assert.equal(state.ram[2], 1);
    assert.equal(state.fb[0], 1);
});

test('SSD1306 horizontal addressing still increments the page at the column boundary', () => {
    const state = getDevice('ssd1306').init({});
    commands(state, 0x20, 0);
    commands(state, 0x21, 127, 127, 0x22, 3, 4);
    assert.equal(state.i2cHandlers.onAddress(0x3c, 0), true);
    for (const byte of [0x40, 0xa5, 0x5a])
        assert.equal(state.i2cHandlers.onWriteByte(byte), true);
    state.i2cHandlers.onStop();

    assert.equal(state.fb[3 * 128 + 127], 0xa5);
    assert.equal(state.fb[4 * 128 + 127], 0x5a);
    assert.equal(state.page, 3);
});
