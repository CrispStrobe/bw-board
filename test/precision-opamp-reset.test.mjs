// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {BoardImpl} from '../src/board.js';
import {registerAnalogAmps} from '../src/devices/analog-amps.js';

registerAnalogAmps();

// reset() starts a new run at t = 0. The precision op-amp controller (LM741,
// LT1001, OP07, ...) keeps its own timeline (_lastUpdateNs, _wakeNs, the
// secant sample, the present drive); with no reset hook that history
// survived, `tNs <= _lastUpdateNs` held, and the output stayed frozen until
// board time caught up with the previous run. Lite's browser gate read a
// dual-supply LM741 follower at 0.9477146467493813 V instead of 1.001 V on
// the runs where the designer reset a board restored at the previous
// bench's time before its clock had ticked.
const TERMINALS = ['offset_1', 'inn', 'inp', 'vneg', 'offset_5', 'out', 'vpos', 'nc'];
const net = (id, ...terminals) => ({id, terminals: terminals.map(([part, terminal]) => ({part, terminal}))});
function follower(kind = 'lm741') {
    const board = new BoardImpl(5);
    board.setNetlist([
        {id: 'VP', kind: 'vsource', params: {volts: 15}, terminals: ['pos', 'neg']},
        {id: 'VN', kind: 'vsource', params: {volts: 15}, terminals: ['pos', 'neg']},
        {id: 'VIN', kind: 'vsource', params: {volts: 1}, terminals: ['pos', 'neg']},
        {id: 'G', kind: 'gnd', params: {}, terminals: ['gnd']},
        {id: 'U1', kind, params: {}, terminals: TERMINALS},
        {id: 'RL', kind: 'resistor', params: {ohms: 100000}, terminals: ['a', 'b']},
    ], [
        net('gnd', ['G', 'gnd'], ['VP', 'neg'], ['VN', 'pos'], ['VIN', 'neg'], ['RL', 'b']),
        net('vpos', ['VP', 'pos'], ['U1', 'vpos']),
        net('vneg', ['VN', 'neg'], ['U1', 'vneg']),
        net('inp', ['VIN', 'pos'], ['U1', 'inp']),
        net('out', ['U1', 'out'], ['U1', 'inn'], ['RL', 'a']),
    ]);
    board.setPower(true);
    return board;
}
const trace = board => Array.from({length: 8}, () => {
    board.advanceTo(board.timeNs + 1_000n);
    return board.nodeVoltage('out');
});

for (const kind of ['lm741', 'op07']) {
    test(`${kind}: a reset after a long run restarts the controller like a fresh board`, () => {
        const fresh = trace(follower(kind));
        const board = follower(kind);
        board.advanceTo(1_000_000n);
        // The designer's Build -> SIM toggle, then its run arming.
        board.setPower(false);
        board.setPower(true);
        board.reset();
        assert.equal(board.getDeviceState('U1')._lastUpdateNs <= board.timeNs, true,
            'controller history must not lie in the future of the board clock');
        assert.deepEqual(trace(board), fresh);
        board.advanceTo(500_000n);
        assert.ok(Math.abs(board.nodeVoltage('out') - fresh.at(-1)) < 1e-6,
            `settled ${board.nodeVoltage('out')} V`);
    });
}
