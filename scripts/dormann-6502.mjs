#!/usr/bin/env node
/**
 * Run Klaus Dormann's 6502/65C02 test programs against our 6502 cores --
 * the program-shaped complement to the per-opcode vector grinds: tens of
 * millions of REAL instructions (loops, deep stacks, decimal chains),
 * self-verifying by design. The suite traps (JMP *) at the first failure;
 * reaching the documented success trap means everything passed.
 *
 *   core          program                                    expectation
 *   w65c02.js     6502_functional_test.bin                   success trap
 *   w65c02.js     65C02_extended_opcodes_test.bin            success trap
 *   w65c02.js     6502_decimal_test (cmos build)             ERROR byte 0
 *   nmos6502.js   6502_functional_test.bin                   success trap
 *   nmos6502.js   6502_decimal_test (nmos build)             ERROR byte 0
 *
 * The prebuilt 65C02 binary at the pinned upstream commit is assembled with
 * wdc_op = 1 and rkwl_wdc_op = 1 (its .lst says so): WAI/STP are not executed
 * and BBR/BBS/RMB/SMB are fully tested -- the right configuration for a WDC
 * core. (This script used to assume wdc_op = 0 and skip it.)
 *
 * The suite is GPL-3 and therefore lives OUTSIDE the repo, in the private
 * CrispStrobe/cpu-test-corpus (programs/dormann = upstream files,
 * programs/dormann-built = the decimal test assembled by
 * tools/build_dormann_decimal.py):
 *   CPU_TEST_CORPUS=/path/to/cpu-test-corpus node scripts/dormann-6502.mjs [--json]
 * DORMANN_DIR still points at a plain upstream bin_files/ directory (the
 * decimal test is then skipped). Exit 2 when nothing is found.
 */
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { W65C02 } from '../src/w65c02.js';
import { NMOS6502 } from '../src/nmos6502.js';
import { corpusProgram } from './lib/cpu-test-corpus.mjs';

const dir = process.env.DORMANN_DIR || corpusProgram('dormann/bin_files')
    || join(homedir(), 'code', '6502-functional-tests', 'bin_files');
const builtDir = corpusProgram('dormann-built');
if (!existsSync(dir)) {
    console.error(`suite not found at ${dir} -- set CPU_TEST_CORPUS (skipped)`);
    process.exit(2);
}
const json = process.argv.includes('--json');
const CORES = { 'w65c02.js': W65C02, 'nmos6502.js': NMOS6502 };

function run(Core, image, loadAt, start, { cap = 400_000_000 } = {}) {
    const mem = new Uint8Array(65536);
    mem.set(image.subarray(0, 65536 - loadAt), loadAt);
    const cpu = new Core({ read: (a) => mem[a & 0xffff], write: (a, v) => { mem[a & 0xffff] = v & 0xff; } });
    cpu.pc = start;
    let prev = -1, steps = 0;
    const t0 = Date.now();
    while (steps < cap) {
        cpu.step();
        steps++;
        if (cpu.pc === prev) break;               // trap: JMP * (success or failure)
        if (cpu.stopped || cpu.waiting) break;    // WDC op reached (configuration mismatch)
        prev = cpu.pc;
    }
    return { pc: cpu.pc, steps, mem, seconds: (Date.now() - t0) / 1000, stopped: !!cpu.stopped, waiting: !!cpu.waiting };
}

// Each listing's `success` label is the self-jump the run must end on:
// the line after the label reads `24f1 : 4cf124 > jmp *`. Read it out of
// the .lst so a rebuilt binary keeps working.
function successFrom(lstName) {
    const lst = readFileSync(join(dir, lstName), 'utf8');
    const m = lst.match(/\bsuccess\b[^\n]*\n([0-9a-f]{4}) : 4c[0-9a-f ]+>\s+jmp \*/i);
    return m ? parseInt(m[1], 16) : null;
}

const plan = [
    ['w65c02.js', '6502_functional_test'],
    ['w65c02.js', '65C02_extended_opcodes_test'],
    ['w65c02.js', 'decimal-cmos'],
    ['nmos6502.js', '6502_functional_test'],
    ['nmos6502.js', 'decimal-nmos'],
];
let bad = 0;
for (const [coreName, prog] of plan) {
    const Core = CORES[coreName];
    let r, ok, detail;
    if (prog.startsWith('decimal-')) {
        if (!builtDir) { console.log(`${coreName} ${prog}: SKIP (no dormann-built in the corpus)`); continue; }
        const meta = JSON.parse(readFileSync(join(builtDir, 'decimal.json'), 'utf8'));
        const v = meta.variants[prog.slice(8)];
        r = run(Core, readFileSync(join(builtDir, v.file)), meta.load, meta.entry);
        ok = r.mem[meta.error_addr] === 0;
        detail = `ERROR=$${r.mem[meta.error_addr].toString(16)}`
            + (ok ? '' : ` N1=$${r.mem[0].toString(16)} N2=$${r.mem[1].toString(16)} carry-loop Y`);
    } else {
        const successPc = successFrom(`${prog}.lst`);
        r = run(Core, readFileSync(join(dir, `${prog}.bin`)), 0, 0x0400);
        ok = r.pc === successPc;
        detail = `trapped at $${r.pc.toString(16).padStart(4, '0')} (success $${successPc.toString(16)}), test byte $0200=${r.mem[0x200]}`
            + (r.stopped ? ' [STP]' : r.waiting ? ' [WAI]' : '');
    }
    if (!ok) bad++;
    const res = { core: coreName, program: prog, ok, steps: r.steps, seconds: r.seconds, detail };
    console.log(json ? JSON.stringify(res) : `${coreName.padEnd(12)} ${prog.padEnd(30)} ${ok ? 'PASS' : 'FAIL'}  ${r.steps.toLocaleString()} steps, ${r.seconds}s, ${detail}`);
}
process.exit(bad ? 1 : 0);
