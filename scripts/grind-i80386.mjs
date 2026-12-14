#!/usr/bin/env node
// Grind src/experimental/i80386.js against the FULL SingleStepTests/80386
// real-mode suite (v1_ex_real_mode, 386EX captures). Diagnostic: every
// non-pass is counted out loud; no cycle, bus-order or protected-mode claim.
//
//   SST386_ROOT=/path/to/80386-checkout node scripts/grind-i80386.mjs [--limit N] [--report out.json] [OPCODE ...]
//
// SST386_ROOT must be a clean git checkout of SingleStepTests/80386 at PIN with
// v1_ex_real_mode/, revocation_list.txt and 80386.csv (a sparse, blob-less
// clone is enough). verify-i80386-moo-sample.mjs stays the small CI sample;
// this runs every published vector.
//
// Grading follows the suite README:
//  * registers (cr0, GPRs, segment selectors, eip, eflags, dr6, dr7) and every
//    final RAM byte, plus any byte the core wrote that the suite did not list;
//  * undefined flags are masked with the file's RM32 mask, the test's RM32 mask
//    and the 80386.csv `f_umask` column ("provides 16-bit mask values for flag
//    values left undefined by certain instructions"); the same mask is applied
//    to the FLAGS word an exception pushes (EXCP flag_address), as the README's
//    FAQ describes; for C0/C1/D2/D3 OF is also masked when the (5-bit) count
//    exceeds 1 (README "Specific Opcode Notes": "The O flag is undefined for
//    shifts greater than 1");
//  * the delivered exception vector must equal the published EXCP number;
//  * the terminating HLT is the byte in RAM for sequential completion and is
//    injected at the first code fetch after a jump or exception (README
//    "Test Methodology"); the injected byte never changes the compared RAM.
//    A jump back into the instruction's own bytes is not intercepted: the
//    published vectors (C2 #1489, 660F8x rel32 -6) show the CPU executing the
//    program bytes there and the HLT arriving after the following jump;
//  * tests whose hash is in revocation_list.txt are skipped and counted;
//  * a test whose only difference is in the reserved EFLAGS bits 18-31 is
//    counted as `reserved`, not as a pass: the 386EX SMM dump reports those
//    bits as 1 even after IRET/IRETD loaded zeros, while the core keeps them
//    architecturally clear on IRET.
// Exit status 0 only when every executed vector passes.
import {execFileSync} from 'node:child_process';
import {readFileSync, writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import I80386, {UnsupportedI80386, SEG_ES, SEG_CS, SEG_SS, SEG_DS, SEG_FS, SEG_GS} from '../src/experimental/i80386.js';
import {readMoo386} from './lib/moo386-v1.mjs';

const PIN = '459d49fbe6280e9ed46fee887b58dacd9cb880ab';
const SEGMENTS = [[SEG_CS, 'cs'], [SEG_DS, 'ds'], [SEG_ES, 'es'], [SEG_FS, 'fs'], [SEG_GS, 'gs'], [SEG_SS, 'ss']];
const GRADED = ['cr0', 'eax', 'ebx', 'ecx', 'edx', 'esi', 'edi', 'ebp', 'esp',
    'cs', 'ds', 'es', 'fs', 'gs', 'ss', 'eip', 'eflags', 'dr6', 'dr7'];
const PREFIXES = new Set([0x26, 0x2e, 0x36, 0x3e, 0x64, 0x65, 0x66, 0x67, 0xf0, 0xf2, 0xf3]);
const STRING_OPS = new Set([0x6c, 0x6d, 0x6e, 0x6f, 0xa4, 0xa5, 0xa6, 0xa7, 0xaa, 0xab, 0xac, 0xad, 0xae, 0xaf]);

/** 80386.csv `f_umask`, keyed "OP" or "OP.ex" (OP without 66/67 prefixes). */
export function readUndefinedFlagMasks(csv) {
    const [header, ...rows] = csv.trim().split(/\r?\n/).map(line => line.split(','));
    const col = name => { const i = header.indexOf(name); if (i < 0) throw new Error(`80386.csv lacks ${name}`); return i; };
    const op = col('op'), ex = col('ex'), umask = col('f_umask'), masks = new Map();
    for (const row of rows) if (row[umask]) masks.set(row[ex] ? `${row[op]}.${row[ex]}` : row[op], parseInt(row[umask], 16) & 0xffff);
    return masks;
}
/** File name "6766F7.6" -> csv key "F7.6". */
export const csvKey = name => name.replace(/^67/, '').replace(/^66/, '');

function isRepeatedString(bytes) {
    let i = 0, rep = false;
    while (i < bytes.length && PREFIXES.has(bytes[i])) { if (bytes[i] === 0xf2 || bytes[i] === 0xf3) rep = true; i++; }
    return rep && STRING_OPS.has(bytes[i]);
}

const MULTI_BIT_SHIFT = /^(C0|C1|D2|D3)\./;
/** True when OF is undefined: a group-2 shift/rotate by more than one bit. */
export function multiBitShift(key, test) {
    if (!MULTI_BIT_SHIFT.test(key)) return false;
    const count = key.startsWith('C') ? test.bytes.at(-2) : test.initial.regs.ecx;
    return (count & 31) > 1;
}

/** Run one vector; `key` is the 80386.csv key ("D3.4") of its file. */
export function execute386(test, fileMasks, undefinedFlags, {maxSteps = 1 << 18, key = ''} = {}) {
    const memory = new Map(test.initial.ram), written = new Set();
    const cpu = new I80386({
        read: a => memory.get(a >>> 0) ?? 0,
        fetch: a => memory.get(a >>> 0) ?? 0,
        write: (a, v) => { a >>>= 0; memory.set(a, v & 255); written.add(a); },
        inPort: (port, width) => width === 8 ? 0xff : width === 16 ? 0xffff : 0xffffffff,
        outPort: () => {},
    }, {deliverFaults: true});
    const initial = test.initial.regs;
    if (initial.cr0 & 0x80000001) return {status: 'unsupported', reason: 'not-real-mode'};
    for (const name of ['eax', 'ebx', 'ecx', 'edx', 'esi', 'edi', 'ebp', 'esp']) cpu[name] = initial[name] >>> 0;
    cpu.eip = initial.eip >>> 0; cpu.eflags = initial.eflags >>> 0; cpu.cr0 = initial.cr0 >>> 0; cpu.cr3 = initial.cr3 >>> 0;
    cpu._debugRegisters[6] = initial.dr6 >>> 0; cpu._debugRegisters[7] = initial.dr7 >>> 0;
    for (const [id, name] of SEGMENTS) {
        cpu[name] = initial[name] & 0xffff;
        cpu.segmentCaches[id] = {base: (cpu[name] << 4) >>> 0, limit: 0xffff, default32: false, present: true,
            code: id === SEG_CS, writable: id !== SEG_CS};
    }
    // First delivered vector (fault or software interrupt), graded against EXCP.
    let delivered = null;
    const deliver = cpu._deliver;
    cpu._deliver = function (vector, ...rest) { if (delivered === null) delivered = {vector, software: !!rest[2]?.software}; return deliver.call(this, vector, ...rest); };
    const repeated = isRepeatedString(test.bytes);
    const codeStart = (((initial.cs & 0xffff) << 4) + (initial.eip >>> 0)) >>> 0;
    let terminators = 0;
    try {
        cpu.step();
        for (let steps = 0; !cpu.halted && !cpu.shutdown; steps++) {
            if (steps > maxSteps) return {status: 'budget', reason: 'step-budget'};
            if (repeated && delivered === null && cpu.cs === (initial.cs & 0xffff) && cpu.eip === (initial.eip >>> 0)) { cpu.step(); continue; }
            // Terminator: the HLT the hardware fetches next (from RAM when the
            // instruction fell through, injected after a jump or exception).
            const at = (cpu.segmentCaches[SEG_CS].base + cpu.eip) >>> 0, saved = memory.get(at);
            // A jump back into the instruction's own encoding: the generator
            // serves the program bytes there, not the injected HLT, so the
            // CPU executes them and the HLT lands after the next jump
            // (C2 #1489 returns to itself; 660F8x rel32 -6 jumps to EIP+1).
            if (delivered === null && at >= codeStart && at < codeStart + test.bytes.length - 1) { cpu.step(); continue; }
            memory.set(at, 0xf4);
            try { cpu.step(); } finally { if (saved === undefined) memory.delete(at); else memory.set(at, saved); }
            // Not halted: fetching the terminator itself faulted (e.g. EIP ran
            // past the CS limit); the next pass injects HLT at that handler.
            if (!cpu.halted && ++terminators > 4) return {status: 'fail', diffs: [{field: 'terminator', actual: 'HLT not reached'}]};
        }
    } catch (error) {
        if (error instanceof UnsupportedI80386) return {status: 'unsupported', reason: error.message.split(/[:(]/)[0].trim().slice(0, 60)};
        throw error;
    }
    if (cpu.shutdown) return {status: 'fail', diffs: [{field: 'shutdown'}]};
    const actual = {cr0: cpu.cr0, cs: cpu.cs, ds: cpu.ds, es: cpu.es, fs: cpu.fs, gs: cpu.gs, ss: cpu.ss,
        eip: cpu.eip, eflags: cpu.eflags, dr6: cpu._debugRegisters[6], dr7: cpu._debugRegisters[7]};
    for (const name of ['eax', 'ebx', 'ecx', 'edx', 'esi', 'edi', 'ebp', 'esp']) actual[name] = cpu[name];
    const masks = {...fileMasks, ...test.final.masks};
    const flagMask = ((masks.eflags ?? 0xffffffff) & (undefinedFlags === undefined ? 0xffffffff : (0xffff0000 | undefinedFlags))
        & (multiBitShift(key, test) ? ~0x800 : 0xffffffff)) >>> 0;
    const want = {...initial, ...test.final.regs}, diffs = [];
    const expectedVector = test.exception?.number ?? null;
    const observedVector = delivered && (!delivered.software || expectedVector !== null) ? delivered.vector : null;
    if (observedVector !== expectedVector) diffs.push({field: 'exception', actual: observedVector, expected: expectedVector});
    for (const name of GRADED) {
        let mask = name === 'eflags' ? flagMask : (masks[name] ?? 0xffffffff) >>> 0;
        if (['cs', 'ds', 'es', 'fs', 'gs', 'ss'].includes(name)) mask &= 0xffff;
        if (((actual[name] & mask) >>> 0) !== ((want[name] & mask) >>> 0))
            diffs.push({field: name, actual: actual[name] >>> 0, expected: want[name] >>> 0, mask: mask >>> 0});
    }
    const initialRam = new Map(test.initial.ram), finalRam = new Map(test.final.ram);
    for (const address of new Set([...finalRam.keys(), ...written])) {
        const expected = finalRam.get(address) ?? initialRam.get(address) ?? 0, got = memory.get(address) ?? 0;
        const shift = test.exception ? address - test.exception.flagAddress : -1;
        const mask = shift === 0 || shift === 1 ? (flagMask >>> (shift * 8)) & 255 : 255;
        if ((got & mask) !== (expected & mask))
            diffs.push({field: `ram:${address.toString(16)}`, actual: got, expected, mask});
    }
    // EFLAGS bits 18-31 are reserved on the 386. The 386EX SMM dump reports
    // them as 1 even after IRETD popped zeros there, so a difference confined
    // to them is counted on its own (never as a pass).
    if (diffs.length === 1 && diffs[0].field === 'eflags' && !((diffs[0].actual ^ diffs[0].expected) & 0x3ffff))
        return {status: 'reserved', diffs};
    return {status: diffs.length ? 'fail' : 'pass', diffs: diffs.slice(0, 12)};
}

const invokedAsCLI = process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop());
if (invokedAsCLI) try {
    const root = process.env.SST386_ROOT;
    if (!root) throw new Error('Set SST386_ROOT to a clean SingleStepTests/80386 checkout at ' + PIN);
    const git = (...args) => execFileSync('git', args, {cwd: root, encoding: 'utf8'}).trim();
    if (git('rev-parse', 'HEAD') !== PIN || git('status', '--porcelain')) throw new Error('SST386_ROOT must match the exact clean pin');
    let limit = Infinity, reportPath;
    const selected = [], args = process.argv.slice(2);
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--limit') limit = Number(args[++i]);
        else if (args[i] === '--report') reportPath = args[++i];
        else selected.push(args[i].toUpperCase());
    }
    const revoked = new Set(readFileSync(resolve(root, 'revocation_list.txt'), 'utf8').split(/\r?\n/).map(s => s.trim()).filter(s => /^[0-9a-f]{40}$/.test(s)));
    const undefinedFlags = readUndefinedFlagMasks(readFileSync(resolve(root, '80386.csv'), 'utf8'));
    const inventory = git('ls-tree', '--name-only', PIN, 'v1_ex_real_mode/').split('\n')
        .filter(p => p.endsWith('.MOO.gz')).map(p => p.split('/')[1].replace('.MOO.gz', '')).sort();
    const files = selected.length ? inventory.filter(name => selected.includes(name)) : inventory;
    if (!files.length || files.length !== (selected.length || inventory.length)) throw new Error('unmatched opcode selection');
    const summary = {suite: 'SingleStepTests/80386 v1_ex_real_mode', revision: PIN, core: 'src/experimental/i80386.js',
        fullSuite: !selected.length && limit === Infinity, files: files.length, filesPassing: 0,
        tests: 0, pass: 0, fail: 0, reserved: 0, unsupported: 0, budget: 0, revoked: 0, unparsable: 0, reasons: {}};
    const fileReports = [];
    for (const name of files) {
        let moo;
        try { moo = readMoo386(resolve(root, `v1_ex_real_mode/${name}.MOO.gz`)); }
        catch (error) { summary.unparsable++; const r = {file: name, error: error.message}; fileReports.push(r); console.log(JSON.stringify(r)); continue; }
        const counts = {pass: 0, fail: 0, reserved: 0, unsupported: 0, budget: 0, revoked: 0}, failedFields = {};
        let firstFailure;
        for (const test of moo.tests.slice(0, limit)) {
            if (revoked.has(test.hash)) { counts.revoked++; continue; }
            const result = execute386(test, moo.masks, undefinedFlags.get(csvKey(name)), {key: csvKey(name)});
            counts[result.status]++;
            if (result.reason) summary.reasons[result.reason] = (summary.reasons[result.reason] ?? 0) + 1;
            if (result.status === 'fail') {
                for (const d of result.diffs) { const k = d.field.startsWith('ram:') ? 'ram' : d.field; failedFields[k] = (failedFields[k] ?? 0) + 1; }
                firstFailure ??= {index: test.index, hash: test.hash, bytes: test.bytes.map(b => b.toString(16).padStart(2, '0')).join(' '),
                    exception: test.exception, diffs: result.diffs};
            }
        }
        for (const k of Object.keys(counts)) summary[k] += counts[k];
        const executed = counts.pass + counts.fail + counts.reserved + counts.unsupported + counts.budget;
        summary.tests += executed;
        if (executed && executed === counts.pass) summary.filesPassing++;
        const r = {file: name, ...counts, ...(firstFailure ? {failedFields, firstFailure} : {})};
        fileReports.push(r); console.log(JSON.stringify(r));
    }
    if (git('rev-parse', 'HEAD') !== PIN || git('status', '--porcelain')) throw new Error('SST386_ROOT changed during the run');
    if (reportPath) writeFileSync(reportPath, JSON.stringify({summary, files: fileReports}, null, 2) + '\n', {flag: 'wx'});
    console.log(JSON.stringify({summary}));
    process.exitCode = summary.tests && summary.pass === summary.tests && !summary.unparsable ? 0 : 1;
} catch (error) { console.error(error.message); process.exitCode = 2; }
