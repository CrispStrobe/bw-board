import assert from 'node:assert/strict';
import {createI80386Target} from '../src/i80386-target.js';
const samples = {plain: [], cache: [], blocks: []};
let witness;
for (const label of ['plain', 'cache', 'blocks', 'blocks', 'cache', 'plain', 'cache', 'plain', 'blocks', 'plain', 'blocks', 'cache']) {
    const {target, adapter:{machine}} = await createI80386Target({cachedDecode16: label === 'blocks' ? 'blocks' : label === 'cache'});
    // INC AX; CMP AL,80h; JNE -5; XOR BX,AX; JMP -9.
    machine.mem.set([0x40,0x3c,0x80,0x75,0xfb,0x31,0xc3,0xeb,0xf7], 0x100);
    machine.cpu._loadSeg(1, 0);
    machine.cpu.eip = 0x100;
    target.run();
    target.runFor(250_000_000);
    const start = process.cpuUsage();
    target.runFor(1_200_000_000);
    const cpu = process.cpuUsage(start);
    const state = target.regs();
    if (witness) assert.deepEqual(state, witness);
    else witness = state;
    samples[label].push((cpu.user + cpu.system) / 1e6);
}
console.log(samples, witness.cpuCycles);
