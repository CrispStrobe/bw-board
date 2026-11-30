// CP/M 2.2 Operating System Manual, sections 6.6 and 6.9: page zero must
// jump to the WBOOT entry in the BIOS jump table, not its implementation.
// https://www.cpm.z80.de/manuals/archive/cpm22htm/ch6.htm
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {createCpmSystem} from '../src/cpm-system.js';
import {Z80Machine, CPM64K} from '../src/z80-machine.js';

const rom = name => new Uint8Array(readFileSync(new URL(`../roms/cpm/${name}`, import.meta.url)));
const BIOS = 0xfa00;
const CCP = 0xe400;
const word = (memory, at) => memory[at] | (memory[at + 1] << 8);

// Original hand-encoded COM fixture. It knows no BIOS address: derive CONIN
// and CONOUT from the WBOOT address at 0001h, read/echo a byte, then JP 0000h.
const VECTOR_COM = Uint8Array.from([
    0x2a, 0x01, 0x00,       // ld hl,(1)
    0x11, 0x06, 0x00,       // ld de,6
    0x19,                   // add hl,de -> CONIN entry
    0x22, 0x1c, 0x01,       // ld (input+1),hl
    0x11, 0x03, 0x00,       // ld de,3
    0x19,                   // add hl,de -> CONOUT entry
    0x22, 0x1f, 0x01,       // ld (output+1),hl
    0xcd, 0x1b, 0x01,       // call input
    0x4f,                   // ld c,a
    0xcd, 0x1e, 0x01,       // call output
    0xc3, 0x00, 0x00,       // jp 0
    0xc3, 0x00, 0x00,       // input: jp patched
    0xc3, 0x00, 0x00        // output: jp patched
]);

function until(sys, predicate, message) {
    for (let step = 0; step < 1_000_000; step++) {
        if (predicate()) return;
        sys.step();
    }
    assert.fail(`${message}; PC=${sys.cpu.pc.toString(16)}`);
}

function boot(name) {
    const bios = rom(name);
    const config = name === 'bios-vdp.bin'
        ? {...CPM64K, ports: [...CPM64K.ports, {kind: 'vdp', name: 'vdp1', at: 0x98}]}
        : CPM64K;
    const output = [];
    const sys = createCpmSystem({ccpBdos: rom('cpm22-64k.bin'), bios,
        files: {'VECTORS.COM': VECTOR_COM}, Z80Machine, CPM64K: config,
        onSerial: byte => output.push(byte)});
    const input = word(bios, 10);
    const idle = () => sys.cpu.pc === input && sys.consoleIdle();
    until(sys, idle, 'cold boot did not reach the console');
    return {sys, bios, output, idle};
}

for (const name of ['bios.bin', 'bios-vdp.bin']) {
    test(`${name}: cold and warm boot publish the WBOOT jump-table entry`, () => {
        const {sys, bios, idle} = boot(name);
        assert.equal(sys.machine.mem[0], 0xc3);
        assert.equal(word(sys.machine.mem, 1), BIOS + 3,
            'page-zero WBOOT must identify the BIOS jump table');
        assert.notEqual(word(sys.machine.mem, 1), word(bios, 4),
            'the implementation address is not the public jump-table address');
        // Run a genuine transient that returns through page zero. Reading a
        // key through derived BIOS calls also makes the vector executable.
        sys.sendText('VECTORS\r');
        until(sys, () => sys.cpu.pc === 0x100, 'CCP did not load VECTORS.COM');
        sys.sendKey(0x51);
        until(sys, () => sys.cpu.pc === BIOS + 3, 'guest did not return through WBOOT');
        until(sys, () => sys.cpu.pc === CCP, 'WBOOT did not restore and enter CCP');
        until(sys, idle, 'warm boot did not return to the console');
        assert.equal(word(sys.machine.mem, 1), BIOS + 3,
            'warm boot must preserve the public jump-table address');
    });

    test(`${name}: a COM derives BIOS input/output from page zero across warm boots`, () => {
        const {sys, bios, output, idle} = boot(name);
        for (const [input, expected] of [[0x51, 0x51], [0xd2, 0x52]]) {
            sys.sendText('VECTORS\r');
            until(sys, () => sys.cpu.pc === 0x100, 'CCP did not load VECTORS.COM');
            assert.deepEqual(sys.machine.mem.slice(0x100, 0x100 + VECTOR_COM.length), VECTOR_COM,
                'the CCP must load the original authored fixture');
            const start = output.length;
            sys.sendKey(input);
            const warmBoot = word(bios, 4);
            until(sys, () => sys.cpu.pc === BIOS + 3 || sys.cpu.pc === warmBoot,
                'derived BIOS calls did not return to warm boot');
            assert.deepEqual(output.slice(start), [expected],
                'derived CONIN and CONOUT must echo exactly the seven-bit input byte');
            until(sys, () => sys.cpu.pc === CCP, 'WBOOT did not restore and enter CCP');
            until(sys, idle, 'warm boot did not return to the console');
        }
    });
}
