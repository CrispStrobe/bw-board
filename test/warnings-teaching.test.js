/**
 * Teaching-oriented warning tests: backward LED, unconnected output pin.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BoardImpl } from '../src/board.js';
import { registerAllDevices } from '../src/register-all.js';

registerAllDevices();

describe('warnings: backward LED', () => {
  it('cathode at higher voltage than anode → warning', () => {
    const board = new BoardImpl(5.0);
    board.setNetlist(
      [
        { id: 'VCC', kind: 'vcc', params: {}, terminals: ['vcc'] },
        { id: 'GND', kind: 'gnd', params: {}, terminals: ['gnd'] },
        { id: 'R1', kind: 'resistor', params: { ohms: 1000 }, terminals: ['a', 'b'] },
        // LED wired backward: cathode → VCC side, anode → GND side
        { id: 'LED1', kind: 'led', params: { vf: 2.0 }, terminals: ['anode', 'cathode'] },
        { id: 'MCU', kind: 'mcu', params: {}, terminals: ['P1.0'] },
      ],
      [
        { id: 'nv', terminals: [{ part: 'VCC', terminal: 'vcc' }, { part: 'LED1', terminal: 'cathode' }] },
        { id: 'nr', terminals: [{ part: 'LED1', terminal: 'anode' }, { part: 'R1', terminal: 'a' }] },
        { id: 'np', terminals: [{ part: 'R1', terminal: 'b' }, { part: 'MCU', terminal: 'P1.0' }] },
        { id: 'ng', terminals: [{ part: 'GND', terminal: 'gnd' }] },
      ],
    );
    board.setPin('P1.0', 'pushpull', false);

    const w = board.getWarnings();
    assert.ok(w.some(w => w.partId === 'LED1' && w.message.includes('backward')),
      `should warn about backward LED: ${w.map(w => w.message).join('; ')}`);
  });

  it('correctly wired LED → no backward warning', () => {
    const board = new BoardImpl(5.0);
    board.setNetlist(
      [
        { id: 'VCC', kind: 'vcc', params: {}, terminals: ['vcc'] },
        { id: 'GND', kind: 'gnd', params: {}, terminals: ['gnd'] },
        { id: 'R1', kind: 'resistor', params: { ohms: 1000 }, terminals: ['a', 'b'] },
        { id: 'LED1', kind: 'led', params: { vf: 2.0 }, terminals: ['anode', 'cathode'] },
        { id: 'MCU', kind: 'mcu', params: {}, terminals: ['P1.0'] },
      ],
      [
        { id: 'nv', terminals: [{ part: 'VCC', terminal: 'vcc' }, { part: 'R1', terminal: 'a' }] },
        { id: 'nr', terminals: [{ part: 'R1', terminal: 'b' }, { part: 'LED1', terminal: 'anode' }] },
        { id: 'np', terminals: [{ part: 'LED1', terminal: 'cathode' }, { part: 'MCU', terminal: 'P1.0' }] },
        { id: 'ng', terminals: [{ part: 'GND', terminal: 'gnd' }] },
      ],
    );
    board.setPin('P1.0', 'pushpull', false);

    const w = board.getWarnings().filter(w => w.message.includes('backward'));
    assert.equal(w.length, 0, 'correctly wired → no backward warning');
  });
});

// A battery feeding a resistor into node X; `mid` sits between X and ground.
function reverseLedBoard(extraParts, extraNets, ledParams = { color: 'red' }) {
  const board = new BoardImpl(5.0);
  board.setNetlist(
    [
      { id: 'BAT', kind: 'vsource', params: { volts: 9 }, terminals: ['pos', 'neg'] },
      { id: 'GND', kind: 'gnd', params: {}, terminals: ['gnd'] },
      { id: 'R1', kind: 'resistor', params: { ohms: 1000 }, terminals: ['a', 'b'] },
      { id: 'LED1', kind: 'led', params: ledParams, terminals: ['anode', 'cathode'] },
      ...extraParts,
    ],
    [
      { id: 'n9', terminals: [{ part: 'BAT', terminal: 'pos' }, { part: 'R1', terminal: 'a' }] },
      { id: 'ng', terminals: [{ part: 'BAT', terminal: 'neg' }, { part: 'GND', terminal: 'gnd' }, ...(extraNets.ng ?? [])] },
      { id: 'nx', terminals: [{ part: 'R1', terminal: 'b' }, { part: 'LED1', terminal: 'cathode' }, ...(extraNets.nx ?? [])] },
      { id: 'na', terminals: [{ part: 'LED1', terminal: 'anode' }, ...(extraNets.na ?? [])] },
      ...Object.entries(extraNets).filter(([id]) => !['ng', 'nx', 'na'].includes(id))
        .map(([id, terminals]) => ({ id, terminals })),
    ],
  );
  board.setPower(true);
  return board.getWarnings().filter(w => w.partId === 'LED1' && w.message.includes('backward'));
}

describe('warnings: reverse-biased LED that is not wired backward', () => {
  const R2 = { id: 'R2', kind: 'resistor', params: { ohms: 1000 }, terminals: ['a', 'b'] };
  const toGround = { na: [{ part: 'R2', terminal: 'a' }], ng: [{ part: 'R2', terminal: 'b' }] };

  it('a genuinely reversed LED (9 V across it, anode to ground) still warns', () => {
    assert.equal(reverseLedBoard([R2], toGround).length, 1);
  });

  it('an LED used as a light sensor (photoSensitivity) does not warn', () => {
    assert.equal(reverseLedBoard([R2], toGround, { color: 'ir', photoSensitivity: 1e-5 }).length, 0);
  });

  it('the dark half of an anti-parallel pair does not warn', () => {
    const D2 = { id: 'LED2', kind: 'led', params: { color: 'green' }, terminals: ['anode', 'cathode'] };
    const w = reverseLedBoard([R2, D2], {
      na: [{ part: 'R2', terminal: 'a' }, { part: 'LED2', terminal: 'cathode' }],
      nx: [{ part: 'LED2', terminal: 'anode' }],
      ng: [{ part: 'R2', terminal: 'b' }],
    });
    assert.equal(w.length, 0);
  });

  it('a reverse voltage below the LED\'s own forward voltage does not warn', () => {
    // A 2 V reverse bias: turning a blue LED (3.1 V) round would not light it.
    const board = new BoardImpl(5.0);
    board.setNetlist(
      [
        { id: 'BAT', kind: 'vsource', params: { volts: 2 }, terminals: ['pos', 'neg'] },
        { id: 'GND', kind: 'gnd', params: {}, terminals: ['gnd'] },
        { id: 'R1', kind: 'resistor', params: { ohms: 1000 }, terminals: ['a', 'b'] },
        { id: 'LED1', kind: 'led', params: { color: 'blue' }, terminals: ['anode', 'cathode'] },
      ],
      [
        { id: 'n2', terminals: [{ part: 'BAT', terminal: 'pos' }, { part: 'LED1', terminal: 'cathode' }] },
        { id: 'na', terminals: [{ part: 'LED1', terminal: 'anode' }, { part: 'R1', terminal: 'a' }] },
        { id: 'ng', terminals: [{ part: 'BAT', terminal: 'neg' }, { part: 'GND', terminal: 'gnd' }, { part: 'R1', terminal: 'b' }] },
      ],
    );
    board.setPower(true);
    assert.equal(board.getWarnings().filter(w => w.message.includes('backward')).length, 0);
  });

  it('an LED steered by a diode that returns current around it through a resistor does not warn', () => {
    // Charge through the LED, discharge through D2 + R3 back to the anode side.
    const D2 = { id: 'D2', kind: 'diode', params: {}, terminals: ['anode', 'cathode'] };
    const R3 = { id: 'R3', kind: 'resistor', params: { ohms: 4700 }, terminals: ['a', 'b'] };
    const w = reverseLedBoard([R2, D2, R3], {
      na: [{ part: 'R2', terminal: 'a' }, { part: 'R3', terminal: 'b' }],
      nx: [{ part: 'D2', terminal: 'anode' }],
      ng: [{ part: 'R2', terminal: 'b' }],
      nd: [{ part: 'D2', terminal: 'cathode' }, { part: 'R3', terminal: 'a' }],
    });
    assert.equal(w.length, 0);
  });
});

describe('warnings: unconnected output pin', () => {
  it('output pin driving with nothing attached → warning', () => {
    const board = new BoardImpl(5.0);
    board.setNetlist(
      [
        { id: 'VCC', kind: 'vcc', params: {}, terminals: ['vcc'] },
        { id: 'GND', kind: 'gnd', params: {}, terminals: ['gnd'] },
        { id: 'MCU', kind: 'mcu', params: {}, terminals: ['P1.0'] },
      ],
      [
        { id: 'nv', terminals: [{ part: 'VCC', terminal: 'vcc' }] },
        { id: 'np', terminals: [{ part: 'MCU', terminal: 'P1.0' }] }, // only MCU on this net
        { id: 'ng', terminals: [{ part: 'GND', terminal: 'gnd' }] },
      ],
    );
    board.setPin('P1.0', 'pushpull', true); // driving output

    const w = board.getWarnings();
    assert.ok(w.some(w => w.message.includes('nothing is connected')),
      `should warn: ${w.map(w => w.message).join('; ')}`);
  });

  it('output pin with LED attached → no warning', () => {
    const board = new BoardImpl(5.0);
    board.setNetlist(
      [
        { id: 'VCC', kind: 'vcc', params: {}, terminals: ['vcc'] },
        { id: 'GND', kind: 'gnd', params: {}, terminals: ['gnd'] },
        { id: 'R1', kind: 'resistor', params: { ohms: 1000 }, terminals: ['a', 'b'] },
        { id: 'LED1', kind: 'led', params: { vf: 2.0 }, terminals: ['anode', 'cathode'] },
        { id: 'MCU', kind: 'mcu', params: {}, terminals: ['P1.0'] },
      ],
      [
        { id: 'nv', terminals: [{ part: 'VCC', terminal: 'vcc' }, { part: 'R1', terminal: 'a' }] },
        { id: 'nr', terminals: [{ part: 'R1', terminal: 'b' }, { part: 'LED1', terminal: 'anode' }] },
        { id: 'np', terminals: [{ part: 'LED1', terminal: 'cathode' }, { part: 'MCU', terminal: 'P1.0' }] },
        { id: 'ng', terminals: [{ part: 'GND', terminal: 'gnd' }] },
      ],
    );
    board.setPin('P1.0', 'pushpull', false);

    const w = board.getWarnings().filter(w => w.message.includes('nothing is connected'));
    assert.equal(w.length, 0);
  });

  it('input pin with nothing attached → no warning (expected)', () => {
    const board = new BoardImpl(5.0);
    board.setNetlist(
      [
        { id: 'VCC', kind: 'vcc', params: {}, terminals: ['vcc'] },
        { id: 'GND', kind: 'gnd', params: {}, terminals: ['gnd'] },
        { id: 'MCU', kind: 'mcu', params: {}, terminals: ['P1.0'] },
      ],
      [
        { id: 'nv', terminals: [{ part: 'VCC', terminal: 'vcc' }] },
        { id: 'np', terminals: [{ part: 'MCU', terminal: 'P1.0' }] },
        { id: 'ng', terminals: [{ part: 'GND', terminal: 'gnd' }] },
      ],
    );
    board.setPin('P1.0', 'input', false); // input mode

    const w = board.getWarnings().filter(w => w.message.includes('nothing is connected'));
    assert.equal(w.length, 0, 'input pin alone is fine');
  });
});

// An 8051 port pin powers up quasi-bidirectional with its latch at 1 (weak
// pull-up), and the designer arms every GPIO to that level before a run. That
// is the idle, input-ready state, not a drive: a seated 40-pin STC12 blink
// listed all 37 unused leads as "output pin is driving but nothing is
// connected". Only a pin the program actively drives may say so.
describe('warnings: unconnected output pin — idle is not driving', () => {
  const lonePin = () => {
    const board = new BoardImpl(5.0);
    board.setNetlist(
      [
        { id: 'VCC', kind: 'vcc', params: {}, terminals: ['vcc'] },
        { id: 'GND', kind: 'gnd', params: {}, terminals: ['gnd'] },
        { id: 'MCU', kind: 'mcu', params: {}, terminals: ['P1.0', 'P1.1', 'RST'] },
      ],
      [
        { id: 'nv', terminals: [{ part: 'VCC', terminal: 'vcc' }] },
        { id: 'np0', terminals: [{ part: 'MCU', terminal: 'P1.0' }] },
        { id: 'np1', terminals: [{ part: 'MCU', terminal: 'P1.1' }] },
        { id: 'nr', terminals: [{ part: 'MCU', terminal: 'RST' }] },
        { id: 'ng', terminals: [{ part: 'GND', terminal: 'gnd' }] },
      ],
    );
    return board;
  };
  const lone = board => board.getWarnings()
    .filter(w => w.message.includes('nothing is connected')).map(w => w.message.split(':')[0]);

  it('quasi-high (reset level) and released open-drain → no warning', () => {
    const board = lonePin();
    board.setPin('P1.0', 'quasi', true);
    board.setPin('P1.1', 'opendrain', true);
    board.setPin('P4.7', 'quasi', true); // reaches RST through the dual-function alias
    assert.deepEqual(lone(board), []);
  });

  it('quasi pulled low → warning, and it stays when the pin goes back high', () => {
    const board = lonePin();
    board.setPin('P1.0', 'quasi', true);
    assert.deepEqual(lone(board), []);
    board.setPin('P1.0', 'quasi', false);
    assert.deepEqual(lone(board), ['P1.0']);
    board.setPin('P1.0', 'quasi', true); // a blink must not flicker the warning
    assert.deepEqual(lone(board), ['P1.0']);
  });

  it('a drive through the alias names the declared terminal', () => {
    const board = lonePin();
    board.setPin('P4.7', 'pushpull', false);
    assert.deepEqual(lone(board), ['RST']);
  });

  it('reset clears it; snapshot/restore keeps it', () => {
    const board = lonePin();
    board.setPin('P1.0', 'pushpull', true);
    const snap = board.snapshot();
    board.reset();
    board.setPin('P1.0', 'quasi', true);
    assert.deepEqual(lone(board), []);
    board.restore(snap);
    assert.deepEqual(lone(board), ['P1.0']);
  });
});
