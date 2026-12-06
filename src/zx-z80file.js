/**
 * .Z80 — the archive's dominant Spectrum snapshot format, all three
 * header generations. 48K and 128K machines.
 *
 * v1: 30-byte header, then the whole 48K ($4000-$FFFF), optionally
 *     ED-ED run-compressed, terminated by 00 ED ED 00.
 * v2/v3: header PC == 0 flags an extra header (length word at 30,
 *     real PC at 32, hardware mode at 34), then PAGES: each is
 *     [len:word][page#][data], len $FFFF meaning 16384 bytes stored
 *     uncompressed.
 *     48K page numbers: 8 → $4000, 4 → $8000, 5 → $C000.
 *     128K page numbers: 3-10 → banks 0-7 (page# - 3 = bank).
 *     Byte 35: last OUT $7FFD (bank switching state).
 *     Bytes 39-55: AY register contents (17 bytes, when the chip exists).
 *
 * Compression, both directions: ED ED nn vv = nn repeats of vv. A run
 * is only encoded at length 5+, EXCEPT runs of ED which encode from
 * length 2 (two literal EDs would read as a run marker); a single
 * literal ED forces the following byte literal, per the spec.
 *
 * loadZ80/saveZ80 mirror zx-sna.js: registers onto machine.cpu, RAM
 * into machine.mem, border to the ULA. saveZ80 writes v1 compressed —
 * every emulator since 1989 reads that.
 */

import { loadSNA, loadSNA128, SNA_SIZE, SNA128_SIZE } from './zx-sna.js';

const RAM_BASE = 0x4000;
const RAM_LEN = 49152;

/** ED-ED run compression (v1 body rules). */
export function compressZ80(data) {
    const out = [];
    let i = 0;
    while (i < data.length) {
        const v = data[i];
        let run = 1;
        while (i + run < data.length && data[i + run] === v && run < 255) run++;
        if (v === 0xed && run >= 2) {
            out.push(0xed, 0xed, run, v);
            i += run;
        } else if (v === 0xed) {
            out.push(v);
            i++;
            if (i < data.length) { out.push(data[i]); i++; } // literal after lone ED
        } else if (run >= 5) {
            out.push(0xed, 0xed, run, v);
            i += run;
        } else {
            for (let k = 0; k < run; k++) out.push(v);
            i += run;
        }
    }
    return Uint8Array.from(out);
}

/** Expand a v1 RAM image or one paged record. The input is bounded to
 * that record, so a short run cannot read into the next page. */
function decompress(buf, out, v1End = false) {
    let i = 0;
    let offset = 0;
    while (i < buf.length && offset < out.length) {
        if (v1End && buf[i] === 0 && buf[i + 1] === 0xed && buf[i + 2] === 0xed && buf[i + 3] === 0) break;
        if (buf[i] === 0xed && buf[i + 1] === 0xed) {
            const count = buf[i + 2];
            if (i + 4 > buf.length || !count || offset + count > out.length) {
                throw new Error('invalid compressed .z80 run');
            }
            out.fill(buf[i + 3], offset, offset + count);
            offset += count;
            i += 4;
        } else {
            out[offset++] = buf[i++];
        }
    }
    if (offset !== out.length) throw new Error('truncated compressed .z80 RAM');
    if (!v1End && i !== buf.length) throw new Error('trailing bytes in a compressed .z80 page');
}

function readPages(buf, start, destination) {
    for (let i = start; i < buf.length;) {
        if (buf.length - i < 3) throw new Error('truncated .z80 page header');
        const length = buf[i] | (buf[i + 1] << 8);
        const page = buf[i + 2];
        i += 3;
        // An optional SLT extension starts after the memory records.
        if (length === 0 && page === 0 && buf[i] === 0x53 && buf[i + 1] === 0x4c && buf[i + 2] === 0x54) break;
        const end = i + (length === 0xffff ? 16384 : length);
        if (end > buf.length) throw new Error('truncated .z80 page');
        const out = destination(page);
        if (out) {
            const data = buf.subarray(i, end);
            if (length === 0xffff) out.set(data);
            else decompress(data, out);
        }
        i = end;
    }
}

const V2_PAGE_AT_48K = { 8: 0x0000, 4: 0x4000, 5: 0x8000 }; // offsets into the 48K block

// 128K hardware modes per .z80 spec
const HW_128K_V2 = new Set([3, 4]);           // v2: mode 3 = 128K, 4 = 128K+IF1
const HW_128K_V3 = new Set([4, 5, 6, 12]);    // v3: mode 4 = 128K, 5 = 128K+IF1, 6 = +3, 12 = +2/+2A

/**
 * Parse a .z80 of any version into either:
 *   48K: { version, regs, border, mem48k, is128: false }
 *   128K: { version, regs, border, banks: Uint8Array[8], port7ffd, ayRegs, is128: true }
 */
export function parseZ80(buf) {
    if (buf.length < 30) throw new Error('not a .z80 file: shorter than the v1 header');
    const r16 = (o) => buf[o] | (buf[o + 1] << 8);
    let flags12 = buf[12];
    if (flags12 === 0xff) flags12 = 1; // spec: 255 means 1 (ancient files)
    const regs = {
        a: buf[0], f: buf[1], bc: r16(2), hl: r16(4), pc: r16(6), sp: r16(8),
        i: buf[10], r: (buf[11] & 0x7f) | ((flags12 & 1) << 7),
        de: r16(13), bc_: r16(15), de_: r16(17), hl_: r16(19),
        af_: (buf[21] << 8) | buf[22],
        iy: r16(23), ix: r16(25),
        iff1: buf[27] ? 1 : 0, iff2: buf[28] ? 1 : 0, im: buf[29] & 0x03,
    };
    const border = (flags12 >> 1) & 0x07;

    if (regs.pc !== 0) {
        // v1: one block, always 48K.
        const mem48k = new Uint8Array(RAM_LEN);
        if (flags12 & 0x20) decompress(buf.subarray(30), mem48k, true);
        else {
            if (buf.length < 30 + RAM_LEN) throw new Error('truncated uncompressed .z80 RAM');
            mem48k.set(buf.subarray(30, 30 + RAM_LEN));
        }
        return { version: 1, regs, border, mem48k, is128: false };
    }

    // v2/v3: extra header, then pages.
    const extra = r16(30);
    if (extra < 23 || 32 + extra > buf.length) throw new Error('invalid .z80 extended snapshot header');
    regs.pc = r16(32);
    const hw = buf[34];
    const version = extra === 23 ? 2 : 3;

    // Determine if 128K
    const is128 = version === 2 ? HW_128K_V2.has(hw) : HW_128K_V3.has(hw);

    if (!is128) {
        // 48K mode
        const ok48 = version === 2 ? [0, 1] : [0, 1, 3];
        if (!ok48.includes(hw)) {
            throw new Error(`.z80 hardware mode ${hw} (version ${version}) is not a recognized 48K or 128K machine`);
        }
        const mem48k = new Uint8Array(RAM_LEN);
        readPages(buf, 32 + extra, page => {
            const at = V2_PAGE_AT_48K[page];
            return at === undefined ? undefined : mem48k.subarray(at, at + 16384);
        });
        return { version, regs, border, mem48k, is128: false };
    }

    // 128K mode
    const port7ffd = buf[35];
    // AY state: byte 38 = last-selected register, bytes 39-54 = R0-R15.
    const aySelected = extra >= 25 ? buf[38] & 0x0f : 0;
    const ayRegs = extra >= 25 ? buf.slice(39, 55) : new Uint8Array(16);
    const banks = Array.from({ length: 8 }, () => new Uint8Array(16384));
    // 128K pages 3-10 map to banks 0-7. Skip ROM pages.
    readPages(buf, 32 + extra, page => banks[page - 3]);
    return { version, regs, border, banks, port7ffd, ayRegs, aySelected, is128: true };
}

/** Restore a .z80 onto a machine (ROM already loaded).
 *  128K snapshots require machine._zx128 = true. */
export function loadZ80(machine, buf) {
    const snap = parseZ80(buf);
    if (snap.is128 && !machine._zx128) {
        throw new Error('128K .z80 snapshot requires a zx128 machine (config.zx128 = true)');
    }
    const cpu = machine.cpu;
    for (const [k, v] of Object.entries(snap.regs)) cpu[k] = v;
    cpu.halted = 0;
    cpu.eiLatch = 0;
    if (machine.ula) machine.ula.border = snap.border;

    if (!snap.is128) {
        // 48K loading (the original path)
        if (machine._zx128) {
            // 48K snapshot on a 128K machine: load into the visible 48K
            machine.mem.set(snap.mem48k, RAM_BASE);
        } else {
            machine.mem.set(snap.mem48k, RAM_BASE);
        }
        return;
    }

    // Load all 8 banks. Pages 5 and 2 are subarrays of machine.mem,
    // so setting them updates the flat memory automatically.
    for (let b = 0; b < 8; b++) {
        machine.pages[b].set(snap.banks[b]);
    }

    // Apply the banking state
    machine._bank.locked = 0; // allow _setBank to apply
    machine._setBank(snap.port7ffd);

    // AY registers
    if (machine.ay && snap.ayRegs) {
        for (let r = 0; r < 16 && r < snap.ayRegs.length; r++) {
            machine.ay.select(r);
            machine.ay.write(snap.ayRegs[r]);
        }
        // Byte 38: the register the last OUT $FFFD selected.
        machine.ay.select(snap.aySelected ?? 0);
    }
}

// A compressed .z80 can have one of the same lengths as a 128K SNA.
// Check for its extended header and banked hardware mode before using size.
function hasBankedZ80Header(bytes) {
    if (bytes[6] || bytes[7]) return false;
    const length = bytes[30] | (bytes[31] << 8);
    if (length === 23) return HW_128K_V2.has(bytes[34]);
    return (length === 54 || length === 55) && HW_128K_V3.has(bytes[34]);
}

/** Restore a Spectrum snapshot after loading its ROM. Prefer the format
 * supplied by a file picker, since SNA and Z80 byte counts can collide. */
export function loadSpectrumSnapshot(machine, bytes, format) {
    if (!machine?.ula) throw new Error('target takes no snapshots');
    if (format === 'z80') {
        loadZ80(machine, bytes);
        return;
    }
    const bankedSnaSize = bytes.length === SNA128_SIZE || bytes.length === SNA128_SIZE + 16384;
    if (format === 'sna') {
        if (bytes.length === SNA_SIZE) loadSNA(machine, bytes);
        else if (bankedSnaSize) loadSNA128(machine, bytes);
        else throw new Error('Unsupported .SNA snapshot size');
        return;
    }
    if (format !== undefined) throw new Error(`Unsupported Spectrum snapshot format: ${format}`);
    if (bytes.length === SNA_SIZE) loadSNA(machine, bytes);
    else if (bankedSnaSize && !hasBankedZ80Header(bytes)) loadSNA128(machine, bytes);
    else loadZ80(machine, bytes);
}

/** Serialize a machine: 48K → v1 compressed; zx128 → v3 with banks. */
export function saveZ80(machine) {
    if (machine._zx128) return saveZ80v3(machine);
    const cpu = machine.cpu;
    const h = new Uint8Array(30);
    const w16 = (o, v) => { h[o] = v & 0xff; h[o + 1] = (v >> 8) & 0xff; };
    h[0] = cpu.a; h[1] = cpu.f;
    w16(2, cpu.bc); w16(4, cpu.hl); w16(6, cpu.pc); w16(8, cpu.sp);
    h[10] = cpu.i; h[11] = cpu.r & 0x7f;
    h[12] = ((cpu.r >> 7) & 1) | (((machine.ula ? machine.ula.border : 0) & 7) << 1) | 0x20;
    w16(13, cpu.de); w16(15, cpu.bc_); w16(17, cpu.de_); w16(19, cpu.hl_);
    h[21] = (cpu.af_ >> 8) & 0xff; h[22] = cpu.af_ & 0xff;
    w16(23, cpu.iy); w16(25, cpu.ix);
    h[27] = cpu.iff1 ? 1 : 0; h[28] = cpu.iff2 ? 1 : 0; h[29] = cpu.im & 0x03;
    const body = compressZ80(machine.mem.subarray(RAM_BASE, RAM_BASE + RAM_LEN));
    const out = new Uint8Array(30 + body.length + 4);
    out.set(h, 0);
    out.set(body, 30);
    out.set([0x00, 0xed, 0xed, 0x00], 30 + body.length);
    return out;
}

export default { parseZ80, loadZ80, saveZ80, compressZ80 };

/** v3 128K writer: 30-byte base (PC = 0 sentinel), 55-byte extra
 *  header (hw mode 4, port $7FFD, AY state), banks 0-7 as pages 3-10,
 *  each ED-ED compressed. Readable by every v3-aware emulator. */
function saveZ80v3(machine) {
    const cpu = machine.cpu;
    const h = new Uint8Array(30 + 2 + 55);
    const w16 = (o, v) => { h[o] = v & 0xff; h[o + 1] = (v >> 8) & 0xff; };
    h[0] = cpu.a; h[1] = cpu.f;
    w16(2, cpu.bc); w16(4, cpu.hl);
    w16(6, 0);                       // PC = 0: the v2/v3 sentinel
    w16(8, cpu.sp);
    h[10] = cpu.i; h[11] = cpu.r & 0x7f;
    h[12] = ((cpu.r >> 7) & 1) | (((machine.ula ? machine.ula.border : 0) & 7) << 1);
    w16(13, cpu.de); w16(15, cpu.bc_); w16(17, cpu.de_); w16(19, cpu.hl_);
    h[21] = (cpu.af_ >> 8) & 0xff; h[22] = cpu.af_ & 0xff;
    w16(23, cpu.iy); w16(25, cpu.ix);
    h[27] = cpu.iff1 ? 1 : 0; h[28] = cpu.iff2 ? 1 : 0; h[29] = cpu.im & 0x03;
    w16(30, 55);                     // v3 extra header length
    w16(32, cpu.pc);                 // the real PC
    h[34] = 4;                       // hardware: 128K
    h[35] = machine._bank.page
        | (machine._bank.shadow << 3)
        | (machine._bank.rom << 4)
        | (machine._bank.locked << 5);
    if (machine.ay) {
        h[37] = 0x04;                // flags: AY in use
        h[38] = machine.ay._selected & 0x0f;
        h.set(machine.ay.regs.subarray(0, 16), 39);
    }
    const parts = [h];
    for (let bank = 0; bank < 8; bank++) {
        const body = compressZ80(machine.pages[bank]);
        const blk = new Uint8Array(3 + body.length);
        blk[0] = body.length & 0xff; blk[1] = (body.length >> 8) & 0xff;
        blk[2] = bank + 3;           // page number
        blk.set(body, 3);
        parts.push(blk);
    }
    const total = parts.reduce((n, p2) => n + p2.length, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const p2 of parts) { out.set(p2, off); off += p2.length; }
    return out;
}
