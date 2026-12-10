/**
 * Stalled-Newton refinement belongs to operating-point solves, not to
 * transient (backward-Euler) steps.
 *
 * 80b401d6 taught a Newton run that stalls just above NR_TOL to solve with
 * one iterative-refinement step (see power-on-stall-refinement.test.mjs).
 * The same trigger also fired inside transient steps: on Brickwright's
 * 54-motor-driver the first green flag engaged it 27 times at deltas of
 * 2-3e-5 V, every refined run failed, and the board latched
 * transient-solve-not-converged (stage be, t = 19.9 us) and stopped at 1 ms.
 *
 * Fixture: the engine netlist and the board calls recorded on that first
 * green flag, up to the first advanceTo (BigInt arguments as 'n<digits>').
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BoardImpl } from '../src/board.js';
import { registerAllDevices } from '../src/register-all.js';

registerAllDevices();
const F = JSON.parse(readFileSync(new URL('./fixtures/motor-driver-first-green-flag.json', import.meta.url), 'utf8'));
const revive = v => typeof v === 'string' && /^n\d+$/.test(v) ? BigInt(v.slice(1)) : v;

describe('transient steps do not take the stalled-Newton refinement path', () => {
  it('54-motor-driver: the first green flag advances to 1 ms without a transient failure', () => {
    const board = new BoardImpl(F.vcc);
    board.setNetlist(structuredClone(F.parts), structuredClone(F.nets));
    board.setPower(false);
    for (const [name, args] of F.calls) board[name](...args.map(revive));
    const status = board.transientAnalysisStatus();
    assert.equal(status.failure, null, JSON.stringify(status.failure));
    assert.equal(board.timeNs, 1_000_000n);
  });
});
