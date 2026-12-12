// operatingPoint({junctions: 'engine'}): a diode/LED that declares no model is
// solved with the card the TRANSIENT stamps for it, and says so. The default
// ('explicit') must not move.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BoardImpl } from '../src/board.js';
import { JUNCTION_ROUTING } from '../src/mna.js';

const gnd = { id: 'G1', kind: 'gnd', params: {}, terminals: ['gnd'] };

/** V1 → R1 → (D1 anode … cathode) → ground. */
function bench(kind, params, { volts = 5, ohms = 150 } = {}) {
  const board = new BoardImpl(5);
  board.setNetlist([
    { id: 'V1', kind: 'vsource', params: { volts }, terminals: ['pos', 'neg'] },
    { id: 'R1', kind: 'resistor', params: { ohms }, terminals: ['a', 'b'] },
    { id: 'D1', kind, params: { ...params }, terminals: ['anode', 'cathode'] },
    gnd,
  ], [
    { id: 'in', terminals: [{ part: 'V1', terminal: 'pos' }, { part: 'R1', terminal: 'a' }] },
    { id: 'mid', terminals: [{ part: 'R1', terminal: 'b' }, { part: 'D1', terminal: 'anode' }] },
    { id: 'gnd', terminals: [
      { part: 'V1', terminal: 'neg' }, { part: 'D1', terminal: 'cathode' }, { part: 'G1', terminal: 'gnd' },
    ] },
  ]);
  return board;
}

const current = (r) => r.branchCurrents.get('D1').get('anode');
const close = (a, b, rel = 1e-6) => Math.abs(a - b) <= rel * Math.max(Math.abs(a), Math.abs(b)) + 1e-12;

describe('operatingPoint junctions: engine', () => {
  it('default mode is unchanged: a vf-only LED is refused, and the refusal names the opt-in', () => {
    assert.throws(() => bench('led', { vf: 2, color: 'red' }).operatingPoint(),
      /knee model: add is, n and rs, or pass junctions: 'engine'/);
  });

  it('rejects an unknown junctions mode', () => {
    assert.throws(() => bench('led', { vf: 2 }).operatingPoint({ junctions: 'guess' }),
      /unknown junctions mode guess/);
  });

  it('solves a vf-only LED at its calibration anchor: vf + 20 mA·R gives exactly 20 mA', () => {
    // 2 V + 0.020 A × 150 Ω = 5 V: the anchor the calibration is defined by.
    const r = bench('led', { vf: 2, color: 'red' }).operatingPoint({ junctions: 'engine' });
    assert.equal(r.converged, true);
    assert.ok(close(current(r), 0.020, 1e-6), `I(D1) = ${current(r)}`);
    assert.ok(close(r.nodeVoltages.get('mid'), 2, 1e-6), `V(mid) = ${r.nodeVoltages.get('mid')}`);
  });

  it('lists every derived card, and the card solves identically when written out by hand', () => {
    const r = bench('led', { vf: 2, color: 'red' }).operatingPoint({ junctions: 'engine' });
    assert.equal(r.analysis.diodes.junctions, 'engine');
    assert.equal(r.analysis.diodes.derived.length, 1);
    const card = r.analysis.diodes.derived[0];
    assert.equal(card.part, 'D1');
    assert.equal(card.model, 'shockley');
    assert.match(card.from, /^vf=2 V at 20 mA/);
    const byHand = bench('led', { model: 'shockley', is: card.is, n: card.n, rs: card.rs, vf: 2, color: 'red' })
      .operatingPoint();
    assert.equal(current(byHand), current(r));
    assert.deepEqual(byHand.nodeVoltages, r.nodeVoltages);
  });

  it('agrees with the transient the engine runs for the same part', () => {
    for (const [volts, ohms] of [[5, 150], [9, 470], [3.3, 1000], [2.2, 10_000]]) {
      const dc = bench('led', { vf: 2, color: 'red' }, { volts, ohms }).operatingPoint({ junctions: 'engine' });
      const tr = bench('led', { vf: 2, color: 'red' }, { volts, ohms });
      tr.advanceTo(5_000_000n); // resistive: settled after the first steps
      // branchCurrent is signed OUT of the terminal (board.js, branchCurrent's
      // doc); operatingPoint is INTO it. Same current, opposite convention.
      const iTr = -tr.branchCurrent('D1', 'anode');
      assert.ok(close(current(dc), iTr, 1e-4), `${volts} V / ${ohms} Ω: op ${current(dc)} vs transient ${iTr}`);
    }
  });

  it('derives a vf-only diode too, and keeps a stated is', () => {
    const r = bench('diode', { vf: 0.7 }, { ohms: 1000 }).operatingPoint({ junctions: 'engine' });
    assert.equal(r.converged, true);
    assert.ok(current(r) > 0.004 && current(r) < 0.005, `I(D1) = ${current(r)}`);
    const stated = bench('diode', { is: 2e-12 }, { ohms: 1000 }).operatingPoint({ junctions: 'engine' });
    assert.equal(stated.analysis.diodes.derived[0].is, 2e-12);
    assert.equal(stated.analysis.diodes.derived[0].from, 'stated is');
  });

  it('still refuses the piecewise knee: explicit pwl, and pwl routing', () => {
    assert.throws(() => bench('led', { vf: 2, model: 'pwl' }).operatingPoint({ junctions: 'engine' }),
      /model must be explicitly 'shockley'/);
    const was = JUNCTION_ROUTING.mode;
    JUNCTION_ROUTING.mode = 'pwl';
    try {
      assert.throws(() => bench('led', { vf: 2 }).operatingPoint({ junctions: 'engine' }),
        /routes it to the piecewise knee \(pwl\)/);
    } finally { JUNCTION_ROUTING.mode = was; }
  });

  it('refuses parameters it does not derive (optical and thermal coupling)', () => {
    assert.throws(() => bench('led', { vf: 2, light: 1 }).operatingPoint({ junctions: 'engine' }),
      /parameter light is outside what junctions: 'engine' derives/);
    assert.throws(() => bench('led', { vf: 2, heatedBy: 'R1' }).operatingPoint({ junctions: 'engine' }),
      /parameter heatedBy is outside/);
  });

  it('the default result carries no new metadata keys', () => {
    const p = { model: 'shockley', is: 2e-12, n: 1.3, rs: 4 };
    const r = bench('diode', p, { ohms: 1000 }).operatingPoint();
    assert.equal('derived' in r.analysis.diodes, false);
    assert.equal('junctions' in r.analysis.diodes, false);
  });

  it('explicit cards are untouched in engine mode: nothing is derived for them', () => {
    const p = { model: 'shockley', is: 2e-12, n: 1.3, rs: 4 };
    const a = bench('diode', p, { ohms: 1000 }).operatingPoint();
    const b = bench('diode', p, { ohms: 1000 }).operatingPoint({ junctions: 'engine' });
    assert.equal(b.analysis.diodes.derived.length, 0);
    assert.equal(current(a), current(b));
  });
});
