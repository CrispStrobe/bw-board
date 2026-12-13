// SPDX-License-Identifier: BSD-3-Clause
import {registerDevice} from '../devices.js';

const WIDTH = 128;
const HEIGHT = 160;
const ROW_OFFSET = 2;
const TERMINALS = ['vcc', 'gnd', 'cs', 'rst', 'dc', 'mosi', 'sck'];

function reset (state) {
    state.gram.fill(0);
    state.revision++;
    Object.assign(state, {
        displayOn: false, sleeping: true, format: 0, orientation: 0,
        command: null, parameters: [], pixelHigh: null, writing: false,
        left: 0, right: 131, top: 0, bottom: 161, x: 0, y: 0,
        bits: 0, byte: 0, writes: 0
    });
}

function acceptByte (state, byte, data) {
    if (!data) {
        state.command = byte;
        state.parameters.length = 0;
        state.pixelHigh = null;
        state.writing = false;
        switch (byte) {
        case 0x01: reset(state); break;
        case 0x10: state.sleeping = true; break;
        case 0x11: state.sleeping = false; break;
        case 0x28: state.displayOn = false; break;
        case 0x29: state.displayOn = true; break;
        case 0x2c:
            state.x = state.left;
            state.y = state.top;
            state.writing = state.format === 5 && state.orientation === 0;
            break;
        }
        return;
    }
    if (state.writing) {
        if (state.pixelHigh === null) {
            state.pixelHigh = byte;
            return;
        }
        const {x, y} = state;
        const row = y - ROW_OFFSET;
        if (x < WIDTH && row >= 0 && row < HEIGHT) {
            const address = row * WIDTH + x;
            const color = (state.pixelHigh << 8) | byte;
            if (state.gram[address] !== color) {
                state.gram[address] = color;
                state.revision++;
            }
            state.writes++;
        }
        state.pixelHigh = null;
        if (++state.x > state.right) {
            state.x = state.left;
            if (++state.y > state.bottom) state.y = state.top;
        }
        return;
    }
    if (state.command === 0x3a) state.format = byte;
    if (state.command === 0x36) state.orientation = byte;
    if ((state.command !== 0x2a && state.command !== 0x2b) || state.parameters.length >= 4) return;
    state.parameters.push(byte);
    if (state.parameters.length !== 4) return;
    const [startHigh, startLow, endHigh, endLow] = state.parameters;
    const limit = state.command === 0x2a ? 131 : 161;
    const start = Math.min(limit, startHigh * 256 + startLow);
    const end = Math.max(start, Math.min(limit, endHigh * 256 + endLow));
    if (state.command === 0x2a) [state.left, state.right] = [start, end];
    else [state.top, state.bottom] = [start, end];
}

/**
 * Write-only, mode-0 ST7735R module. The 128×160 window starts at GRAM row 2.
 * This module handles the default orientation, RGB565, sleep, display enable
 * and address-window writes. Reads and programmable RGB conversion tables are
 * outside this model; each stored pixel retains its RGB565 word.
 */
export function registerST7735R () {
    registerDevice('st7735r', {
        terminals: TERMINALS,
        digitalFastPath: true,
        init () {
            const state = {gram: new Uint16Array(WIDTH * HEIGHT), width: WIDTH, height: HEIGHT,
                active: false, clockHigh: false, revision: 0};
            reset(state);
            return state;
        },
        update (_part, state, read) {
            const ground = read('gnd');
            const supply = read('vcc') - ground;
            const threshold = ground + supply / 2;
            const active = supply >= 2.7 && read('rst') > threshold;
            if (!active && state.active) reset(state);
            state.active = active;
            const high = read('sck') > threshold;
            if (!active || read('cs') > threshold) {
                state.bits = 0;
                state.byte = 0;
            } else if (high && !state.clockHigh) {
                state.byte = (state.byte << 1) | Number(read('mosi') > threshold);
                if (++state.bits === 8) {
                    acceptByte(state, state.byte, read('dc') > threshold);
                    state.bits = 0;
                    state.byte = 0;
                }
            }
            state.clockHigh = high;
            return false;
        }
    });
}


const frames = new WeakMap();

/** Return the visible frame, based solely on the simulated module state. */
export function st7735rFrame (state) {
    if (!state?.gram) return null;
    const visible = state.active && state.displayOn && !state.sleeping;
    const previous = frames.get(state);
    if (previous?.visible === visible && previous.revision === state.revision) return previous.frame;
    const rgba = new Uint8ClampedArray(WIDTH * HEIGHT * 4);
    for (let i = 0; i < state.gram.length; i++) {
        const color = visible ? state.gram[i] : 0;
        rgba[i * 4] = ((color >> 11) & 31) * 255 / 31;
        rgba[i * 4 + 1] = ((color >> 5) & 63) * 255 / 63;
        rgba[i * 4 + 2] = (color & 31) * 255 / 31;
        rgba[i * 4 + 3] = 255;
    }
    const frame = {width: WIDTH, height: HEIGHT, rgba};
    frames.set(state, {visible, revision: state.revision, frame});
    return frame;
}
