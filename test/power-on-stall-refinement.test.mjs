/**
 * A Newton run that stalls just above NR_TOL is rounding, not physics.
 *
 * Fixtures: the engine netlists of Brickwright's 54-motor-driver bench on
 * STC12 and STC15. Before the program writes a pin, the LED's cathode sits
 * on one unwritten MCU pin and the NPN's base, behind 1 kOhm, on another:
 * both nodes are held only by junction leakage and GMIN. LU's rounding-level
 * residual put the base at +/-4.5 uV on alternate iterations, and the cold
 * power-on failed Newton and every continuation ladder ("Circuit did not
 * converge at t = 0.000 ms"). A stalled run now solves with one step of
 * iterative refinement.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BoardImpl } from '../src/board.js';
import { registerAllDevices } from '../src/register-all.js';

registerAllDevices();
const load = name => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

describe('a stalled Newton run refines its linear solve', () => {
  for (const name of ['motor-driver-stc12-netlist.json', 'motor-driver-stc15-netlist.json']) {
    it(`${name}: a cold first power-on converges and reports nothing`, () => {
      const N = load(name);
      const board = new BoardImpl(N.vcc ?? 5);
      board.setNetlist(structuredClone(N.parts), structuredClone(N.nets));
      board.setPower(true);
      assert.equal(board._lastSolveConverged, true);
      assert.equal(board.getWarnings().filter(w => /did not converge/.test(w.message)).length, 0);
    });
  }

  it('the floating nodes land at their GMIN-defined levels', () => {
    const N = load('motor-driver-stc12-netlist.json');
    const board = new BoardImpl(5);
    board.setNetlist(structuredClone(N.parts), structuredClone(N.nets));
    board.setPower(true);
    const v = net => board.nodeVoltages.get(net);
    assert.ok(Math.abs(v('bb1:n-col-t37')) < 1e-6, `base ${v('bb1:n-col-t37')}`);
    assert.ok(v('bb1:n-col-b3') > 3.5 && v('bb1:n-col-b3') < 5 + 1e-9, `LED cathode ${v('bb1:n-col-b3')}`);
  });
});
