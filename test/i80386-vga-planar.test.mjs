import assert from 'node:assert/strict';
import test from 'node:test';
import {renderI80386VgaFrame} from '../src/experimental/i80386-vga-frame.js';

test('OpenGEM 640×480 scanout keeps reading all four planes as the guest changes the CPU write mask', () => {
    // OpenGEM's live VGA registers after drawing its desktop. The map mask
    // starts at 0Fh and becomes 08h during the desktop's normal write sequence.
    const registers = {
        misc: 0xe3,
        seq: [3, 1, 15, 0, 6],
        gc: [0, 0, 0, 0, 3, 0, 5, 15, 255],
        crtc: [95, 79, 80, 130, 84, 128, 11, 62, 0, 64, 0, 0, 0, 0, 0, 0, 234, 140, 223, 40, 0, 231, 4, 227, 255],
        attr: [63, 36, 18, 54, 9, 45, 27, 7, 56, 4, 2, 6, 1, 5, 3, 0, 1, 0, 15, 0, 0],
        dac: new Uint8Array(768),
        dacMask: 0xff
    };
    registers.dac.set([63, 0, 0], 36 * 3);
    registers.dac.set([0, 0, 63], 4 * 3);
    const planes = Array.from({length: 4}, () => new Uint8Array(65536));
    planes[0][0] = 0xc0;
    const machine = {vgaMemory: {registerSource: {getVideoState: () => registers}, planes}};
    const first = renderI80386VgaFrame(machine);
    assert.deepEqual([first.width, first.height, first.mode], [640, 480, 0x12]);
    assert.deepEqual([...first.rgba.slice(0, 8)], [255, 0, 0, 255, 255, 0, 0, 255]);

    registers.seq[2] = 8;
    planes[3][0] = 0x40;
    const desktop = renderI80386VgaFrame(machine);
    assert.deepEqual([...desktop.rgba.slice(0, 8)], [255, 0, 0, 255, 0, 0, 255, 255]);

    registers.seq[2] = 0;
    assert.deepEqual([...renderI80386VgaFrame(machine).rgba.slice(0, 8)], [...desktop.rgba.slice(0, 8)]);
    registers.crtc[0x13] = 41;
    assert.match(renderI80386VgaFrame(machine).unsupported, /outside qualified/);
});
