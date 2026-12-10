#!/usr/bin/env node
// SPDX-License-Identifier: MIT
/**
 * Program-shaped Z80 conformance for src/z80.js: ZEXDOC / ZEXALL (Frank
 * Cringle's instruction exerciser, CP/M .COM) and Patrik Rak's z80test
 * (ZX Spectrum .tap: z80full, z80doc, z80flags, z80docflags, z80ccf,
 * z80memptr). The per-opcode SingleStepTests grind (grind-z80.mjs) checks one
 * instruction from random state; these run long CRC-checked loops over
 * whole instruction groups and catch interactions the vectors cannot.
 *
 * The programs are GPL / MIT third-party binaries and live in the private
 * CrispStrobe/cpu-test-corpus (programs/zexall, programs/z80test). Without
 * CPU_TEST_CORPUS this exits 2 ("skipped").
 *
 * Shims, both the classic emulator-test tricks:
 *   CP/M:     0x0000 HALT (warm boot = done), 0x0005 JP 0xFE00, trap PC 0xFE00:
 *             BDOS 2 (char in E) and 9 ($-string at DE), then emulate RET.
 *   Spectrum: trap PC 0x0010 (RST 10h: print A) and 0x1601 (CHAN-OPEN), RET;
 *             IN (0xFE) answers 0xBF (what z80test's IN check expects).
 *
 *   node scripts/z80-programs.mjs                 # all
 *   node scripts/z80-programs.mjs zexdoc z80full  # just these
 *   --json                                        # one JSON line per program
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Z80 } from '../src/z80.js';
import { corpusProgram } from './lib/cpu-test-corpus.mjs';

/** A CPU factory, so a second core can reuse this file through runZex/runZ80Test. */
export function bwZ80(mem, io) {
    const cpu = new Z80({ read: (a) => mem[a], write: (a, v) => { mem[a] = v; }, in: io.in, out: io.out });
    return {
        get pc() { return cpu.pc; }, set pc(v) { cpu.pc = v; },
        get sp() { return cpu.sp; }, set sp(v) { cpu.sp = v; },
        get a() { return cpu.a; },
        get c() { return cpu.c; }, get e() { return cpu.e; }, get de() { return cpu.de; },
        get halted() { return !!cpu.halted; },
        step: () => cpu.step(),
    };
}

const ret = (cpu, mem) => { cpu.pc = mem[cpu.sp] | (mem[(cpu.sp + 1) & 0xffff] << 8); cpu.sp = (cpu.sp + 2) & 0xffff; };

export function runZex(image, makeCpu = bwZ80, { maxInstructions = 2e11, onText } = {}) {
    const mem = new Uint8Array(65536);
    mem.set(image, 0x100);
    mem[0x0000] = 0x76;                       // warm boot -> HALT
    mem[0x0005] = 0xc3; mem[0x0006] = 0x00; mem[0x0007] = 0xfe;
    mem[0xfe00] = 0xc9;
    const cpu = makeCpu(mem, { in: () => 0xff, out: () => {} });
    cpu.pc = 0x100; cpu.sp = 0xfdfe;
    mem[0xfdfe] = 0x00; mem[0xfdff] = 0x00;    // RET from the program -> 0 -> HALT
    let text = '', n = 0, cycles = 0;
    const put = (s) => { text += s; onText?.(s); };
    while (n < maxInstructions) {
        if (cpu.pc === 0xfe00) {
            if (cpu.c === 2) put(String.fromCharCode(cpu.e));
            else if (cpu.c === 9) { for (let a = cpu.de; mem[a] !== 0x24; a = (a + 1) & 0xffff) put(String.fromCharCode(mem[a])); }
            ret(cpu, mem);
            continue;
        }
        if (cpu.pc === 0x0000 || cpu.halted) break;
        cycles += cpu.step(); n++;
    }
    const errors = (text.match(/ERROR/g) || []).length;
    const oks = (text.match(/OK/g) || []).length;
    return { text, instructions: n, cycles, errors, oks, completed: /Tests complete/.test(text) };
}

/** Parse a Spectrum .tap; return the CODE blocks {start, data}. */
export function tapCode(tap) {
    const out = []; let header = null;
    for (let i = 0; i + 2 <= tap.length;) {
        const len = tap[i] | (tap[i + 1] << 8); const blk = tap.subarray(i + 2, i + 2 + len); i += 2 + len;
        if (blk[0] === 0x00 && blk[1] === 3) header = { start: blk[14] | (blk[15] << 8), len: blk[12] | (blk[13] << 8) };
        else if (blk[0] === 0xff && header) { out.push({ start: header.start, data: blk.subarray(1, 1 + header.len) }); header = null; }
        else header = null;
    }
    return out;
}

export function runZ80Test(tap, makeCpu = bwZ80, { maxInstructions = 2e11, onText } = {}) {
    const mem = new Uint8Array(65536);
    const code = tapCode(tap);
    if (!code.length) throw new Error('no CODE block in tap');
    for (const b of code) mem.set(b.data, b.start);
    mem[0x0010] = 0xc9; mem[0x1601] = 0xc9;
    const DONE = 0x5b00;                      // printer buffer: unused by the test
    mem[DONE] = 0x76;
    const cpu = makeCpu(mem, { in: (port) => ((port & 0xff) === 0xfe ? 0xbf : 0xff), out: () => {} });
    cpu.sp = 0x7ff0; mem[0x7ff0] = DONE & 0xff; mem[0x7ff1] = DONE >> 8;
    cpu.pc = code[0].start;
    let text = '', n = 0, skip = 0, cycles = 0;
    const put = (ch) => {
        if (skip) { skip--; return; }
        if (ch === 23) { skip = 2; text += ' '; onText?.(' '); return; }   // TAB col: 2 arg bytes
        if (ch === 127) { text += '(C)'; return; }
        const s = ch === 13 ? '\n' : String.fromCharCode(ch);
        text += s; onText?.(s);
    };
    while (n < maxInstructions) {
        if (cpu.pc === 0x0010) { put(cpu.a); ret(cpu, mem); continue; }
        if (cpu.pc === 0x1601) { ret(cpu, mem); continue; }
        if (cpu.pc === DONE || cpu.halted) break;
        cycles += cpu.step(); n++;
    }
    const m = /Result: (all tests passed|(\d+) of (\d+) tests failed)/.exec(text);
    const total = (text.match(/^\s*\d+ /gm) || []).length;
    const failed = m ? (m[2] ? Number(m[2]) : 0) : null;
    return { text, instructions: n, cycles, total, failed, completed: !!m,
        failures: text.split('\n').filter((l) => /FAILED/.test(l)) };
}

export const ZEX = ['zexdoc', 'zexall'];
export const Z80TEST = ['z80full', 'z80doc', 'z80flags', 'z80docflags', 'z80ccf', 'z80memptr'];

if (import.meta.url === `file://${process.argv[1]}`) {
    const args = process.argv.slice(2);
    const json = args.includes('--json');
    const picked = args.filter((a) => !a.startsWith('--'));
    const want = (n) => !picked.length || picked.includes(n);
    if (!corpusProgram('zexall/zexdoc.com')) {
        console.error('cpu-test-corpus not found: set CPU_TEST_CORPUS (private CrispStrobe/cpu-test-corpus) -- skipped');
        process.exit(2);
    }
    let bad = 0;
    for (const name of ZEX.filter(want)) {
        const t0 = Date.now();
        const r = runZex(readFileSync(corpusProgram(`zexall/${name}.com`)), bwZ80, { onText: json ? undefined : (s) => process.stdout.write(s) });
        const ok = r.completed && r.errors === 0;
        if (!ok) bad++;
        const summary = { program: name, core: 'bw-board src/z80.js', ok, groups: r.oks + r.errors, errors: r.errors, instructions: r.instructions, seconds: (Date.now() - t0) / 1000 };
        console.log(json ? JSON.stringify(summary) : `\n${name}: ${ok ? 'PASS' : 'FAIL'} ${r.oks}/${r.oks + r.errors} groups, ${r.instructions.toLocaleString()} instructions, ${summary.seconds}s`);
    }
    for (const name of Z80TEST.filter(want)) {
        const t0 = Date.now();
        const r = runZ80Test(readFileSync(corpusProgram(`z80test/${name}.tap`)), bwZ80, { onText: json ? undefined : (s) => process.stdout.write(s) });
        const ok = r.completed && r.failed === 0;
        if (!ok) bad++;
        const summary = { program: name, core: 'bw-board src/z80.js', ok, tests: r.total, failed: r.failed, failures: r.failures, instructions: r.instructions, seconds: (Date.now() - t0) / 1000 };
        console.log(json ? JSON.stringify(summary) : `\n${name}: ${ok ? 'PASS' : 'FAIL'} ${r.total - (r.failed ?? r.total)}/${r.total}, ${summary.seconds}s`);
    }
    process.exit(bad ? 1 : 0);
}
