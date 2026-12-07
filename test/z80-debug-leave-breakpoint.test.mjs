// Leaving a code breakpoint on the Z80 debug target. The check runs before
// the instruction at the breakpoint executes, so Run or Step issued while
// stopped ON a breakpoint used to re-hit it at once and retire nothing: a
// program could never resume from one (the same bug riscv32/esp8266 had, #851).
// run()/step() now exempt the halt address once, for the first instruction
// only; the next pass of the loop still halts there.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createDebugTarget} from '../src/debug-target-factory.js';

// 0000 LD A,0 ; 0002 INC A ; 0003 JR 0002
const ROM = Uint8Array.of(0x3e, 0x00, 0x3c, 0x18, 0xfd);
const BP = 0x0002;

function pump (t) { for (let i = 0; i < 64 && t.state() === 'running'; i++) t.runFor(1000); }

test('Run from a breakpoint retires the loop and stops there again on the next pass', async () => {
    const {target} = await createDebugTarget('z80', {rom: ROM, board: {advanceTo () {}, setPin () {}}});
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
    assert.equal(target.regs().a, 4);
    // Step over a non-call instruction from the breakpoint also leaves it.
    target.run(); pump(target);
    assert.equal(target.regs().pc, BP);
    target.step('over'); pump(target);
    assert.equal(target.regs().pc, BP + 1);
    assert.deepEqual(halts, ['breakpoint', 'breakpoint', 'breakpoint', 'breakpoint', 'step', 'breakpoint', 'step']);
});
