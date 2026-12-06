// Leaving a code breakpoint on the RISC-V debug target. The check runs before
// the instruction at the breakpoint executes, so Run issued while stopped ON a
// breakpoint used to re-hit it at once and retire nothing: a program could
// never resume from one. run()/step() now exempt the halt address once, for
// the first instruction only; the next pass of the loop still halts there.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createDebugTarget} from '../src/debug-target-factory.js';
import {assembleRiscv} from '../src/riscv-asm.js';

const SRC = `
.text
_start:
  li   a0, 0
loop:
  addi a0, a0, 1
  j    loop
`;

function pump (t) { for (let i = 0; i < 64 && t.state() === 'running'; i++) t.runFor(1000); }

test('Run from a breakpoint retires the loop and stops there again on the next pass', async () => {
    const {image} = assembleRiscv(SRC);
    const {target} = await createDebugTarget('riscv32', {image});
    const halts = [];
    target.onHalt(why => halts.push(why.cause));
    // The loop body `addi a0, a0, 1` (0x00150513); `li` may assemble to more than one word.
    const text = image.segments[0];
    const words = Array.from({length: text.bytes.length >> 2}, (_, i) =>
        (text.bytes[4 * i] | text.bytes[4 * i + 1] << 8 | text.bytes[4 * i + 2] << 16 | text.bytes[4 * i + 3] << 24) >>> 0);
    const bp = text.addr + 4 * words.indexOf(0x00150513);
    assert.ok(bp >= text.addr, 'the loop body is found');
    target.setBreakpoint({kind: 'code', addr: bp});
    target.run(); pump(target);
    assert.equal(target.regs().pc, bp);
    assert.equal(target.regs().a0, 0);
    for (let pass = 1; pass <= 3; pass++) {
        target.run(); pump(target);
        assert.equal(target.regs().pc, bp, `pass ${pass} halts at the breakpoint again`);
        assert.equal(target.regs().a0, pass, `pass ${pass} retired the loop body once`);
    }
    // A step from the breakpoint retires exactly the instruction under it.
    target.step('insn', 1); pump(target);
    assert.equal(target.regs().pc, bp + 4);
    assert.equal(target.regs().a0, 4);
    assert.deepEqual(halts, ['breakpoint', 'breakpoint', 'breakpoint', 'breakpoint', 'step']);
});
