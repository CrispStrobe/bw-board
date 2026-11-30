import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BoardImpl } from '../src/board.js';

const ground = { id: 'GND', kind: 'gnd', params: {}, terminals: ['gnd'] };

function rcBoard(params, r = 1000, c = 1e-9, profile = null) {
  const board = new BoardImpl(5);
  if (profile) board.configureTransientAnalysis(profile);
  board.setNetlist([
    { id: 'V1', kind: 'vsource', params, terminals: ['pos', 'neg'] },
    { id: 'R1', kind: 'resistor', params: { ohms: r }, terminals: ['a', 'b'] },
    { id: 'C1', kind: 'capacitor', params: { farads: c }, terminals: ['a', 'b'] },
    ground,
  ], [
    { id: 'in', terminals: [{ part: 'V1', terminal: 'pos' }, { part: 'R1', terminal: 'a' }] },
    { id: 'out', terminals: [{ part: 'R1', terminal: 'b' }, { part: 'C1', terminal: 'a' }] },
    { id: '0', terminals: [{ part: 'V1', terminal: 'neg' },
      { part: 'C1', terminal: 'b' }, { part: 'GND', terminal: 'gnd' }] },
  ]);
  board.initializeTransientFromOperatingPoint();
  return board;
}

function highpassBoard(r, c, profile) {
  const board = new BoardImpl(5);
  board.configureTransientAnalysis(profile);
  board.setNetlist([
    { id: 'V1', kind: 'vsource', params: { wave: 'spice-pulse', v1: 0, v2: 3,
      td: 5e-6, tr: 1e-9, tf: 1e-9, pw: 5e-6, per: 10e-6 }, terminals: ['pos', 'neg'] },
    { id: 'C1', kind: 'capacitor', params: { farads: c }, terminals: ['a', 'b'] },
    { id: 'R1', kind: 'resistor', params: { ohms: r }, terminals: ['a', 'b'] },
    ground,
  ], [
    { id: 'in', terminals: [{ part: 'V1', terminal: 'pos' }, { part: 'C1', terminal: 'b' }] },
    { id: 'out', terminals: [{ part: 'C1', terminal: 'a' }, { part: 'R1', terminal: 'a' }] },
    { id: '0', terminals: [{ part: 'V1', terminal: 'neg' },
      { part: 'R1', terminal: 'b' }, { part: 'GND', terminal: 'gnd' }] },
  ]);
  board.initializeTransientFromOperatingPoint();
  return board;
}

// Exact convolution of a piecewise-linear source with a first-order RC.
function linearRc(v0, u0, slope, dt, tau) {
  return u0 + slope * (dt - tau) + (v0 - u0 + slope * tau) * Math.exp(-dt / tau);
}

function row158Exact(t) {
  const tau = 1e-6;
  if (t <= 1e-6) return 0;
  let v = linearRc(0, 0, 5 / 1e-9, Math.min(t - 1e-6, 1e-9), tau);
  if (t <= 1.001e-6) return v;
  return linearRc(v, 5, 0, t - 1.001e-6, tau);
}

function sineRcExact(t, amplitude, frequency, tau) {
  const omega = 2 * Math.PI * frequency;
  const magnitude = amplitude / Math.sqrt(1 + (omega * tau) ** 2);
  const lag = Math.atan(omega * tau);
  const particular = at => magnitude * Math.sin(omega * at - lag);
  return particular(t) - particular(0) * Math.exp(-t / tau);
}

describe('bounded transient numerical-analysis profile', () => {
  it('is explicit, fixed, copy-safe, and selectable only on a fresh board', () => {
    const board = new BoardImpl(5);
    assert.deepEqual(board.transientAnalysisStatus().profile,{
      id:'interactive-v2',relativeTolerance:1e-4,absoluteVoltage:1e-6,
      absoluteCurrent:1e-9,minStepSec:1e-15,seedStepSec:1e-9,
      maxStepSec:1e-4,maxAttempts:20000,floorHistoryRestart:true,richardsonLte:true,
    });
    assert.equal(board.transientAnalysisStatus().accuracyMet, null,
      'an untouched board has no measured accuracy result');
    const selected = board.configureTransientAnalysis('precision-v1');
    assert.deepEqual(selected, {
      id: 'precision-v1', relativeTolerance: 1e-8,
      absoluteVoltage: 1e-10, absoluteCurrent: 1e-13,
      minStepSec: 1e-12, seedStepSec: 1e-12,
      maxStepSec: 1e-5, maxAttempts: 20000,
    });
    assert.equal(Object.isFrozen(selected), true);
    assert.throws(() => board.configureTransientAnalysis('anything-else'), /unsupported profile/);
    board.advanceTo(1n);
    assert.throws(() => board.configureTransientAnalysis('precision-v1'), /fresh board/);
  });

  it('retains the exact legacy policy and shares the reviewed v2 policy between construction and configuration', () => {
    const board = new BoardImpl(5);
    const defaultPolicy = board.transientAnalysisStatus().profile;
    assert.deepEqual(board.configureTransientAnalysis('interactive-v1'),{
      id:'interactive-v1',relativeTolerance:1e-4,absoluteVoltage:1e-6,
      absoluteCurrent:1e-9,minStepSec:1e-8,seedStepSec:1e-9,
      maxStepSec:1e-4,maxAttempts:20000,
    });
    assert.deepEqual(board.configureTransientAnalysis('interactive-v2'),defaultPolicy);
    assert.equal(Object.isFrozen(defaultPolicy),true);
    assert.throws(()=>board.configureTransientAnalysis('interactive-v2',{minStepSec:0}),/unsupported option/);
    assert.throws(()=>board.configureTransientAnalysis('interactive-v2',{maxStepSec:1e-16}),/at least/);
  });

  it('samples fast sine sources inside an ordinary live quantum', () => {
    const frequency = 20000;
    const amplitude = 3;
    const b = rcBoard({wave: 'sine', freq: frequency, amplitude});
    const receipt = b.advanceToLive(100_000n, {maxSteps: 1});
    assert.equal(receipt.completed, true, 'the inner sampling cap does not shrink the public quantum');
    assert.deepEqual(b.transientAnalysisStatus().stepBound, {
      maxStepSec: 1 / frequency / 4,
      basis: ['profile-waveform-fidelity', 'fast-sine-fidelity']
    });
    const expected = sineRcExact(100e-6, amplitude, frequency, 1e-6);
    assert.ok(Math.abs(b.nodeVoltage('out') - expected) < 0.005,
      `capacitor voltage ${b.nodeVoltage('out')} V vs ${expected} V`);
  });

  it('preserves fast triangle ramps inside an ordinary live quantum', () => {
    const frequency = 20000;
    const amplitude = 3;
    const halfPeriod = 1 / frequency / 2;
    const slope = 2 * amplitude / halfPeriod;
    const tau = 1e-6;
    const b = rcBoard({wave: 'triangle', freq: frequency, amplitude});
    let expected = -amplitude;
    for (let cycle = 0; cycle < 2; cycle++) {
      expected = linearRc(expected, -amplitude, slope, halfPeriod, tau);
      expected = linearRc(expected, amplitude, -slope, halfPeriod, tau);
    }
    const receipt = b.advanceToLive(100_000n, {maxSteps: 1});
    assert.equal(receipt.completed, true);
    assert.ok(Math.abs(b.nodeVoltage('out') - expected) < 0.005,
      `capacitor voltage ${b.nodeVoltage('out')} V vs ${expected} V`);
    assert.deepEqual(b.transientAnalysisStatus().stepBound, {
      maxStepSec: 1 / frequency / 4,
      basis: ['profile-waveform-fidelity', 'fast-triangle-fidelity']
    });
  });

  it('honours a bounded internal maximum step without inventing public advances', () => {
    const board = new BoardImpl(5);
    const selected = board.configureTransientAnalysis('precision-v1', { maxStepSec: 1e-6 });
    assert.deepEqual(selected, {
      id: 'precision-v1', relativeTolerance: 1e-8,
      absoluteVoltage: 1e-10, absoluteCurrent: 1e-13,
      minStepSec: 1e-12, seedStepSec: 1e-12,
      maxStepSec: 1e-5, maxAttempts: 20000,
      authoredMaxStepSec: 1e-6,
    });
    board.setNetlist([
      { id: 'V1', kind: 'vsource', params: { volts: 5 }, terminals: ['pos', 'neg'] },
      { id: 'R1', kind: 'resistor', params: { ohms: 1000 }, terminals: ['a', 'b'] },
      { id: 'C1', kind: 'capacitor', params: { farads: 1e-6 }, terminals: ['a', 'b'] },
      ground,
    ], [
      { id: 'in', terminals: [{ part: 'V1', terminal: 'pos' }, { part: 'R1', terminal: 'a' }] },
      { id: 'out', terminals: [{ part: 'R1', terminal: 'b' }, { part: 'C1', terminal: 'a' }] },
      { id: '0', terminals: [{ part: 'V1', terminal: 'neg' },
        { part: 'C1', terminal: 'b' }, { part: 'GND', terminal: 'gnd' }] },
    ]);
    board.initializeTransientFromOperatingPoint();
    board.advanceTo(10_000n);
    const status = board.transientAnalysisStatus();
    assert.deepEqual(status.stepBound,
      { maxStepSec: 1e-6, basis: ['authored-analysis-maximum'] });
    assert.equal(status.work.advances, 1, 'one observation remains one public advance');
    assert.ok(status.work.attempts >= 10,
      `10 us interval must be internally subdivided at 1 us (got ${status.work.attempts} attempts)`);
    assert.equal(status.accuracyMet, true);
  });

  it('keeps a slower authored limit independent from a profile waveform limit', () => {
    const board = new BoardImpl(5);
    board.configureTransientAnalysis('precision-v1', { maxStepSec: 1e-3 });
    board.setNetlist([
      { id: 'V1', kind: 'vsource', params: { volts: 5 }, terminals: ['pos', 'neg'] },
      { id: 'R1', kind: 'resistor', params: { ohms: 1000 }, terminals: ['a', 'b'] },
      { id: 'C1', kind: 'capacitor', params: { farads: 1e-6 }, terminals: ['a', 'b'] },
      ground,
    ], [
      { id: 'in', terminals: [{ part: 'V1', terminal: 'pos' }, { part: 'R1', terminal: 'a' }] },
      { id: 'out', terminals: [{ part: 'R1', terminal: 'b' }, { part: 'C1', terminal: 'a' }] },
      { id: '0', terminals: [{ part: 'V1', terminal: 'neg' },
        { part: 'C1', terminal: 'b' }, { part: 'GND', terminal: 'gnd' }] },
    ]);
    assert.deepEqual(board.transientAnalysisStatus().stepBound,
      { maxStepSec: 1e-3, basis: ['authored-analysis-maximum'] });
  });

  it('rejects malformed, unknown, and below-floor step overrides', () => {
    const invalid = [
      [null, /options must be an object/],
      [{ maxStepSec: 0 }, /finite and positive/],
      [{ maxStepSec: Number.NaN }, /finite and positive/],
      [{ maxStepSec: 1e-13 }, /at least/],
      [{ maxStepSec: 1e-6, tolerance: 1 }, /unsupported option tolerance/],
    ];
    for (const [options, message] of invalid) {
      const board = new BoardImpl(5);
      assert.throws(() => board.configureTransientAnalysis('precision-v1', options), message);
    }
  });

  it('resolves a 1 ns authored PULSE edge in a 1 us RC without changing its t=0 bias', () => {
    const params = { wave: 'spice-pulse', v1: 0, v2: 5,
      td: 1e-6, tr: 1e-9, tf: 1e-9, pw: 19e-6, per: 20e-6 };
    const board = rcBoard(params, 1000, 1e-9, 'precision-v1');
    const interactive = rcBoard(params, 1000, 1e-9, 'interactive-v1');
    for (let ns = 200; ns <= 2200; ns += 200) {
      board.advanceTo(BigInt(ns)); interactive.advanceTo(BigInt(ns));
    }
    const expected = row158Exact(2.2e-6);
    const tolerance = 1e-6 + 1e-6 * Math.abs(expected);
    const precisionError = Math.abs(board.nodeVoltage('out') - expected);
    const interactiveError = Math.abs(interactive.nodeVoltage('out') - expected);
    assert.ok(precisionError <= tolerance,
      `precision result ${board.nodeVoltage('out')} vs closed-form ${expected}`);
    assert.ok(interactiveError > 1e-4 && interactiveError < 5e-4,
      `explicit interactive-v1 retains its historical speed/accuracy tradeoff (${interactiveError} V)`);
    assert.ok(precisionError < interactiveError / 20,
      `precision-v1 must materially improve integration error (${precisionError} vs ${interactiveError} V)`);
    assert.deepEqual(board.transientAnalysisStatus().failure, null);
    assert.equal(board.transientAnalysisStatus().accuracyMet, true);
  });

  it('controls smooth 500 kHz sine integration independently of the observation cadence', () => {
    const params = { wave: 'spice-sine', offset: 0, amplitude: 5, freq: 500e3,
      td: 0, theta: 0, phase: 0 };
    const r = 3506; const c = 9.08e-9;
    const board = rcBoard(params, r, c, 'precision-v1');
    for (let ns = 300; ns <= 10500; ns += 300) board.advanceTo(BigInt(ns));
    const expected = sineRcExact(10.5e-6, 5, 500e3, r * c);
    assert.ok(Math.abs(board.nodeVoltage('out') - expected) < 1e-6,
      `precision result ${board.nodeVoltage('out')} vs closed-form ${expected}`);
    assert.equal(board.transientAnalysisStatus().accuracyMet, true);
  });

  it('derives slow SINE fidelity from frequency without weakening adaptive accuracy', () => {
    for (const [frequency, duration, maximumAttempts] of [[1, 3, 6000], [10, 1, 19000]]) {
      const params = { wave: 'spice-sine', offset: 0, amplitude: 1, freq: frequency,
        td: 0, theta: 0, phase: 0 };
      const board = rcBoard(params, 1000, 1e-6, 'precision-v1');
      assert.deepEqual(board.transientAnalysisStatus().stepBound, {
        maxStepSec: 1 / frequency / 64,
        basis: ['source-waveform-fidelity'],
      });
      board.advanceTo(BigInt(duration * 1e9));
      const expected = sineRcExact(duration, 1, frequency, 1e-3);
      assert.ok(Math.abs(board.nodeVoltage('out') - expected) < 1e-7,
        `${frequency} Hz result ${board.nodeVoltage('out')} vs closed-form ${expected}`);
      const status = board.transientAnalysisStatus();
      assert.equal(status.accuracyMet, true);
      assert.ok(status.work.attempts < maximumAttempts,
        `${frequency} Hz should fit the unchanged budget (${status.work.attempts})`);
    }
  });

  it('uses the repeating PULSE period and keeps exact corner barriers', () => {
    const board = rcBoard({ wave: 'spice-pulse', v1: 0, v2: 1,
      td: 0, tr: 4, tf: 1, pw: 0, per: 5 }, 1000, 1e-6, 'precision-v1');
    assert.deepEqual(board.transientAnalysisStatus().stepBound, {
      maxStepSec: 5 / 64,
      basis: ['source-waveform-fidelity'],
    });
    assert.equal(board._nextSourceEdgeSec(3.5), 4,
      'the falling-edge corner remains an exact discontinuity');
    board.advanceTo(10_000_000_000n);
    const status = board.transientAnalysisStatus();
    assert.equal(status.accuracyMet, true);
    assert.ok(status.work.attempts < 2000,
      `multi-second edges must not inherit a 10 us cap (${status.work.attempts})`);
  });

  it('retains an honest budget refusal for a 16 kHz source', () => {
    const board = rcBoard({ wave: 'spice-sine', offset: 0, amplitude: 2, freq: 16000,
      td: 0, theta: 0, phase: 0 }, 5000, 1e-9, 'precision-v1');
    assert.deepEqual(board.transientAnalysisStatus().stepBound, {
      maxStepSec: 1e-5,
      basis: ['source-waveform-fidelity'],
    });
    board.advanceTo(100_000_000n);
    const status = board.transientAnalysisStatus();
    assert.equal(status.accuracyMet, false);
    assert.equal(status.failure.code, 'step-attempt-budget-exceeded');
    assert.equal(status.work.attempts, status.profile.maxAttempts);
  });

  it('keeps the v2 attempt backstop binding and refuses renewable live work after exhaustion', () => {
    // The backstop binds per 10 ms window of simulated time (a long advance
    // over a smooth source is not a runaway; see _integrateTransientMNA). A
    // 16 kHz drive needs ~1,500 attempts per ms and so no longer exhausts a
    // window; at 64 kHz the same RC exhausts the first one at 3.6 ms, which
    // is the identical failure, receipt and refusal this test has always held.
    const board = rcBoard({wave:'spice-sine',offset:0,amplitude:2,freq:64000,
      td:0,theta:0,phase:0},5000,1e-9,'interactive-v2');
    board.advanceTo(100000000n);
    const status = board.transientAnalysisStatus();
    assert.equal(status.accuracyMet,false);
    assert.equal(status.failure.code,'step-attempt-budget-exceeded');
    assert.equal(status.profile.maxAttempts,20000);
    assert.equal(status.work.attempts,20000,'no extra attempt past the reviewed cap');
    const time = board.getTime();
    assert.throws(()=>board.advanceToLive(time+1n),/failed transient history/);
    assert.equal(board.getTime(),time);
    assert.deepEqual(board.transientAnalysisStatus().failure,status.failure);
  });

  it('keeps scope and authored ceilings independent from source anti-aliasing', () => {
    const params = { wave: 'spice-sine', offset: 0, amplitude: 1, freq: 1,
      td: 0, theta: 0, phase: 0 };
    const scoped = rcBoard(params, 1000, 1e-6, 'precision-v1');
    scoped.addScopeChannel({ type: 'voltage', netId: 'out' });
    assert.deepEqual(scoped.transientAnalysisStatus().stepBound, {
      maxStepSec: 1e-5,
      basis: ['profile-scope-fidelity'],
    });

    const authored = new BoardImpl(5);
    authored.configureTransientAnalysis('precision-v1', { maxStepSec: 1e-4 });
    authored.setNetlist([
      { id: 'V1', kind: 'vsource', params, terminals: ['pos', 'neg'] },
      ground,
    ], [
      { id: 'in', terminals: [{ part: 'V1', terminal: 'pos' }] },
      { id: '0', terminals: [{ part: 'V1', terminal: 'neg' },
        { part: 'GND', terminal: 'gnd' }] },
    ]);
    assert.deepEqual(authored.transientAnalysisStatus().stepBound, {
      maxStepSec: 1e-4,
      basis: ['source-waveform-fidelity', 'authored-analysis-maximum'],
    });

    const unknown = new BoardImpl(5);
    unknown.configureTransientAnalysis('precision-v1');
    unknown.setNetlist([
      { id: 'V1', kind: 'vsource', params: { wave: 'future-shape', volts: 1 },
        terminals: ['pos', 'neg'] },
      ground,
    ], [
      { id: 'in', terminals: [{ part: 'V1', terminal: 'pos' }] },
      { id: '0', terminals: [{ part: 'V1', terminal: 'neg' },
        { part: 'GND', terminal: 'gnd' }] },
    ]);
    assert.deepEqual(unknown.transientAnalysisStatus().stepBound, {
      maxStepSec: 1e-5,
      basis: ['profile-waveform-fidelity-fallback'],
    });
  });

  it('derives every supported source family from its authored cadence', () => {
    const cases = [
      [{ wave: 'spice-pulse', v1: 0, v2: 1, td: 0, tr: 1e-9, tf: 2e-9,
        pw: 1, per: 2 }, 2 / 64],
      [{ wave: 'spice-pwl', points: [[0, 0], [2, 1], [2.5, 0]] }, 0.5 / 64],
      [{ wave: 'spice-exp', v1: 0, v2: 1, td1: 0, tau1: 0.2,
        td2: 1, tau2: 0.1 }, 0.1 / 64],
      [{ wave: 'spice-sine', offset: 0, amplitude: 1, freq: 0.1,
        td: 0, theta: 10, phase: 0 }, 0.1 / 64],
      [{ wave: 'triangle', freq: 2, amplitude: 1, offset: 0 }, 0.5 / 64],
      [{ wave: 'pcm', samples: [0, 1, 0], rate: 8 }, 1 / 8],
    ];
    for (const [params, maxStepSec] of cases) {
      const board = new BoardImpl(5);
      board.configureTransientAnalysis('precision-v1');
      board.setNetlist([
        { id: 'V1', kind: 'vsource', params, terminals: ['pos', 'neg'] },
        ground,
      ], [
        { id: 'out', terminals: [{ part: 'V1', terminal: 'pos' }] },
        { id: '0', terminals: [{ part: 'V1', terminal: 'neg' },
          { part: 'GND', terminal: 'gnd' }] },
      ]);
      assert.deepEqual(board.transientAnalysisStatus().stepBound, {
        maxStepSec,
        basis: ['source-waveform-fidelity'],
      }, params.wave);
    }
  });

  it('resolves the three retained narrow-edge high-pass RC families', () => {
    for (const [r, c] of [[1000, 470e-12], [330, 470e-12], [330, 3.3e-9]]) {
      const board = highpassBoard(r, c, 'precision-v1');
      for (let ns = 500; ns <= 5500; ns += 500) board.advanceTo(BigInt(ns));
      const tau = r * c;
      const edgeValue = (3 / 1e-9) * tau * (1 - Math.exp(-1e-9 / tau));
      const expected = edgeValue * Math.exp(-499e-9 / tau);
      const tolerance = 1e-6 + 1e-6 * Math.abs(expected);
      assert.ok(Math.abs(board.nodeVoltage('out') - expected) <= tolerance,
        `R=${r}, C=${c}: ${board.nodeVoltage('out')} vs closed-form ${expected}`);
      assert.equal(board.transientAnalysisStatus().accuracyMet, true);
    }
  });

  it('marks a source corner at an advance endpoint as a restart boundary', () => {
    const board = rcBoard({ wave: 'spice-pulse', v1: 0, v2: 1,
      td: 1e-6, tr: 10e-9, tf: 10e-9, pw: 1e-6, per: 3e-6 });
    board.advanceTo(500n);
    assert.equal(board._trapValid, true);
    board.advanceTo(1000n);
    assert.equal(board._trapValid, false,
      'a corner exactly at the requested endpoint must restart history on its far side');
  });

  it('chooses barrier semantics from the nearest final endpoint, not a later candidate', () => {
    const board = new BoardImpl(5);
    board._nextSourceEdgeSec = () => 2e-6;
    board._nextDeviceWakeSec = () => null;
    board._nextSampleGridSec = () => 1e-6;
    assert.deepEqual(board._transientStepBarrier(0, 3e-6),
      { atSec: 1e-6, discontinuity: false },
    'an earlier observation grid does not inherit the later source restart');

    board._nextDeviceWakeSec = () => 0.5e-6;
    assert.deepEqual(board._transientStepBarrier(0, 3e-6),
      { atSec: 0.5e-6, discontinuity: true },
    'an earlier device wake remains a discontinuity');

    board._nextDeviceWakeSec = () => 1e-6;
    assert.deepEqual(board._transientStepBarrier(0, 3e-6),
      { atSec: 1e-6, discontinuity: true },
      'a wake coincident with an observation grid restarts history');
  });

  it('records a non-converged accepted seed as an explicit sticky analysis failure', () => {
    const board = new BoardImpl(5);
    board.configureTransientAnalysis('precision-v1');
    board.setNetlist([
      { id: 'V1', kind: 'vsource', params: { wave: 'spice-sine', offset: 0,
        amplitude: 1, freq: 1e6, td: 0, theta: 0, phase: 0 }, terminals: ['pos', 'neg'] },
      { id: 'V2', kind: 'vsource', params: { volts: 2 }, terminals: ['pos', 'neg'] },
      ground,
    ], [
      { id: 'conflict', terminals: [{ part: 'V1', terminal: 'pos' }, { part: 'V2', terminal: 'pos' }] },
      { id: '0', terminals: [{ part: 'V1', terminal: 'neg' },
        { part: 'V2', terminal: 'neg' }, { part: 'GND', terminal: 'gnd' }] },
    ]);
    board.advanceTo(100n);
    const status = board.transientAnalysisStatus();
    assert.equal(status.accuracyMet, false);
    assert.equal(status.failure.code, 'transient-solve-not-converged');
    assert.equal(status.failure.stage, 'be');
    assert.ok(status.work.solves > 0 && status.work.attempts > 0);
    board.advanceTo(200n);
    assert.deepEqual(board.transientAnalysisStatus().failure, status.failure,
      'the first numerical qualification failure remains sticky');
  });
});
