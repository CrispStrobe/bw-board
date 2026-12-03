/**
 * restore() seeds an LM386's hidden pole the way setNetlist and reset() do.
 *
 * The designer loads a bench by snapshotting the empty board, building the
 * new netlist and restoring the snapshot (Circuit._syncNetlist). restore()
 * re-seeded the op-amp poles the snapshot had never seen, but only the
 * LM358-style ones: an LM386 pole stayed at 0 V. Every green-flag run resets,
 * and reset() seeds it at its bias point (8.1 V here), so 121 LM386 benches
 * started a run from another state than the one they loaded in.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BoardImpl } from '../src/board.js';
import { registerAllDevices } from '../src/register-all.js';

registerAllDevices();
const N = JSON.parse(readFileSync(new URL('./fixtures/lm386-amp-blinker-netlist.json', import.meta.url), 'utf8'));
const pole = b => [...b.nodeVoltages].find(([k]) => /^@lm386:.*:pole$/.test(k))?.[1];

describe('restore(): an LM386 pole the snapshot never saw is seeded', () => {
  it('the designer load path agrees with a reset', () => {
    const loaded = new BoardImpl(N.vcc);
    const empty = loaded.snapshot();
    loaded.setPower(true);
    loaded.setNetlist(structuredClone(N.parts), structuredClone(N.nets));
    loaded.restore(empty);

    const reset = new BoardImpl(N.vcc);
    reset.setPower(true);
    reset.setNetlist(structuredClone(N.parts), structuredClone(N.nets));
    reset.reset();

    assert.ok(pole(reset) > 1, `reset seeds the pole at its bias point (${pole(reset)})`);
    assert.ok(Math.abs(pole(loaded) - pole(reset)) < 1e-6, `loaded ${pole(loaded)} vs reset ${pole(reset)}`);
  });
});
