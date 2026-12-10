// Sampled conformance checks against the private CrispStrobe/cpu-test-corpus
// (third-party test programs + pinned SingleStepTests fetches). Every test
// SKIPS when CPU_TEST_CORPUS is unset or the part it needs was not fetched;
// the full runs are the scripts (grind-*.mjs, dormann-6502.mjs,
// z80-programs.mjs), which take minutes to hours.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Z80 } from '../src/z80.js';
import { W65C02 } from '../src/w65c02.js';
import { NMOS6502 } from '../src/nmos6502.js';
import { corpusProgram, vectorDir, readJsonVectors } from '../scripts/lib/cpu-test-corpus.mjs';
import { tapCode, runZex, bwZ80 } from '../scripts/z80-programs.mjs';

test('z80test .tap images parse to their code block at 0x8000', (t) => {
    const tap = corpusProgram('z80test/z80doc.tap');
    if (!tap) { t.skip('CPU_TEST_CORPUS not set'); return; }
    const code = tapCode(readFileSync(tap));
    assert.equal(code.length, 1);
    assert.equal(code[0].start, 0x8000);
    assert.ok(code[0].data.length > 10000);
});

// The first ZEXDOC group alone is ~10^8 instructions: the full run is
// scripts/z80-programs.mjs. Here only the CP/M shim is exercised.
test('ZEXDOC boots through the CP/M shim on z80.js (bounded run)', (t) => {
    const com = corpusProgram('zexall/zexdoc.com');
    if (!com) { t.skip('CPU_TEST_CORPUS not set'); return; }
    const r = runZex(readFileSync(com), bwZ80, { maxInstructions: 300_000 });
    assert.match(r.text, /Z80 instruction exerciser/);
    assert.match(r.text, /<adc,sbc> hl,<bc,de,hl,sp>\.+/);
    assert.equal(r.errors, 0);
});

const grindSample = (name, dirParts, files, makeCpu, compare) => test(`${name}: sampled SingleStepTests files`, (t) => {
    const dir = vectorDir(...dirParts);
    if (!dir) { t.skip('vectors not fetched (cpu-test-corpus tools/fetch_vectors.py)'); return; }
    for (const f of files) {
        const tests = readJsonVectors(join(dir, f)).slice(0, 300);
        for (const v of tests) assert.deepEqual(compare(makeCpu, v), [], `${f} ${v.name}`);
    }
});

grindSample('z80.js', ['z80', 'v1'], ['00.json.gz', 'ed b0.json.gz', 'dd cb __ 06.json.gz', '37.json.gz'], () => null, (_, v) => {
    const mem = new Uint8Array(65536);
    for (const [a, x] of v.initial.ram) mem[a] = x;
    const cpu = new Z80({ read: (a) => mem[a], write: (a, x) => { mem[a] = x; },
        in: (p) => (v.ports || []).find((q) => q[0] === p && q[2] === 'r')?.[1] ?? 0xff });
    for (const k of ['pc', 'sp', 'a', 'f', 'b', 'c', 'd', 'e', 'h', 'l', 'i', 'r', 'wz', 'ix', 'iy',
        'af_', 'bc_', 'de_', 'hl_', 'im', 'iff1', 'iff2', 'q']) cpu[k] = v.initial[k];
    cpu.eiLatch = v.initial.ei;
    const n = cpu.step();
    const d = [];
    for (const k of ['pc', 'sp', 'a', 'f', 'b', 'c', 'd', 'e', 'h', 'l', 'r', 'wz', 'ix', 'iy', 'q']) if (cpu[k] !== v.final[k]) d.push(k);
    for (const [a, x] of v.final.ram) if (mem[a] !== x) d.push(`ram ${a}`);
    if (n !== v.cycles.length) d.push('cycles');
    return d;
});

const m6502 = (Core) => (_, v) => {
    const mem = new Uint8Array(65536);
    for (const [a, x] of v.initial.ram) mem[a] = x;
    const cpu = new Core({ read: (a) => mem[a], write: (a, x) => { mem[a] = x; } });
    for (const k of ['pc', 's', 'a', 'x', 'y', 'p']) cpu[k] = v.initial[k];
    const n = cpu.step();
    const d = [];
    for (const k of ['pc', 's', 'a', 'x', 'y', 'p']) if (cpu[k] !== v.final[k]) d.push(k);
    for (const [a, x] of v.final.ram) if (mem[a] !== x) d.push(`ram ${a}`);
    if (n !== v.cycles.length) d.push('cycles');
    return d;
};
grindSample('w65c02.js', ['65x02', 'wdc65c02', 'v1'], ['69.json.gz', 'e9.json.gz', '0f.json.gz', '7c.json.gz'], null, m6502(W65C02));
grindSample('nmos6502.js', ['65x02', '6502', 'v1'], ['69.json.gz', 'e9.json.gz', '6c.json.gz', '00.json.gz'], null, m6502(NMOS6502));

test('Dormann decimal test (NMOS build) passes on nmos6502.js', (t) => {
    const dir = corpusProgram('dormann-built');
    if (!dir) { t.skip('CPU_TEST_CORPUS not set'); return; }
    const meta = JSON.parse(readFileSync(join(dir, 'decimal.json'), 'utf8'));
    const mem = new Uint8Array(65536);
    mem.set(readFileSync(join(dir, meta.variants.nmos.file)), meta.load);
    const cpu = new NMOS6502({ read: (a) => mem[a], write: (a, x) => { mem[a] = x; } });
    cpu.pc = meta.entry;
    let prev = -1;
    for (let i = 0; i < 50_000_000 && cpu.pc !== prev; i++) { prev = cpu.pc; cpu.step(); }
    assert.equal(mem[meta.error_addr], 0, 'ERROR byte');
});
