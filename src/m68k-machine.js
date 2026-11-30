// SPDX-License-Identifier: MIT

export const M68K_BENCH = Object.freeze({
    cpu: '68000',
    rom: Object.freeze({base: 0, bytes: 0x10000}),
    ram: Object.freeze({base: 0x100000, bytes: 0x100000}),
    uart: Object.freeze({status: 0xf00000, data: 0xf00002})
});

/** A ROM/RAM/UART bench. The caller owns scheduling and worker isolation. */
export async function createM68kMachine (createCpu, {rom, onSerial = () => {}}) {
    if (!(rom instanceof Uint8Array) || rom.length < 8 || rom.length > M68K_BENCH.rom.bytes) {
        throw new RangeError('68000 ROM must contain reset vectors and fit in 64 KiB.');
    }
    const image = rom.slice();
    const cpu = await createCpu({onSerial});
    const reset = () => {
        cpu._bw68k_init(0);
        cpu.HEAPU8.set(image, cpu._bw68k_rom());
        cpu._bw68k_reset(0, 0);
    };
    reset();
    return {
        reset,
        runFor (cycles) {
            if (!Number.isInteger(cycles) || cycles < 1 || cycles > 100000) {
                throw new RangeError('Use a 68000 CPU slice of 1–100000 cycles.');
            }
            const elapsed = cpu._bw68k_run(cycles);
            if (elapsed < 0) throw new Error('68000 CPU accessed unmapped memory.');
            return elapsed;
        },
        sendSerial (byte) {
            if (!Number.isInteger(byte) || byte < 0 || byte > 255) throw new RangeError('Expected a serial byte.');
            return Boolean(cpu._bw68k_rx(byte));
        },
        registers () {
            const read = index => cpu._bw68k_get(index) >>> 0;
            return {
                d: Array.from({length: 8}, (_, index) => read(index)),
                a: Array.from({length: 8}, (_, index) => read(8 + index)),
                pc: read(16),
                sr: read(17)
            };
        }
    };
}
