import assert from 'node:assert/strict';
import {createI80386DXMemoryBoard} from '../src/experimental/i80386dx-memory-board.js';

if (!process.argv.includes('--experimental')) {
    console.error('Pass --experimental to run the wired 386DX reset ROM.');
    process.exitCode = 1;
} else {
    const netBackend = process.argv.includes('--compiled') ? 'compiled' : 'reference';
    const cpuPackage = process.argv.includes('--pga') ? 'pga132' : 'signals';
    const board = createI80386DXMemoryBoard({enabled: true, netBackend, cpuPackage});
    board.stepPhase({reset: true});
    const result = board.runPhases(512);
    assert.equal(result.cpu.status, 'halted');
    assert.equal(result.cpu.eax, 0x1796c35a);
    assert.equal(result.postByte, 0x5a);
    assert.equal(result.postWrites, 1);
    const bytes = [0x503, 0x504, 0x505, 0x506].map(address =>
        board.inspectMemory(`ram${address & 3}`).bytes[address >>> 2]);
    assert.deepEqual(bytes, [0x5a, 0xc3, 0x96, 0x17]);
    console.log(JSON.stringify({netBackend, cpuPackage, bytes, ...result}, null, 2));
}
