// Leaving a code breakpoint on the 6502 debug target. The check runs before
// the instruction at the breakpoint executes, so Run or Step issued while
// stopped ON a breakpoint used to re-hit it at once and retire nothing: a
// program could never resume from one (the bug the Z80 target had, #852).
// run()/step() now exempt the halt address once, for the first instruction
// only; the next pass of the loop still halts there.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createDebugTarget} from '../src/debug-target-factory.js';

// 8000 LDA #0 ; 8002 CLC ; 8003 ADC #1 ; 8005 JMP 8002 ; reset vector -> 8000
const ROM = new Uint8Array(0x8000).fill(0xea);
ROM.set([0xa9, 0x00, 0x18, 0x69, 0x01, 0x4c, 0x02, 0x80]);
ROM.set([0x00, 0x80], 0x7ffc);
const BP = 0x8002;

function pump (t) { for (let i = 0; i < 64 && t.state() === 'running'; i++) t.runFor(1000); }

test('Run from a breakpoint retires the loop and stops there again on the next pass', async () => {
    const {target} = await createDebugTarget('eater6502', {rom: ROM});
    const halts = [];
    target.onHalt(why => halts.push(why.cause));
    target.setBreakpoint({kind: 'code', addr: BP});
    target.run(); pump(target);
    assert.equal(target.regs().pc, BP);
    assert.equal(target.regs().a, 0);
    for (let pass = 1; pass <= 3; pass++) {
        target.run(); pump(target);
        assert.equal(target.regs().pc, BP, `pass ${pass} halts at the breakpoint again`);
        assert.equal(target.regs().a, pass, `pass ${pass} retired the loop body once`);
    }
    // A step from the breakpoint retires exactly the instruction under it.
    target.step('insn', 1); pump(target);
    assert.equal(target.regs().pc, BP + 1);
    assert.equal(target.regs().a, 3);
    assert.deepEqual(halts, ['breakpoint', 'breakpoint', 'breakpoint', 'breakpoint', 'step']);
});
