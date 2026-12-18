// SPDX-License-Identifier: MPL-2.0
/**
 * Circuit Preflight Analyzer (`CIRCUIT-PREFLIGHT`).
 *
 * Pure static + netlist pre-simulation analyzer that detects common beginner
 * and bench wiring mistakes before (or during) simulation and returns
 * structured plain-language diagnostics:
 *   `{ code, severity: 'error' | 'warning' | 'info', partIds, message, hint }`
 *
 * Checks implemented:
 *   - LED_NO_CURRENT_LIMIT: LED connected between power/GPIO and GND (or
 *     another stiff rail/GPIO) without a series current-limiting resistor.
 *   - I2C_MISSING_PULLUP: I2C bus line (`SDA`/`SCL`) missing a pull-up
 *     resistor to `VCC`.
 *   - UNPOWERED_RAIL: Supply rail net with consumer power pins but no power
 *     source, or board powered off.
 *   - MISSING_COMMON_GND: Missing ground reference or split ground between
 *     MCU and peripherals.
 *   - VCC_GND_SHORT: Direct short circuit between a power rail and ground.
 *   - OUTPUT_CONFLICT: Conflicting push-pull output-to-output pin drive or
 *     mismatched voltage rails tied together on the same net.
 *   - FLOATING_POWER_PIN: Unconnected `VCC`/`VDD`/`GND`/`VSS` power pins on
 *     active ICs (e.g. `mcp23017`, `sht3x`, `nrf24l01`, `eeprom`, etc.).
 *
 * Runtime-agnostic (no `node:` imports) so it works in both browser and Node.
 *
 * @module
 */

import { getDevice } from './devices.js';

/**
 * @typedef {'error' | 'warning' | 'info'} PreflightSeverity
 *
 * @typedef {object} PreflightDiagnostic
 * @property {string} code
 * @property {PreflightSeverity} severity
 * @property {string[]} partIds
 * @property {string} message
 * @property {string} hint
 */

const POSITIVE_POWER_PIN_RE = /^(vcc\d*|vdd\d*|avcc|avdd|v\+|vp|vpos|vin|3v3|5v)$/i;
const GROUND_POWER_PIN_RE = /^(gnd\d*|vss\d*|agnd|avss|v-|vn|vneg)$/i;
const I2C_SDA_RE = /^(i2c\d*_)?sda\d*$/i;
const I2C_SCL_RE = /^(i2c\d*_)?scl\d*$/i;

const SUPPLY_ONLY_KINDS = new Set([
  'vcc', 'gnd', 'earth', 'vsource', 'isource', 'battery', 'power_supply',
]);

const REGULATOR_KINDS = new Set([
  'vreg', 'lm7805', 'ld1117v33',
]);

const PASSIVE_KINDS = new Set([
  'resistor', 'capacitor', 'inductor', 'diode', 'led', 'rgb_led', 'zener',
  'potentiometer', 'button', 'switch', 'buzzer', 'ldr', 'ntc', 'fuse',
  'transformer', 'speaker', 'earphone', 'antenna', 'tuning_cap',
  'ferrite_coil', 'light_path', 'vcc', 'gnd', 'earth', 'vsource', 'isource',
  'battery', 'power_supply',
]);

/**
 * Fallback expected power terminals for common active ICs so preflight catches
 * missing power pins even when `registerAllDevices()` has not been invoked or
 * a hand-built netlist omitted `vcc`/`gnd` from `part.terminals`.
 */
const KNOWN_ACTIVE_IC_POWER_PINS = Object.freeze({
  mcp23017: ['vcc', 'gnd'],
  mcp23s17: ['vcc', 'gnd'],
  sht3x: ['vcc', 'gnd'],
  nrf24l01: ['vcc', 'gnd'],
  nrf24: ['vcc', 'gnd'],
  eeprom: ['vcc', 'gnd'],
  mpu6050: ['vcc', 'gnd'],
  ssd1306: ['vcc', 'gnd'],
  char_lcd: ['vcc', 'gnd'],
  ir_receiver: ['vcc', 'gnd'],
  temp_sensor: ['vcc', 'gnd'],
  bmp280: ['vcc', 'gnd'],
  pcf8574: ['vcc', 'gnd'],
  ads1115: ['vcc', 'gnd'],
  ina219: ['vcc', 'gnd'],
  vl53l0x: ['vcc', 'gnd'],
  max30102: ['vcc', 'gnd'],
  adxl345: ['vcc', 'gnd'],
  ds1621: ['vcc', 'gnd'],
  w5500: ['vcc', 'gnd'],
  pcd8544: ['vcc', 'gnd'],
  timer_555: ['vcc', 'gnd'],
  lm386: ['vcc', 'gnd'],
  h_bridge: ['vcc', 'gnd'],
  l293d: ['vcc', 'gnd'],
  l298n: ['vcc', 'gnd'],
  max232: ['vcc', 'gnd'],
});

/**
 * Known static push-pull output terminals by part kind.
 * Open-drain / bus lines (e.g. `sda`, `scl`) are intentionally excluded.
 */
const STATIC_PUSHPULL_OUTPUTS = Object.freeze({
  gate_and: new Set(['out', 'y']),
  gate_or: new Set(['out', 'y']),
  gate_not: new Set(['out', 'y']),
  gate_nand: new Set(['out', 'y']),
  gate_nor: new Set(['out', 'y']),
  gate_xor: new Set(['out', 'y']),
  gate_xnor: new Set(['out', 'y']),
  shift_register: new Set(['q0', 'q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7']),
  dff: new Set(['q', 'qbar', 'qn']),
  jkff: new Set(['q', 'qbar', 'qn']),
  decade_counter: new Set(['q0', 'q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7', 'q8', 'q9']),
  timer_555: new Set(['out']),
  opamp: new Set(['out']),
  vreg: new Set(['out', 'vout']),
  lm7805: new Set(['out', 'vout']),
  ld1117v33: new Set(['out', 'vout']),
});

function isPositivePowerPin(terminal) {
  return POSITIVE_POWER_PIN_RE.test(String(terminal || ''));
}

function isGroundPowerPin(terminal) {
  return GROUND_POWER_PIN_RE.test(String(terminal || ''));
}

function isPushPullOutputTerminal(part, terminal) {
  if (!part) return false;
  const set = STATIC_PUSHPULL_OUTPUTS[part.kind];
  if (!set) return false;
  return set.has(String(terminal || '').toLowerCase());
}

/**
 * Normalize circuit input into `{ parts, nets, pinStates, vcc, powered }`.
 * Accepts a `BoardImpl` instance, a `{ parts, nets, ... }` object, or `(parts, nets)`.
 */
function normalizeCircuit(circuit, maybeNets) {
  if (Array.isArray(circuit) && Array.isArray(maybeNets)) {
    return {
      parts: circuit,
      nets: maybeNets,
      pinStates: new Map(),
      vcc: 5.0,
      powered: true,
    };
  }
  if (!circuit || typeof circuit !== 'object') {
    return {
      parts: [],
      nets: [],
      pinStates: new Map(),
      vcc: 5.0,
      powered: true,
    };
  }
  const pinStates = circuit.pinStates instanceof Map
    ? circuit.pinStates
    : new Map(
      circuit.pinStates && typeof circuit.pinStates === 'object'
        ? Object.entries(circuit.pinStates)
        : [],
    );
  return {
    parts: Array.isArray(circuit.parts) ? circuit.parts : [],
    nets: Array.isArray(circuit.nets) ? circuit.nets : [],
    pinStates,
    vcc: Number.isFinite(circuit.vcc) ? circuit.vcc : 5.0,
    powered: circuit.powered !== undefined ? Boolean(circuit.powered) : true,
  };
}

function getPinState(pinStates, terminal) {
  if (!pinStates || pinStates.size === 0) return null;
  return pinStates.get(terminal) ?? pinStates.get(String(terminal).toLowerCase()) ?? null;
}

function expectedPowerPinsFor(part) {
  if (!part || SUPPLY_ONLY_KINDS.has(part.kind)) return [];
  const pins = new Set();
  const listed = Array.isArray(part.terminals) ? part.terminals : [];
  for (const t of listed) {
    if (isPositivePowerPin(t) || isGroundPowerPin(t)) pins.add(String(t));
  }
  // MCU parts in bw-board often omit explicit vcc/gnd terminals because the
  // board supplies the MCU implicitly; only check MCU power pins if declared.
  if (part.kind === 'mcu') return [...pins];

  const deviceModel = getDevice(part.kind);
  const modelTerminals = deviceModel
    ? (typeof deviceModel.terminalsFor === 'function'
      ? deviceModel.terminalsFor(part)
      : deviceModel.terminals)
    : null;
  if (Array.isArray(modelTerminals)) {
    for (const t of modelTerminals) {
      if (isPositivePowerPin(t) || isGroundPowerPin(t)) pins.add(String(t));
    }
  }
  const fallback = KNOWN_ACTIVE_IC_POWER_PINS[part.kind];
  if (fallback) {
    for (const t of fallback) pins.add(t);
  }
  return [...pins];
}

function uniq(arr) {
  return [...new Set(arr.filter(Boolean))];
}

/**
 * Run static + netlist pre-simulation diagnostics on a circuit or board.
 *
 * @param {object | import('./types.js').Part[]} circuit
 * @param {import('./types.js').Net[]} [maybeNets]
 * @returns {PreflightDiagnostic[]}
 */
export function runCircuitPreflight(circuit, maybeNets) {
  const { parts, nets, pinStates, vcc: defaultVcc, powered } = normalizeCircuit(circuit, maybeNets);
  /** @type {PreflightDiagnostic[]} */
  const diagnostics = [];

  if (!powered) {
    diagnostics.push({
      code: 'UNPOWERED_RAIL',
      severity: 'warning',
      partIds: [],
      message: 'Board power is currently switched off.',
      hint: 'Enable board power (setPower(true)) before running the simulation.',
    });
  }

  /** @type {Map<string, import('./types.js').Part>} */
  const partById = new Map();
  for (const p of parts) {
    if (p && p.id) partById.set(p.id, p);
  }

  /** @type {Map<string, string>} "partId.terminal" -> netId */
  const termToNet = new Map();
  /** @type {Map<string, string>} "partId.terminalLower" -> netId */
  const termLowerToNet = new Map();
  /** @type {Map<string, import('./types.js').Net>} */
  const netById = new Map();

  for (const net of nets) {
    if (!net || !net.id) continue;
    netById.set(net.id, net);
    const terms = Array.isArray(net.terminals) ? net.terminals : [];
    for (const t of terms) {
      if (!t || !t.part || t.terminal === undefined) continue;
      termToNet.set(`${t.part}.${t.terminal}`, net.id);
      termLowerToNet.set(`${t.part}.${String(t.terminal).toLowerCase()}`, net.id);
    }
  }

  function netOf(partId, terminal) {
    return termToNet.get(`${partId}.${terminal}`)
      ?? termLowerToNet.get(`${partId}.${String(terminal).toLowerCase()}`)
      ?? null;
  }

  // ─── Classify supply nets (VCC / power sources) and ground nets (GND) ───
  /** @type {Map<string, Array<{ partId: string, voltage: number | null, label: string }>>} */
  const vccSourcesByNet = new Map();
  /** @type {Map<string, Array<{ partId: string, label: string }>>} */
  const gndSourcesByNet = new Map();
  /** @type {Set<string>} */
  const explicitGndSymbolNets = new Set();

  function addVccSource(netId, entry) {
    if (!netId) return;
    if (!vccSourcesByNet.has(netId)) vccSourcesByNet.set(netId, []);
    vccSourcesByNet.get(netId).push(entry);
  }

  function addGndSource(netId, entry) {
    if (!netId) return;
    if (!gndSourcesByNet.has(netId)) gndSourcesByNet.set(netId, []);
    gndSourcesByNet.get(netId).push(entry);
  }

  for (const part of parts) {
    if (!part) continue;
    if (part.kind === 'vcc') {
      const n = netOf(part.id, 'vcc') ?? (Array.isArray(part.terminals) && part.terminals[0] ? netOf(part.id, part.terminals[0]) : null);
      const volts = Number.isFinite(part.params?.volts) ? Number(part.params.volts) : defaultVcc;
      addVccSource(n, { partId: part.id, voltage: volts, label: `VCC "${part.id}" (${volts} V)` });
    } else if (part.kind === 'gnd' || part.kind === 'earth') {
      const n = netOf(part.id, 'gnd') ?? (Array.isArray(part.terminals) && part.terminals[0] ? netOf(part.id, part.terminals[0]) : null);
      if (n) {
        explicitGndSymbolNets.add(n);
        addGndSource(n, { partId: part.id, label: `GND "${part.id}"` });
      }
    } else if (part.kind === 'vsource' || part.kind === 'battery' || part.kind === 'power_supply') {
      const posNet = netOf(part.id, 'pos') ?? netOf(part.id, '+') ?? netOf(part.id, 'vcc');
      const negNet = netOf(part.id, 'neg') ?? netOf(part.id, '-') ?? netOf(part.id, 'gnd');
      const volts = Number.isFinite(part.params?.volts) ? Number(part.params.volts) : null;
      addVccSource(posNet, { partId: part.id, voltage: volts, label: `${part.kind} "${part.id}".pos` });
      addGndSource(negNet, { partId: part.id, label: `${part.kind} "${part.id}".neg` });
    } else if (REGULATOR_KINDS.has(part.kind)) {
      const outNet = netOf(part.id, 'out') ?? netOf(part.id, 'vout');
      const volts = Number.isFinite(part.params?.volts) ? Number(part.params.volts)
        : part.kind === 'lm7805' ? 5.0
        : part.kind === 'ld1117v33' ? 3.3
        : null;
      addVccSource(outNet, { partId: part.id, voltage: volts, label: `${part.kind} "${part.id}".out` });
    }
  }

  // Zero-ohm / closed-path adjacency for short-circuit & LED current-limit tracing.
  // `includeOpenSwitches`: false for hard VCC-GND short (only closed switch/0Ω/fuse),
  // true for LED current-limiting check (an LED with only a button/switch and no resistor
  // will burn out the instant the button is pressed!).
  function buildZeroOhmNeighbors(includeOpenSwitches) {
    /** @type {Map<string, Array<{ toNet: string, partId: string }>>} */
    const adj = new Map();
    function link(n1, n2, partId) {
      if (!n1 || !n2 || n1 === n2) return;
      if (!adj.has(n1)) adj.set(n1, []);
      if (!adj.has(n2)) adj.set(n2, []);
      adj.get(n1).push({ toNet: n2, partId });
      adj.get(n2).push({ toNet: n1, partId });
    }

    for (const part of parts) {
      if (!part) continue;
      if (part.kind === 'resistor') {
        const ohms = Number(part.params?.ohms);
        if (Number.isFinite(ohms) && ohms <= 0) {
          link(netOf(part.id, 'a'), netOf(part.id, 'b'), part.id);
        }
      } else if (part.kind === 'fuse') {
        link(netOf(part.id, 'a'), netOf(part.id, 'b'), part.id);
      } else if (part.kind === 'switch' || part.kind === 'button') {
        const isClosed = Boolean(part.params?.closed || part.params?.pressed);
        if (includeOpenSwitches || isClosed) {
          link(netOf(part.id, 'a'), netOf(part.id, 'b'), part.id);
        }
      }
    }
    return adj;
  }

  function reachableNets(startNet, adj) {
    /** @type {Map<string, string[]>} netId -> via partIds */
    const visited = new Map();
    if (!startNet) return visited;
    visited.set(startNet, []);
    const queue = [startNet];
    while (queue.length > 0) {
      const cur = queue.shift();
      const pathParts = visited.get(cur);
      const edges = adj.get(cur);
      if (!edges) continue;
      for (const e of edges) {
        if (!visited.has(e.toNet)) {
          visited.set(e.toNet, [...pathParts, e.partId]);
          queue.push(e.toNet);
        }
      }
    }
    return visited;
  }

  const hardZeroAdj = buildZeroOhmNeighbors(false);
  const switchZeroAdj = buildZeroOhmNeighbors(true);

  // ─── Check 1: Direct VCC-to-GND short circuit ───────────────────────────
  const reportedShorts = new Set();
  for (const [vccNet, vccEntries] of vccSourcesByNet.entries()) {
    const reached = reachableNets(vccNet, hardZeroAdj);
    for (const [reachedNet, viaParts] of reached.entries()) {
      const gndEntries = gndSourcesByNet.get(reachedNet);
      if (!gndEntries || gndEntries.length === 0) continue;
      const key = `${vccNet}->${reachedNet}`;
      if (reportedShorts.has(key)) continue;
      reportedShorts.add(key);

      const partIds = uniq([
        ...vccEntries.map(e => e.partId),
        ...viaParts,
        ...gndEntries.map(e => e.partId),
      ]);
      diagnostics.push({
        code: 'VCC_GND_SHORT',
        severity: 'error',
        partIds,
        message: `Direct short circuit between power (${vccEntries[0].label}) and ground (${gndEntries[0].label})${viaParts.length ? ` via ${viaParts.join(', ')}` : ` on net "${vccNet}"`}.`,
        hint: 'Remove the direct connection between power and ground or insert an appropriate load/resistor.',
      });
    }
  }

  // ─── Check 2: Conflicting output-to-output pin drive ────────────────────
  for (const net of nets) {
    if (!net || !Array.isArray(net.terminals)) continue;
    /** @type {Array<{ partId: string, desc: string, kind: 'ic' | 'mcu-pp' | 'vcc' | 'gnd', voltage?: number | null, driveHigh?: boolean }>} */
    const drivers = [];

    for (const t of net.terminals) {
      const part = partById.get(t.part);
      if (!part) continue;

      if (part.kind === 'mcu') {
        const ps = getPinState(pinStates, t.terminal);
        if (ps && ps.mode === 'pushpull') {
          drivers.push({
            partId: part.id,
            desc: `${part.id}.${t.terminal} (pushpull ${ps.driveHigh ? 'HIGH' : 'LOW'})`,
            kind: 'mcu-pp',
            driveHigh: Boolean(ps.driveHigh),
          });
        }
      } else if (isPushPullOutputTerminal(part, t.terminal)) {
        drivers.push({
          partId: part.id,
          desc: `${part.id}.${t.terminal} (${part.kind} output)`,
          kind: 'ic',
        });
      }
    }

    // Multiple active push-pull outputs on the same net
    if (drivers.length >= 2) {
      diagnostics.push({
        code: 'OUTPUT_CONFLICT',
        severity: 'error',
        partIds: uniq(drivers.map(d => d.partId)),
        message: `Conflicting output-to-output drive on net "${net.id}": ${drivers.map(d => d.desc).join(' and ')} are wired together.`,
        hint: 'Connect only one push-pull output per net, or use open-drain/tri-state outputs with proper bus arbitration.',
      });
    } else if (drivers.length === 1) {
      // Single push-pull driver fighting a supply rail directly
      const d = drivers[0];
      const vccHere = vccSourcesByNet.get(net.id);
      const gndHere = gndSourcesByNet.get(net.id);
      if (d.kind === 'mcu-pp' && d.driveHigh === false && vccHere && vccHere.length > 0) {
        diagnostics.push({
          code: 'OUTPUT_CONFLICT',
          severity: 'error',
          partIds: uniq([d.partId, ...vccHere.map(v => v.partId)]),
          message: `Conflicting drive on net "${net.id}": ${d.desc} is shorted directly to ${vccHere[0].label}.`,
          hint: 'Do not connect a push-pull GPIO output directly to a VCC power rail; insert a series resistor or configure the pin as input/open-drain.',
        });
      } else if (d.kind === 'mcu-pp' && d.driveHigh === true && gndHere && gndHere.length > 0) {
        diagnostics.push({
          code: 'OUTPUT_CONFLICT',
          severity: 'error',
          partIds: uniq([d.partId, ...gndHere.map(g => g.partId)]),
          message: `Conflicting drive on net "${net.id}": ${d.desc} is shorted directly to ${gndHere[0].label}.`,
          hint: 'Do not connect a push-pull GPIO output directly to GND; insert a series resistor or configure the pin as input.',
        });
      }
    }

    // Two supply rails of different voltages shorted on the same net (e.g. 5V and 3.3V)
    const vccEntries = vccSourcesByNet.get(net.id);
    if (vccEntries && vccEntries.length >= 2) {
      const finiteVolts = vccEntries.filter(v => Number.isFinite(v.voltage));
      if (finiteVolts.length >= 2) {
        const minV = Math.min(...finiteVolts.map(v => v.voltage));
        const maxV = Math.max(...finiteVolts.map(v => v.voltage));
        if (Math.abs(maxV - minV) > 1e-3) {
          diagnostics.push({
            code: 'OUTPUT_CONFLICT',
            severity: 'error',
            partIds: uniq(finiteVolts.map(v => v.partId)),
            message: `Conflicting power rails on net "${net.id}": ${finiteVolts.map(v => v.label).join(' and ')} have different voltages.`,
            hint: 'Keep power rails with different voltages on separate nets and use a level shifter between voltage domains.',
          });
        }
      }
    }
  }

  // ─── Check 3: LED without a series current-limiting resistor ────────────
  function describeStiffEndpoint(netId) {
    const reached = reachableNets(netId, switchZeroAdj);
    for (const [rNet, viaParts] of reached.entries()) {
      const vccList = vccSourcesByNet.get(rNet);
      if (vccList && vccList.length > 0) {
        return { kind: 'vcc', partIds: [vccList[0].partId, ...viaParts], label: vccList[0].label };
      }
      const gndList = gndSourcesByNet.get(rNet);
      if (gndList && gndList.length > 0) {
        return { kind: 'gnd', partIds: [gndList[0].partId, ...viaParts], label: gndList[0].label };
      }
      const net = netById.get(rNet);
      if (net && Array.isArray(net.terminals)) {
        for (const t of net.terminals) {
          const p = partById.get(t.part);
          if (!p) continue;
          if (p.kind === 'mcu') {
            return { kind: 'gpio', partIds: [p.id, ...viaParts], label: `GPIO "${p.id}.${t.terminal}"` };
          }
          if (isPushPullOutputTerminal(p, t.terminal)) {
            return { kind: 'output', partIds: [p.id, ...viaParts], label: `output "${p.id}.${t.terminal}"` };
          }
        }
      }
    }
    return null;
  }

  for (const part of parts) {
    if (!part) continue;
    if (part.kind === 'led') {
      const netA = netOf(part.id, 'anode');
      const netK = netOf(part.id, 'cathode');
      if (!netA || !netK || netA === netK) continue;

      const anodeEnd = describeStiffEndpoint(netA);
      const cathodeEnd = describeStiffEndpoint(netK);

      // Flag when anode reaches a stiff high/drive source (VCC, GPIO, push-pull output)
      // AND cathode reaches a stiff sink (GND, GPIO, push-pull output).
      const anodeCanDrive = anodeEnd && (anodeEnd.kind === 'vcc' || anodeEnd.kind === 'gpio' || anodeEnd.kind === 'output');
      const cathodeCanSink = cathodeEnd && (cathodeEnd.kind === 'gnd' || cathodeEnd.kind === 'gpio' || cathodeEnd.kind === 'output');
      if (anodeCanDrive && cathodeCanSink) {
        diagnostics.push({
          code: 'LED_NO_CURRENT_LIMIT',
          severity: 'error',
          partIds: uniq([part.id, ...anodeEnd.partIds, ...cathodeEnd.partIds]),
          message: `LED "${part.id}" is connected directly between ${anodeEnd.label} and ${cathodeEnd.label} without a series current-limiting resistor.`,
          hint: 'Insert a series current-limiting resistor (typically 220 Ω – 1 kΩ) in series with the LED.',
        });
      }
    }
  }

  // ─── Check 4: I2C bus (SDA/SCL) missing pull-up resistors to VCC ────────
  function hasPullupToVcc(i2cNetId) {
    for (const part of parts) {
      if (!part) continue;
      if (part.kind === 'resistor' || part.kind === 'potentiometer') {
        const ohms = Number(part.params?.ohms);
        if (Number.isFinite(ohms) && ohms <= 0) continue;
        const nA = netOf(part.id, 'a');
        const nB = netOf(part.id, 'b');
        let otherNet = null;
        if (nA === i2cNetId && nB && nB !== i2cNetId) otherNet = nB;
        else if (nB === i2cNetId && nA && nA !== i2cNetId) otherNet = nA;
        if (!otherNet) continue;

        const reached = reachableNets(otherNet, hardZeroAdj);
        for (const rNet of reached.keys()) {
          if (vccSourcesByNet.has(rNet)) return true;
        }
      }
    }
    return false;
  }

  for (const net of nets) {
    if (!net || !Array.isArray(net.terminals)) continue;
    let i2cLine = null;
    const busParts = [];
    for (const t of net.terminals) {
      const termStr = String(t.terminal || '');
      if (I2C_SDA_RE.test(termStr)) {
        i2cLine = i2cLine || 'SDA';
        busParts.push(t.part);
      } else if (I2C_SCL_RE.test(termStr)) {
        i2cLine = i2cLine || 'SCL';
        busParts.push(t.part);
      }
    }
    if (!i2cLine) continue;
    if (!hasPullupToVcc(net.id)) {
      diagnostics.push({
        code: 'I2C_MISSING_PULLUP',
        severity: 'warning',
        partIds: uniq(busParts),
        message: `I2C ${i2cLine} line on net "${net.id}" is missing a pull-up resistor to VCC.`,
        hint: `Connect a 4.7 kΩ (2.2 kΩ – 10 kΩ) pull-up resistor between ${i2cLine} (net "${net.id}") and VCC.`,
      });
    }
  }

  // ─── Check 5: Floating / unconnected power pins on active ICs ───────────
  for (const part of parts) {
    if (!part) continue;
    const powerPins = expectedPowerPinsFor(part);
    if (powerPins.length === 0) continue;

    const missingPins = [];
    for (const pin of powerPins) {
      const netId = netOf(part.id, pin);
      if (!netId) {
        missingPins.push(pin);
        continue;
      }
      const net = netById.get(netId);
      const count = Array.isArray(net?.terminals) ? net.terminals.length : 0;
      if (count <= 1) {
        missingPins.push(pin);
      }
    }

    if (missingPins.length > 0) {
      diagnostics.push({
        code: 'FLOATING_POWER_PIN',
        severity: 'error',
        partIds: [part.id],
        message: `Active IC "${part.id}" (${part.kind}) has unconnected power pin(s): ${missingPins.join(', ')}.`,
        hint: 'Wire every VCC/VDD pin to a powered supply rail and every GND/VSS pin to common ground.',
      });
    }
  }

  // ─── Check 6: Unpowered supply rails & Missing common GND reference ─────
  // 6a: Any net hosting consumer positive power pins (vcc/vdd/...) with no
  //     power source reachable through zero-ohm links.
  const reportedUnpoweredNets = new Set();
  for (const net of nets) {
    if (!net || !Array.isArray(net.terminals)) continue;
    const consumers = [];
    for (const t of net.terminals) {
      const p = partById.get(t.part);
      if (!p || SUPPLY_ONLY_KINDS.has(p.kind) || REGULATOR_KINDS.has(p.kind)) continue;
      if (isPositivePowerPin(t.terminal)) {
        consumers.push(p.id);
      }
    }
    if (consumers.length === 0) continue;

    const reached = reachableNets(net.id, switchZeroAdj);
    let hasPowerSource = false;
    for (const rNet of reached.keys()) {
      if (vccSourcesByNet.has(rNet)) {
        hasPowerSource = true;
        break;
      }
    }
    if (!hasPowerSource && !reportedUnpoweredNets.has(net.id)) {
      reportedUnpoweredNets.add(net.id);
      diagnostics.push({
        code: 'UNPOWERED_RAIL',
        severity: 'error',
        partIds: uniq(consumers),
        message: `Supply rail on net "${net.id}" powers ${uniq(consumers).join(', ')} but has no power source (VCC, battery, voltage source, or regulator).`,
        hint: 'Connect a VCC rail, battery, voltage source, or voltage regulator output to this supply net.',
      });
    }
  }

  // 6b: Missing common GND reference between MCU and peripherals (or entire circuit)
  const mcus = parts.filter(p => p && p.kind === 'mcu');
  const hasAnyGndSource = gndSourcesByNet.size > 0;
  const hasAnyVccSource = vccSourcesByNet.size > 0;

  if (hasAnyVccSource && !hasAnyGndSource && parts.length > 1) {
    diagnostics.push({
      code: 'MISSING_COMMON_GND',
      severity: 'error',
      partIds: uniq(parts.filter(p => !SUPPLY_ONLY_KINDS.has(p.kind)).map(p => p.id)),
      message: 'Circuit has a power source but no GND reference.',
      hint: 'Add a GND symbol and connect the ground pins of the power supply, MCU, and peripherals to it.',
    });
  } else if (mcus.length > 0) {
    // Determine the MCU's ground net(s) if it declares an explicit gnd/vss pin.
    const mcuExplicitGndNets = new Set();
    for (const mcu of mcus) {
      for (const term of mcu.terminals || []) {
        if (isGroundPowerPin(term)) {
          const n = netOf(mcu.id, term);
          if (n) mcuExplicitGndNets.add(n);
        }
      }
    }

    for (const part of parts) {
      if (!part || part.kind === 'mcu' || SUPPLY_ONLY_KINDS.has(part.kind) || PASSIVE_KINDS.has(part.kind)) continue;
      for (const term of part.terminals || []) {
        if (!isGroundPowerPin(term)) continue;
        const periphGndNet = netOf(part.id, term);
        if (!periphGndNet) continue; // Already caught by FLOATING_POWER_PIN

        // Check if this peripheral's GND net connects to a GND source or the MCU's GND net
        const reached = reachableNets(periphGndNet, hardZeroAdj);
        let sharesCommonGnd = false;
        for (const rNet of reached.keys()) {
          if (mcuExplicitGndNets.size > 0) {
            // If MCU has an explicit GND pin, peripheral must either be on the same net
            // OR both must be tied to explicit GND symbols (which share reference 0 V).
            if (mcuExplicitGndNets.has(rNet)) {
              sharesCommonGnd = true;
              break;
            }
            const mcuHasExplicitGndSymbol = [...mcuExplicitGndNets].some(mn => explicitGndSymbolNets.has(mn));
            if (mcuHasExplicitGndSymbol && explicitGndSymbolNets.has(rNet)) {
              sharesCommonGnd = true;
              break;
            }
          } else if (gndSourcesByNet.has(rNet)) {
            sharesCommonGnd = true;
            break;
          }
        }

        if (!sharesCommonGnd) {
          diagnostics.push({
            code: 'MISSING_COMMON_GND',
            severity: 'error',
            partIds: uniq([mcus[0].id, part.id]),
            message: `Peripheral "${part.id}" (${part.kind}) ground pin "${term}" on net "${periphGndNet}" does not share a common GND reference with MCU "${mcus[0].id}".`,
            hint: 'Tie the GND pin of the peripheral and the MCU/power supply together to a common GND net.',
          });
        }
      }
    }
  }

  return diagnostics;
}

/**
 * Summarize a preflight diagnostics array into counts and an overall `ok` flag.
 *
 * @param {PreflightDiagnostic[]} diagnostics
 */
export function summarizePreflight(diagnostics) {
  const list = Array.isArray(diagnostics) ? diagnostics : [];
  let errorCount = 0;
  let warningCount = 0;
  let infoCount = 0;
  for (const d of list) {
    if (d.severity === 'error') errorCount++;
    else if (d.severity === 'warning') warningCount++;
    else infoCount++;
  }
  return {
    ok: errorCount === 0,
    errorCount,
    warningCount,
    infoCount,
    diagnostics: list,
  };
}
