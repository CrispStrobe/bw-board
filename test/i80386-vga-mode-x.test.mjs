import assert from 'node:assert/strict';
import test from 'node:test';
import {renderI80386VgaFrame} from '../src/experimental/i80386-vga-frame.js';

function allegroModeX () {
    // CRTC, sequencer and GC values read from the DOjS 1.14.0 guest in QEMU.
    const state = {
        misc: 0xe3, seq: [3, 1, 15, 0, 6], gc: [0, 0, 0, 0, 0, 64, 5, 15, 255],
        crtc: [95, 79, 80, 130, 84, 128, 13, 62, 0, 65, 0, 0, 0, 0, 0, 0, 234, 172, 223, 40, 0, 231, 6, 227, 255],
        attr: new Uint8Array(0x15), dac: new Uint8Array(768), dacMask: 0xff
    };
    state.attr[0x10] = 0x41;
    state.attr[0x12] = 15;
    const planes = Array.from({length: 4}, () => new Uint8Array(65536));
    const machine = {vgaMemory: {registerSource: {getVideoState: () => state}, planes}};
    return {machine, state, planes};
}

test('Allegro 320-by-240 Mode X preserves the four VGA planes and the final scanline', () => {
    const {machine, state, planes} = allegroModeX();
    state.dac.set([63, 0, 0, 0, 63, 0, 0, 0, 63, 63, 63, 63], 3);
    const start = 0x4b00;
    state.crtc[0x0c] = start >> 8;
    for (let plane = 0; plane < planes.length; plane++) {
        planes[plane][start] = plane + 1;
        planes[plane][start + 239 * 80 + 79] = plane + 1;
    }
    const expected = [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255];
    const frame = renderI80386VgaFrame(machine);
    assert.equal(frame.width, 320);
    assert.equal(frame.height, 240);
    assert.deepEqual([...frame.rgba.slice(0, 16)], expected);
    assert.deepEqual([...frame.rgba.slice(-16)], expected);
    state.dacMask = 0;
    assert.deepEqual([...renderI80386VgaFrame(machine).rgba.slice(-4)], [0, 0, 0, 255]);
});

test('the Mode X path leaves unknown address and panning configurations unsupported', () => {
    const {machine, state} = allegroModeX();
    state.crtc[0x14] = 0x40;
    assert.match(renderI80386VgaFrame(machine).unsupported, /outside qualified/);
    state.crtc[0x14] = 0;
    state.attr[0x13] = 1;
    assert.match(renderI80386VgaFrame(machine).unsupported, /outside qualified/);
});
