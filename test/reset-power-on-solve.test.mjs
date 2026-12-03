/**
 * A powered reset() is a power-on from rest and must solve like one.
 *
 * Fixture: the engine netlist of Brickwright's 54-motor-driver STC15 bench
 * (an NPN low-side motor switch with a flyback diode, the base fed through
 * 1 kOhm from an MCU pin). reset() solved once from a cold seed; after a run
 * had advanced, that solve did not converge and the next advance threw
 * "measurement unavailable: circuit solve failed". The designer resets on
 * every green flag, so a second run stopped before the program wrote a pin.
 * reset() now solves the board at rest and then powers it on, as a fresh
 * board is solved.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BoardImpl } from '../src/board.js';
import { registerAllDevices } from '../src/register-all.js';

registerAllDevices();
const NETLIST = JSON.parse(readFileSync(new URL('./fixtures/motor-driver-stc15-netlist.json', import.meta.url), 'utf8'));
const bench = () => {
  const board = new BoardImpl(NETLIST.vcc);
  board.setNetlist(structuredClone(NETLIST.parts), structuredClone(NETLIST.nets));
  board.setPower(true);
  return board;
};
const run = (board, ms) => { try { board.advanceTo(board.timeNs + BigInt(ms) * 1_000_000n); } catch { /* the first run may not converge either; see below */ } };

describe('reset(): a powered reset solves like a power-on', () => {
  it('a second run after a reset converges and advances', () => {
    const board = bench();
    run(board, 1);
    board.reset();
    assert.equal(board._lastSolveConverged, true);
    assert.doesNotThrow(() => board.advanceTo(board.timeNs + 1_000_000n));
  });

  it('also after the program drove the pins', () => {
    const board = bench();
    board.setPin('p1.0', 'pushpull', false);
    board.setPin('p1.1', 'quasi', true);
    run(board, 5);
    board.reset();
    assert.equal(board._lastSolveConverged, true);
  });

  it('an unpowered reset stays unpowered', () => {
    const board = bench();
    board.setPower(false);
    board.reset();
    assert.equal(board.powered, false);
  });
});
