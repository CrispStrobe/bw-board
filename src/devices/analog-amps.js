/**
 * LM358/LM324/LM741 op-amps + LM3915 dot/bar display driver — the analog pair
 * behind every cheap VU meter, clean-room from the TI datasheets.
 *
 * LM358/LM324 (2026-11-23): the settle-loop "aiming" controller that lived
 * here (a damped step, then a secant on the input error, re-aimed after every
 * solve) is gone. It had no time constants at all — its speed was a count of
 * solve events — and because it reported a change on every move, an
 * audio-rate gain stage forced the adaptive integrator to restart at the
 * step floor on every step. The electrical model is now a Newton-solved
 * macromodel with a real pole, slew limit, swing window and current-limited
 * output stage; see ../ground-sensing-opamp.js for the derivation and card.
 * The precision single/multi op-amps below keep their own tick controllers.
 *
 * LM3915: ten comparators on a 3 dB/step log ladder (datasheet's
 * defining feature — the equal-loudness VU law), reference from
 * params.fullScale (default 1.25, the internal reference), outputs
 * active-LOW current sinks (LEDs hang from VCC), MODE pin high = bar,
 * low/open = dot. state.level 0-10 for the artwork.
 *
 * @module
 */

import { registerDevice, DMath } from '../devices.js';
import { GROUND_SENSING_OPAMP_CARD, STAGE_KIND, STAGE_TERMINALS, STAGE_RESIDUAL_OHMS,
    evaluateStage, groundSensingBias, polePin, GROUND_SENSING_OPAMPS } from '../ground-sensing-opamp.js';
import { LM386_CARD, LM386_TERMINALS, LM386_STAGE_KIND, LM386_STAGE_TERMINALS, LM386_RESIDUAL_OHMS,
    LM386_POLE_PIN, LM386_POLE_CHANNEL, lm386PoleClamped, evaluateLm386Stage } from '../lm386.js';
import {LM741_CARD, lm741LinearParameters, assertLm741LinearTopology, assertLm741LinearSolution,
    lm741BiasSupply, lm741BiasSupplyTerminalCurrents, assertLm741BiasSupplyConditions} from '../lm741-linear-pole.js';

const R_SINK = 50;
const R_OFF = 1e9;
// Input pins draw nothing here, on purpose. These models used to declare
// `ctx.conductance(pin, null, 1 / R_INPUT)` with R_INPUT = 1e6 — a call that
// names no second terminal, which stampTwoTerminal's air-leg guard declines,
// so it never stamped. 1 MOhm is not a CMOS input either (a 74HC draws 1 uA
// max). The ideal high-Z input IS the model, and GMIN keeps every pin a real
// node. See spec-updates/ideal-high-z-inputs.md.
// Secant guards for the precision op-amp controllers below. BETA_MIN is
// the smallest feedback attenuation the secant is allowed to divide by:
// below it the loop is open (or positive) and the march to a rail is the
// honest answer.
const BETA_MIN = 1e-4;
const U_TOL = 1e-9;         // volts of output movement below which nothing changed

// A single dynamic controller serves the physical single op-amps below;
// every electrical number remains a part fact in its own immutable card.
// Keeping LM741's prior values in the card is intentional: the extraction is
// a refactor, not permission to alter an already shipped device.
const PRECISION_OP_AMPS = Object.freeze({
    lm741: LM741_CARD, // TI SNOSC25D nominal card; legacy numbers unchanged.
    // Analog Devices LT1001 data sheet, electrical characteristics at
    // VS=+/-15 V.  This is a bounded behavioural card, not ADI's transistor
    // macromodel: the static limits and dominant-pole/slew response are kept;
    // noise, drift and trim-network dynamics are named outside the model.
    lt1001: Object.freeze({
        a0: 5e6,                // 5,000 V/mV typical large-signal gain
        gbwHz: 0.8e6,           // 0.8 MHz typical gain-bandwidth product
        slewVPerUs: 0.25,       // 0.25 V/us typical
        inputR: 50e6,           // differential input resistance, typical
        rOut: 150,              // bounded loaded swing at +/-15 V, 2 kOhm
        tickNs: 300n,
        settledV: 1e-7,
        minSupply: 6,
        commonHeadroom: 2,
        outputHeadroom: 1.5,
        defaultOffsetV: 5e-6,   // typical room-temperature offset
    }),
    // Analog Devices LT1006 data sheet, S8 commercial part at 5 V. Unlike
    // the dual-supply precision cards, this part is explicitly asymmetric:
    // its inputs include the negative rail and its output sinks to within
    // millivolts of it, while both remain bounded away from the positive rail.
    // Pin 8 can trade supply current for speed; that external programming
    // network is physical but deliberately not simulated by this card.
    lt1006: Object.freeze({
        a0: 2e6,                // LT1006C typical large-signal gain at 5 V
        gbwHz: 0.7e6,           // bounded 5 V unity-gain crossover from G20/G21
        slewVPerUs: 0.4,        // room-temperature typical
        inputR: 300e6,          // differential input resistance, typical
        rOut: 100,              // conservative loaded single-supply swing
        tickNs: 300n,
        settledV: 1e-7,
        minSupply: 2.7,
        commonLowHeadroom: 0,   // guaranteed input range includes V-
        commonHighHeadroom: 1.5,
        outputLowHeadroom: 0.015,
        outputHighHeadroom: 1.0,
        defaultOffsetV: 80e-6,  // S8 at 5 V, room-temperature maximum
        terminals: ['offset_1', 'inn', 'inp', 'vneg', 'offset_5', 'out', 'vpos', 'iset'],
        pin8Role: 'supply-current-set',
    }),
    // Analog Devices OP07 Rev. G, OP07C typicals at VS=+/-15 V. This keeps
    // the public electrical limits that matter to a circuit while declining
    // to impersonate the vendor transistor macromodel: noise, temperature
    // drift, bias current and the external trim network remain outside scope.
    op07: Object.freeze({
        a0: 400000,             // 400 V/mV typical large-signal gain
        gbwHz: 0.6e6,           // 0.6 MHz typical gain-bandwidth product
        slewVPerUs: 0.3,        // 0.3 V/us typical
        inputR: 33e6,           // differential input resistance, typical
        rOut: 60,               // open-loop output resistance, typical
        tickNs: 300n,
        settledV: 1e-7,
        minSupply: 6,           // specified down to +/-3 V
        commonHeadroom: 2,      // guaranteed +/-13 V at +/-15 V supplies
        outputHeadroom: 2,      // loaded swing stays inside the +/-12 V floor
        defaultOffsetV: 60e-6,  // OP07C room-temperature typical
    }),
    // Analog Devices OP27 Rev. H typicals at VS=+/-15 V. The data sheet does
    // not specify differential input resistance, so unlike the older cards we
    // leave that path high-Z instead of misusing its 3 GOhm common-mode value.
    op27: Object.freeze({
        a0: 1.8e6,              // 1,800 V/mV typical large-signal gain
        gbwHz: 8e6,             // 8 MHz typical gain-bandwidth product
        slewVPerUs: 2.8,        // 2.8 V/us typical
        inputR: null,
        rOut: 70,               // 70 ohm typical open-loop output resistance
        tickNs: 25n,
        settledV: 1e-8,
        minSupply: 8,           // characterized down to +/-4 V
        commonHeadroom: 4,      // guaranteed +/-11 V at +/-15 V supplies
        outputHeadroom: 2,      // with 70 ohm Rout, retains 600-ohm loaded swing
        defaultOffsetV: 10e-6,  // front-page room-temperature typical
    }),
    // Analog Devices LT1007/LT1037 data sheet typicals at VS=+/-15 V. The
    // specified 5 GOhm figure is common-mode input resistance, not authority
    // for a differential resistor, so the two inputs remain honestly high-Z.
    // Noise, drift, bias current and the external offset-trim network remain
    // outside this bounded circuit model.
    lt1007: Object.freeze({
        a0: 20e6,
        gbwHz: 8e6,
        slewVPerUs: 2.5,
        inputR: null,
        rOut: 70,
        tickNs: 25n,
        settledV: 1e-8,
        minSupply: 8,
        commonHeadroom: 2.5,
        outputHeadroom: 1,
        defaultOffsetV: 10e-6,
        terminals: ['offset_1', 'inn', 'inp', 'vneg', 'nc', 'out', 'vpos', 'offset_8'],
    }),
    // Analog Devices AD711 Rev. E J-grade typicals at VS=+/-15 V. Unlike
    // several bipolar precision cards, this data sheet explicitly specifies
    // differential input impedance, so the bounded model retains its 3 TOhm
    // resistive term while leaving the parallel 5.5 pF, bias/noise/drift and
    // external offset-trim network outside this slice.
    ad711: Object.freeze({
        a0: 400000,             // 400 V/mV typical open-loop gain
        gbwHz: 4e6,             // 4 MHz typical small-signal bandwidth
        slewVPerUs: 20,         // 20 V/us typical large-signal slew
        inputR: 3e12,           // differential input impedance, typical
        rOut: 0.01,             // low-frequency unity-gain output impedance
        tickNs: 25n,
        settledV: 1e-7,
        minSupply: 9,           // operating range begins at +/-4.5 V
        commonLowHeadroom: 3.5, // typical -11.5 V at a -15 V rail
        commonHighHeadroom: 0.5,// typical +14.5 V at a +15 V rail
        outputLowHeadroom: 1.9, // typical -13.1 V with the loaded table case
        outputHighHeadroom: 1.2,// typical +13.8 V with the loaded table case
        defaultOffsetV: 0.3e-3, // J-grade room-temperature typical
        terminals: ['offset_1', 'inn', 'inp', 'vneg', 'offset_5', 'out', 'vpos', 'nc'],
    }),
});

// TI SLOS039D, LT1014 at 5 V unless noted. This is the physical quad package,
// not four unrelated single-amplifier aliases: all four channels share the
// same vpos/vneg rails and one device state. The bounded card retains the
// circuit-relevant finite gain, differential input resistance, output swing,
// offset and large-signal slew while leaving noise, bias-current and thermal
// coupling outside the model.
const LT1014_SPEC = Object.freeze({
    a0: 1e6,                 // typical 5 V large-signal gain, 1 V/uV
    gbwHz: 0.8e6,            // dominant-pole class shared with LT1013/1014
    slewVPerUs: 0.4,         // typical at +/-15 V
    inputR: 300e6,           // typical differential input resistance
    rOut: 100,               // bounded loaded single-supply output
    tickNs: 300n,
    settledV: 1e-7,
    minSupply: 4,
    commonLowHeadroom: 0,
    commonHighHeadroom: 1.5,
    outputLowHeadroom: 0.015,
    outputHighHeadroom: 1.0,
    defaultOffsetV: 90e-6,   // typical at 5 V
    terminals: ['inp', 'inn', 'vpos', 'vneg', 'out'],
});

// Analog Devices ADTL082/ADTL084 Rev. B at +/-15 V. The physical ADTL082 is
// one dual, shared-rail device; its JFET inputs are represented by the
// specified 1 TOhm input impedance rather than by the bipolar cards' lower
// differential resistances. This bounded card retains DC gain/ranges and the
// dominant bandwidth/slew behavior, while noise, distortion, bias-current
// drift and the proprietary transistor macromodel remain outside scope.
const ADTL082_SPEC = Object.freeze({
    a0: 200000,              // 200 V/mV typical large-signal gain
    gbwHz: 5e6,              // 5 MHz typical gain-bandwidth product
    slewVPerUs: 20,          // typical large-signal slew rate
    inputR: 1e12,            // typical input impedance
    rOut: 600,               // retains the guaranteed +/-10 V into 2 kOhm
    tickNs: 25n,
    settledV: 1e-7,
    minSupply: 10,           // specified from +/-5 V through +/-15 V
    commonLowHeadroom: 4,    // -11 V minimum at a -15 V rail
    commonHighHeadroom: 0,   // common-mode maximum includes +15 V
    outputLowHeadroom: 2,
    outputHighHeadroom: 2,
    defaultOffsetV: 1.5e-3,  // A-grade room-temperature typical
    terminals: ['inp', 'inn', 'vpos', 'vneg', 'out'],
});

// Analog Devices LT1678/LT1679 at +/-15 V. The physical LT1678 is one
// shared-rail dual in the production S8 package. The proprietary LTspice
// subcircuit remains a downstream source-model blocker: this card deliberately
// bounds the public DC, dominant-pole and slew behavior, not transistor-level
// noise, distortion, bias, drift, CMRR/PSRR or package parasitics. The data
// sheet's 2 GOhm figure is common-mode resistance, so it is not stamped as a
// made-up differential conductance.
const LT1678_SPEC = Object.freeze({
    a0: 7e6,                 // 7 V/uV typical large-signal gain, RL=10 kOhm
    gbwHz: 20e6,             // 20 MHz typical gain-bandwidth product
    slewVPerUs: 6,           // typical large-signal slew rate
    inputR: null,            // 2 GOhm is specified as common-mode resistance
    rOut: 100,               // typical open-loop output resistance
    tickNs: 10n,
    settledV: 1e-8,
    minSupply: 3.1,          // guaranteed operating span over temperature
    commonLowHeadroom: 1.7,  // guaranteed -13.3 V at a -15 V rail
    commonHighHeadroom: 1.0, // guaranteed +14 V at a +15 V rail
    outputLowHeadroom: 0.37, // typical 10 mA loaded rail-to-rail envelope
    outputHighHeadroom: 0.20,
    defaultOffsetV: 20e-6,   // typical at +/-15 V
    terminals: ['inp', 'inn', 'vpos', 'vneg', 'out'],
});

// Analog Devices OP777/OP727/OP747 Rev. D. The physical OP747 is one
// shared-rail quad in an R-14 SOIC or RU-14 TSSOP. This bounded card uses the
// +/-15 V typical large-signal gain and the guaranteed common-mode/output
// envelopes; input bias is specified but differential input resistance is not,
// so the inputs remain honestly high-Z rather than receiving an invented value.
const OP747_SPEC = Object.freeze({
    a0: 2.5e6,               // 2,500 V/mV typical large-signal gain at +/-15 V
    gbwHz: 0.7e6,            // 0.7 MHz gain-bandwidth product
    slewVPerUs: 0.2,         // specified large-signal slew rate
    inputR: null,            // no differential resistance specified
    rOut: 100,               // bounded rail-to-rail loaded output
    tickNs: 300n,
    settledV: 1e-8,
    minSupply: 3,            // +3 V single supply / +/-1.5 V dual supply
    commonLowHeadroom: 0,
    commonHighHeadroom: 1,   // 0..4 V at 5 V; -15..+14 V at +/-15 V
    outputLowHeadroom: 0.04, // plus rOut drop retains the 1 mA 140 mV limit
    outputHighHeadroom: 0.02,// plus rOut drop retains the 1 mA 120 mV limit
    defaultOffsetV: 30e-6,   // OP747 room-temperature typical
    terminals: ['inp', 'inn', 'vpos', 'vneg', 'out'],
});

// Analog Devices AD8541 Rev. H at 5 V. The physical card is the R-8 SOIC
// single amplifier; RJ-5 and KS-5 are different packages and must not inherit
// this pin identity. The public data sheet specifies input bias rather than a
// differential input resistance, so the inputs stay honestly high-Z. This
// bounded card retains the DC gain, rail envelopes, dominant bandwidth and
// slew behavior; noise, distortion, bias/drift, capacitive-load stability and
// the proprietary AD8541.lib transistor macromodel remain outside scope.
const AD8541_SPEC = Object.freeze({
    a0: 40000,               // 40 V/mV typical large-signal gain at 5 V
    gbwHz: 1e6,              // 1 MHz typical gain-bandwidth product
    slewVPerUs: 0.92,        // typical large-signal slew rate at 5 V
    inputR: null,            // no differential resistance is specified
    rOut: 100,               // bounded loaded rail-to-rail output
    tickNs: 200n,
    settledV: 1e-7,
    minSupply: 2.7,          // guaranteed 2.7 V to 5.5 V operation
    commonLowHeadroom: 0,    // rail-to-rail input common-mode range
    commonHighHeadroom: 0,
    outputLowHeadroom: 0.025,// plus rOut drop retains 125 mV at 1 mA
    outputHighHeadroom: 0.025,
    defaultOffsetV: 1e-3,    // room-temperature typical at 5 V
    terminals: ['nc_1', 'inn', 'inp', 'vneg', 'nc_5', 'out', 'vpos', 'nc_8'],
});

// Analog Devices AD8601/AD8602/AD8604 Rev. I at 5 V. The physical AD8602 is
// one shared-rail dual in either R-8 SOIC or RM-8 MSOP; this card names only
// the R-8 package identity while the separate logical card remains package
// neutral. Input bias is specified but differential resistance is not, so the
// inputs stay honestly high-Z. This bounded model retains DC gain, the stated
// rail envelopes, dominant bandwidth and slew behavior; noise, distortion,
// bias/drift and the external transistor macromodel remain outside scope.
const AD8602_SPEC = Object.freeze({
    a0: 80000,               // 80 V/mV typical large-signal gain at 5 V
    gbwHz: 8.4e6,            // 8.4 MHz typical gain-bandwidth product
    slewVPerUs: 6,           // typical large-signal slew rate at 5 V
    inputR: null,            // no differential resistance is specified
    rOut: 10,                // specified closed-loop output impedance at 1 MHz
    tickNs: 25n,
    settledV: 1e-8,
    minSupply: 2.7,          // specified 2.7 V to 5.5 V operation
    commonLowHeadroom: 0,    // rail-to-rail input common-mode range
    commonHighHeadroom: 0,
    outputLowHeadroom: 0.020,// plus rOut drop retains 30 mV at 1 mA
    outputHighHeadroom: 0.065,// plus rOut drop retains 4.925 V at 1 mA
    defaultOffsetV: 80e-6,   // A-grade room-temperature typical
    terminals: ['inp', 'inn', 'vpos', 'vneg', 'out'],
});

// Analog Devices ADA4522-1/2/4 Rev. I. The physical identity here is the
// single R-8 SOIC; the separate five-terminal card is package-neutral because
// the official source symbol cannot distinguish R-8 from RM-8. These fixed
// envelopes are conservative across the documented 4.5 V to 55 V range.
// Zero-drift chopping, noise, EMI rejection, distortion, capacitance and the
// external transistor macro-model remain outside this bounded card.
const ADA4522_1_SPEC = Object.freeze({
    a0: 1778279,             // 125 dB minimum large-signal gain over temperature
    gbwHz: 2.7e6,            // specified gain-bandwidth product
    slewVPerUs: 0.8,         // slowest stated edge (55 V falling slew)
    inputR: 30000,           // specified differential input resistance
    rOut: 4,                 // specified closed-loop output impedance at 1 MHz
    tickNs: 50n,
    settledV: 1e-9,
    minSupply: 4.5,          // specified 4.5 V to 55 V operation
    commonLowHeadroom: 0,    // input includes the negative rail
    commonHighHeadroom: 1.5, // 0..VSY-1.5 V at 5/30/55 V
    outputLowHeadroom: 0.35, // worst over-temperature rail clearance at 55 V
    outputHighHeadroom: 0.35,
    defaultOffsetV: 10e-6,   // worst over-temperature offset at 55 V
    terminals: ['nic_1', 'inn', 'inp', 'vneg', 'nic_5', 'out', 'vpos', 'nic_8'],
});

// LM358/LM324: the electrical model is the solver-side macromodel in
// ../ground-sensing-opamp.js (hidden pole net + capacitor + Newton-solved
// stage, added by BoardImpl through expandGroundSensingOpAmps). The package
// device below is what the user drew: it carries no drive and never asks for
// a re-solve — it reports supply/common-mode state and maps the stage
// currents back onto its own leads for the instruments.

/** Volts inside the swing window within which a pole counts as clamped. */
const POLE_CLAMP_BAND = 1e-3;

function registerGroundSensingOpAmp({ kind, channels, legacyUnwiredFiveVoltSupply }) {
    const C = GROUND_SENSING_OPAMP_CARD;
    const channelTerminals = channels.flatMap(ch => [`${ch}_pos`, `${ch}_neg`, `${ch}_out`]);
    const supplyOf = (read) => {
        const rawVcc = read('vcc');
        const vcc = legacyUnwiredFiveVoltSupply && !rawVcc ? 5.0 : rawVcc;
        return { vcc, gnd: read('gnd') || 0, fixed: legacyUnwiredFiveVoltSupply && !rawVcc };
    };
    registerDevice(kind, {
        terminals: ['vcc', 'gnd', ...channelTerminals],
        // update() publishes status (supply, common-mode range, which pole is
        // on its swing clamp) and never changes the circuit, so there is no
        // instant inside a step for the board to localize.
        eventLocalization: false,

        init() {
            return {
                drives: {},
                powered: false,
                inputCommonMode: Object.fromEntries(channels.map(ch => [ch, 'unknown'])),
                poleClamped: Object.fromEntries(channels.map(ch => [ch, false])),
            };
        },

        update(part, state, read) {
            const { vcc, gnd } = supplyOf(read);
            const powered = Number.isFinite(vcc) && Number.isFinite(gnd) && vcc - gnd >= C.minSupply;
            state.powered = powered;
            if (!state.inputCommonMode) state.inputCommonMode = {};
            if (!state.poleClamped) state.poleClamped = {};
            // A pole resting on its swing clamp is a 0.1 ns mode; the solver
            // integrates its hidden capacitor with backward Euler while it is
            // there (ground-sensing-opamp.js, POLE INTEGRATION).
            const lo = gnd + C.outLowHeadroom;
            const hi = Math.max(lo, vcc - C.outHighHeadroom);
            for (const ch of channels) {
                const pole = read(polePin(ch));
                state.poleClamped[ch] = pole !== 0
                    && (pole > hi - POLE_CLAMP_BAND || pole < lo + POLE_CLAMP_BAND);
            }
            const inputHi = vcc - C.inputHighHeadroom;
            for (const ch of channels) {
                if (!powered) { state.inputCommonMode[ch] = 'unpowered'; continue; }
                // Outside the characterised common-mode range the real devices
                // do not promise linear accuracy; we publish that, and do not
                // invent phase reversal or precision.
                const common = (read(`${ch}_pos`) + read(`${ch}_neg`)) / 2;
                state.inputCommonMode[ch] = common < gnd ? 'below'
                    : common > inputHi ? 'above' : 'valid';
            }
            // The output is solved inside the network; nothing to re-solve.
            return false;
        },

        branchCurrents(part, _state, read) {
            const { vcc, gnd, fixed } = supplyOf(read);
            const out = new Map([['vcc', 0], ['gnd', 0]]);
            for (const ch of channels) {
                const pole = read(polePin(ch));
                // An expanded channel's pole is clamped at or above GND + 5 mV;
                // an unexpanded one (output unwired) has no pole net and reads 0.
                if (pole === 0) continue;
                const { currents, iBias } = evaluateStage({
                    inp: read(`${ch}_pos`), inn: read(`${ch}_neg`), pole,
                    out: read(`${ch}_out`), vcc, gnd,
                }, 1, fixed ? 5.0 : null, groundSensingBias(part.params));
                // Package leads: the pole loop closes through GND inside the
                // die, so only the output current reaches the rails — sourced
                // from VCC (or the implicit legacy supply), sunk to GND — plus
                // the input bias currents, out of the inputs and drawn from VCC.
                const iOut = currents.get('out');
                const src = fixed ? 0 : -currents.get('vcc') - iBias;
                const snk = fixed ? Math.min(iOut, 0) : iOut - src;
                out.set(`${ch}_out`, iOut);
                out.set(`${ch}_pos`, currents.get('inp') ?? 0);
                out.set(`${ch}_neg`, currents.get('inn') ?? 0);
                out.set('vcc', out.get('vcc') - src - (fixed ? 0 : iBias));
                out.set('gnd', out.get('gnd') - snk + (fixed ? -iBias : 0));
            }
            return out;
        },
    });
}

// LM386 audio power amplifier: the electrical model is the solver-side
// macromodel in ../lm386.js (hidden gain/bias network, pole and a Newton-
// solved stage, added by BoardImpl through expandLm386). The package device
// is what the user drew: no drive, never a re-solve; it reports whether it is
// powered and maps the output and supply currents onto its own leads.
const LM386_VT = 0.02585; // the RF front end's thermal voltage (src/rf-bands.js VT)

function registerLm386() {
    const C = LM386_CARD;
    registerDevice('lm386', {
        terminals: [...LM386_TERMINALS],
        // update() publishes status only (supply, pole on its clamp) and never
        // changes the circuit: nothing inside a step to localize.
        eventLocalization: false,
        init() { return { drives: {}, powered: false, poleClamped: { [LM386_POLE_CHANNEL]: false } }; },
        update(part, state, read) {
            const vg = read('gnd') || 0;
            const supply = read('vs') - vg;
            state.powered = Number.isFinite(supply) && supply >= C.minSupply;
            // The solver integrates the hidden pole capacitor with backward
            // Euler while the pole rests on its clamp (src/lm386.js).
            if (!state.poleClamped) state.poleClamped = {};
            state.poleClamped[LM386_POLE_CHANNEL] = lm386PoleClamped(read(LM386_POLE_PIN), read('vs'), vg);
            return false;
        },
        branchCurrents(part, _state, read) {
            const out = new Map();
            const vg = read('gnd') || 0;
            out.set('inp', -(read('inp') - vg) / C.rIn);
            out.set('inn', -(read('inn') - vg) / C.rIn);
            const pole = read(LM386_POLE_PIN);
            if (!pole) return out;     // not expanded (no supply): no currents
            const v = { inp: read('inp'), inn: read('inn'), e1: read('inp'), x: read('inn'),
                pole, vout: read('vout'), vs: read('vs'), gnd: vg };
            const { iOut, iSupply } = evaluateLm386Stage(v, 1);
            // Bias network VS -> BYPASS -> X and the feedback resistor ride on
            // the leads they are wired to; the package reports output and
            // supply, the input resistance, and GND as the balance.
            const iBias = (read('vs') - read('bypass')) / C.rF;
            out.set('vout', iOut);
            out.set('vs', -(iSupply + iBias));
            out.set('gnd', -([...out.values()].reduce((a, b) => a + b, 0)));
            return out;
        },
    });
    registerDevice(LM386_STAGE_KIND, {
        terminals: [...LM386_STAGE_TERMINALS],
        init() { return { drives: {} }; },
        stamp(ctx, part) {
            // RF at an input: the follower's junction rectifies it and the
            // stage sees that input lower by Vt·ln I0 (src/radio.js).
            const rf = part?.rfInputs;
            const shift = (det) => {
                if (!det) return 0;
                const L = det.radio.junctionDrive(det.index, ctx.tSeconds ?? 0)?.[0]?.L ?? 0;
                return L > 0 ? LM386_VT * L : 0;
            };
            const dP = shift(rf?.inp), dN = shift(rf?.inn);
            ctx.nonlinearCurrents('lm386', (read, scale) => {
                const v = { inp: read('inp') - dP, inn: read('inn') - dN, e1: read('e1'), x: read('x'),
                    pole: read('pole'), vout: read('vout'), vs: read('vs'), gnd: read('gnd') };
                const { currents, jacobian } = evaluateLm386Stage(v, scale);
                return { region: 'smooth', currents, jacobian, residualOhms: LM386_RESIDUAL_OHMS };
            });
        },
    });
}

function registerPrecisionOpAmp(kind, specOrResolver, terminalsOverride = null) {
    const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
    const resolveSpec = typeof specOrResolver === 'function'
        ? specOrResolver : () => specOrResolver;
    const initialState = (part) => {
        const spec = resolveSpec(part);
        const linear = lm741LinearParameters(part);
        return {
            drives: { out: linear ? null : { vTh: 0, rTh: R_OFF } },
            ...(linear ? {transientModel: 'linear-pole'} : {}),
            _spec: spec,
            powered: false,
            inputCommonMode: 'unknown',
            offsetNull: 'unmodeled',
            inputOffsetV: Number.isFinite(part.params?.inputOffsetV)
                ? Number(part.params.inputOffsetV) : spec.defaultOffsetV,
            _prev: null,
            _beta: null,
            _lastUpdateNs: null,
            _wakeNs: null,
            _currentLimitSign: null,
            ...(spec.pin8Role === 'supply-current-set'
                ? { supplyCurrentSet: 'unmodeled' } : {}),
        };
    };
    registerDevice(kind, {
        // The LT1001 and LM741 share the industry-standard PDIP-8 top view:
        // 1 null, 2 -, 3 +, 4 V-, 5 null, 6 output, 7 V+, 8 NC. Null pins
        // remain present and high-Z; trim dynamics are explicitly unmodelled.
        terminals: terminalsOverride
            || (typeof specOrResolver === 'function' ? null : specOrResolver.terminals)
            || ['offset_1', 'inn', 'inp', 'vneg', 'offset_5', 'out', 'vpos', 'nc'],

        init(part) { return initialState(part); },

        // A board reset is a new run from rest at t = 0. The controller's
        // history (_lastUpdateNs, _wakeNs, the secant sample and the present
        // drive) belongs to the old timeline: kept, `tNs <= _lastUpdateNs`
        // held the output frozen wherever it was until board time caught up
        // with the previous run. A designer that loaded a follower onto a
        // board restored at 1 ms and reset it before the first tick read
        // 0.9477 V instead of 1.001 V for the whole first millisecond.
        reset(part, state) {
            delete state.outputCurrentA;
            delete state.outputCurrentLimited;
            Object.assign(state, initialState(part));
        },

        stamp(ctx, part, state) {
            const spec = state._spec;
            const linear = lm741LinearParameters(part);
            if (Boolean(linear) !== (state.transientModel === 'linear-pole')
                || (linear && state.drives.out !== null)) {
                throw new Error(`LM741 ${part.id} linear-pole: initialized mode/drive authority changed`);
            }
            if (linear) assertLm741LinearTopology(part, ctx);
            const bias = lm741BiasSupply(part);
            if (bias) {
                // Opt-in nominal typical 25 C domain (see LM741_NOMINAL_25C):
                // constant currents out of each package lead; the rails are
                // admitted fixed ideal sources, so these never move a node.
                assertLm741BiasSupplyConditions(part, ctx);
                ctx.current('inp', -bias.inpA);
                ctx.current('inn', -bias.innA);
                ctx.current('vpos', -bias.quiescentA);
                ctx.current('vneg', bias.quiescentA + bias.inpA + bias.innA);
            }
            // This is differential input resistance. Stamping it between the
            // pins avoids inventing either input as ground.
            if (Number.isFinite(spec.inputR)) ctx.conductance('inp', 'inn', 1 / spec.inputR);
        },

        validateSolution(part, _state, read) {
            assertLm741LinearSolution(part, read);
        },

        branchCurrents(part, _state, read) {
            if (!lm741LinearParameters(part)) return new Map();
            // Map the solver-only output resistor back to the actual package
            // output lead. Supply quiescent/dynamic current is not modelled.
            const out = (read('__linear_pole')-read('out'))/LM741_CARD.rOut;
            const bias = lm741BiasSupply(part);
            if (!bias) return new Map([['out', out]]);
            // Opt-in domain: rails also carry the load current the hidden
            // lm741_rail_return element routes from V+ (source) or to V- (sink).
            return new Map([['out', out], ...lm741BiasSupplyTerminalCurrents(bias, out)]);
        },

        update(part, state, read, tNs) {
            const spec = state._spec;
            if (lm741LinearParameters(part)) {
                // The hidden MNA capacitor owns all time history. No drive,
                // controller feedback learning or scheduled wake is active.
                state.powered = true;
                state.inputCommonMode = 'valid';
                state._wakeNs = null;
                state._lastUpdateNs = tNs;
                return false;
            }
            const vpos = read('vpos');
            const vneg = read('vneg');
            const powered = Number.isFinite(vpos) && Number.isFinite(vneg)
                && vpos - vneg >= spec.minSupply;
            state.powered = powered;
            if (!powered) {
                state.inputCommonMode = 'unpowered';
                state._prev = null;
                state._beta = null;
                state._lastUpdateNs = tNs;
                state._wakeNs = null;
                state._currentLimitSign = null;
                const old = state.drives.out;
                if (old.vTh === vneg && old.rTh === R_OFF) return false;
                state.drives.out = { vTh: vneg, rTh: R_OFF };
                return true;
            }

            const commonLow = vneg + (spec.commonLowHeadroom ?? spec.commonHeadroom);
            const commonHigh = vpos - (spec.commonHighHeadroom ?? spec.commonHeadroom);
            const inp = read('inp');
            const inn = read('inn');
            state.inputCommonMode = (inp < commonLow || inn < commonLow) ? 'below'
                : (inp > commonHigh || inn > commonHigh) ? 'above' : 'valid';

            const low = vneg + (spec.outputLowHeadroom ?? spec.outputHeadroom);
            const high = vpos - (spec.outputHighHeadroom ?? spec.outputHeadroom);
            const out = read('out');
            const drive = state.drives.out.vTh;
            const residual = inp - inn + state.inputOffsetV - out / spec.a0;
            if (state._lastUpdateNs !== null && tNs <= state._lastUpdateNs) {
                // The board re-solves immediately after a drive changes and
                // calls us again at the SAME simulated instant.  That pass
                // must not overwrite the before-drive sample used to measure
                // feedback beta.  A changed input with an unchanged drive is
                // different: retain that sample and arm the next real tick.
                if (state._prev && Math.abs(drive - state._prev.u) <= U_TOL
                    && Math.abs(residual - state._prev.r) > spec.settledV) {
                    state._prev = { u: drive, r: residual };
                    state._lastUpdateNs = tNs;
                    state._wakeNs = tNs + spec.tickNs;
                }
                return false;
            }
            let beta = null;
            let target;
            const measuredSlope = state._prev && Math.abs(drive - state._prev.u) > U_TOL;
            if (measuredSlope) {
                beta = (state._prev.r - residual) / (drive - state._prev.u);
                if (spec.separateIntrinsicGainSlope) beta -= 1 / spec.a0;
            }
            if (Number.isFinite(beta) && beta > BETA_MIN) state._beta = beta;
            else beta = state._beta;
            if (Number.isFinite(beta) && beta > BETA_MIN) {
                target = drive + residual / beta;
            } else if (!measuredSlope) {
                // A quiescent zero-output follower has not yet supplied two
                // points from which to infer feedback.  Use one bounded
                // residual-sized probe; the next tick then distinguishes a
                // real feedback network from open/positive-loop operation.
                target = drive + residual;
            } else {
                target = drive + spec.a0 * residual;
            }
            target = clamp(target, low, high);
            state._prev = { u: drive, r: residual };

            if (state._lastUpdateNs === null) {
                state._lastUpdateNs = tNs;
                state._wakeNs = tNs + spec.tickNs;
                return false;
            }
            if (state._wakeNs && tNs < state._wakeNs) {
                return false;
            }

            const dtSec = Number(tNs - state._lastUpdateNs) / 1e9;
            const dtUs = dtSec * 1e6;
            const closedLoopBw = spec.separateIntrinsicGainSlope
                ? spec.gbwHz * Math.min(1, Math.max(1 / spec.a0,
                    Number.isFinite(beta) && beta > BETA_MIN ? beta + 1 / spec.a0 : 1 / spec.a0))
                : (Number.isFinite(beta) && beta > BETA_MIN
                    ? spec.gbwHz * Math.min(1, beta) : spec.gbwHz);
            const alpha = 1 - DMath.exp(-2 * Math.PI * closedLoopBw * dtSec);
            const bandwidthStep = (target - drive) * alpha;
            const slewStep = spec.slewVPerUs * dtUs;
            const delta = clamp(bandwidthStep, -slewStep, slewStep);
            const next = clamp(drive + delta, low, high);
            let limitedNext = next;
            const presentROut = state.drives.out.rTh;
            const outputCurrent = (drive - out) / presentROut;
            if (spec.enforceOutputCurrentLimit) {
                state.outputCurrentA = outputCurrent;
                state.outputCurrentLimited = false;
                if (Math.abs(outputCurrent) > spec.outputCurrentLimitA) {
                    state._currentLimitSign = Math.sign(outputCurrent);
                } else if (state._currentLimitSign
                    && Math.sign(target - out) !== state._currentLimitSign) {
                    state._currentLimitSign = null;
                }
            }
            let limitedROut = spec.rOut;
            if (state._currentLimitSign) {
                // A limited output is a voltage target behind enough dynamic
                // source resistance to make the requested source/sink current
                // equal Ilimit.  Deriving that resistance from (target-out)
                // works for a load referred to any voltage.  Inferring a load
                // as out/current would silently assume the other end is ground
                // and drives a biased load in the wrong direction.
                limitedROut = Math.max(spec.rOut,
                    Math.abs(next - out) / spec.outputCurrentLimitA);
                state.outputCurrentLimited = true;
            }
            state._lastUpdateNs = tNs;

            const settled = Math.abs(target - limitedNext) <= spec.settledV
                && Math.abs(residual) <= spec.settledV
                && Math.abs(limitedROut - presentROut) <= spec.settledV;
            state._wakeNs = settled ? null : tNs + spec.tickNs;
            if (Math.abs(limitedNext - drive) <= U_TOL
                && Math.abs(limitedROut - presentROut) <= spec.settledV) return false;
            state.drives.out = { vTh: limitedNext, rTh: limitedROut };
            return true;
        },
    });
}

// Analog Devices LTspice 26.0.2 ships Level 2 as the single-pole Level-1
// gain block plus slew, symmetric output-voltage and output-current limits.
// Its symbol defaults are Avol=1Meg, GBW=10Meg, Slew=10Meg V/s,
// Ilimit=25m, Rail=0 and Vos=0. Its Rin=500Meg feeds four 2*Rin rail-return
// resistors, making the effective differential input resistance 1 GOhm. The
// normalized `inputR` below is that electrical differential resistance, not
// the source subcircuit's intermediate parameter. The four noise parameters are
// deliberately absent here: admitting them without a circuit/noise-analysis
// path would turn authored physics into a silent no-op.
function universalOpAmp2Spec(part) {
    const params = part.params ?? {};
    const positive = (name, fallback) => {
        const value = params[name] ?? fallback;
        if (!Number.isFinite(value) || value <= 0) {
            throw new TypeError(`UniversalOpamp2 ${name} must be a positive finite number`);
        }
        return Number(value);
    };
    const nonnegative = (name, fallback) => {
        const value = params[name] ?? fallback;
        if (!Number.isFinite(value) || value < 0) {
            throw new TypeError(`UniversalOpamp2 ${name} must be a non-negative finite number`);
        }
        return Number(value);
    };
    const a0 = positive('a0', 1e6);
    const gbwHz = positive('gbwHz', 10e6);
    const slewVPerUs = positive('slewVPerUs', 10);
    const inputR = positive('inputR', 1e9);
    const outputCurrentLimitA = positive('outputCurrentLimitA', 0.025);
    const outputHeadroom = nonnegative('railHeadroomV', 0);
    const defaultOffsetV = params.inputOffsetV ?? 0;
    if (!Number.isFinite(defaultOffsetV)) {
        throw new TypeError('UniversalOpamp2 inputOffsetV must be a finite number');
    }
    const tickNumber = Math.max(10, Math.min(300,
        Math.floor(1e9 / (10 * gbwHz))));
    return Object.freeze({
        a0,
        gbwHz,
        slewVPerUs,
        inputR,
        outputCurrentLimitA,
        rOut: 1e-3,
        tickNs: BigInt(tickNumber),
        settledV: 1e-9,
        minSupply: Number.EPSILON,
        commonHeadroom: 0,
        outputHeadroom,
        defaultOffsetV: Number(defaultOffsetV),
        separateIntrinsicGainSlope: true,
        enforceOutputCurrentLimit: true,
    });
}

function registerPrecisionMultiOpAmp(kind, spec, channels, terminals) {
    const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
    const initialState = (part) => {
        const configured = part.params?.inputOffsetV;
        const offsets = channels.map((ch, index) => {
            const perChannel = part.params?.[`inputOffsetV${ch}`];
            if (Number.isFinite(perChannel)) return Number(perChannel);
            if (Array.isArray(configured) && Number.isFinite(configured[index])) {
                return Number(configured[index]);
            }
            return Number.isFinite(configured) ? Number(configured) : spec.defaultOffsetV;
        });
        return {
            drives: Object.fromEntries(channels.map(ch => [`${ch}_out`, { vTh: 0, rTh: R_OFF }])),
            powered: false,
            inputCommonMode: Object.fromEntries(channels.map(ch => [ch, 'unknown'])),
            inputOffsetV: Object.fromEntries(channels.map((ch, index) => [ch, offsets[index]])),
            _channels: Object.fromEntries(channels.map(ch => [ch, {
                prev: null, beta: null, lastUpdateNs: null, wakeNs: null,
            }])),
            _wakeNs: null,
        };
    };
    registerDevice(kind, {
        terminals,

        init(part) { return initialState(part); },

        // The single-channel controller's bug again, once per channel: a board
        // reset rewinds the clock to 0 while each channel's lastUpdateNs,
        // wakeNs and secant sample still belong to the old run, so
        // `tNs <= cs.lastUpdateNs` froze every output until board time caught
        // up. A reset starts every channel like a fresh board.
        reset(part, state) {
            Object.assign(state, initialState(part));
        },

        stamp(ctx) {
            if (!Number.isFinite(spec.inputR)) return;
            for (const ch of channels) {
                ctx.conductance(`${ch}_pos`, `${ch}_neg`, 1 / spec.inputR);
            }
        },

        update(part, state, read, tNs) {
            const vpos = read('vpos');
            const vneg = read('vneg');
            const powered = Number.isFinite(vpos) && Number.isFinite(vneg)
                && vpos - vneg >= spec.minSupply;
            state.powered = powered;
            let changed = false;
            if (!powered) {
                state._wakeNs = null;
                for (const ch of channels) {
                    state.inputCommonMode[ch] = 'unpowered';
                    state._channels[ch] = { prev: null, beta: null, lastUpdateNs: tNs, wakeNs: null };
                    const old = state.drives[`${ch}_out`];
                    if (old.vTh !== vneg || old.rTh !== R_OFF) {
                        state.drives[`${ch}_out`] = { vTh: vneg, rTh: R_OFF };
                        changed = true;
                    }
                }
                return changed;
            }

            const commonLow = vneg + spec.commonLowHeadroom;
            const commonHigh = vpos - spec.commonHighHeadroom;
            const low = vneg + spec.outputLowHeadroom;
            const high = vpos - spec.outputHighHeadroom;
            for (const ch of channels) {
                const cs = state._channels[ch];
                const inp = read(`${ch}_pos`);
                const inn = read(`${ch}_neg`);
                state.inputCommonMode[ch] = (inp < commonLow || inn < commonLow) ? 'below'
                    : (inp > commonHigh || inn > commonHigh) ? 'above' : 'valid';
                const drive = state.drives[`${ch}_out`].vTh;
                const out = read(`${ch}_out`);
                const residual = inp - inn + state.inputOffsetV[ch] - out / spec.a0;

                if (cs.lastUpdateNs !== null && tNs <= cs.lastUpdateNs) {
                    if (cs.prev && Math.abs(drive - cs.prev.u) <= U_TOL
                        && Math.abs(residual - cs.prev.r) > spec.settledV) {
                        cs.prev = { u: drive, r: residual };
                        cs.lastUpdateNs = tNs;
                        cs.wakeNs = tNs + spec.tickNs;
                    }
                    continue;
                }

                let beta = null;
                let target;
                const measuredSlope = cs.prev && Math.abs(drive - cs.prev.u) > U_TOL;
                if (measuredSlope) beta = (cs.prev.r - residual) / (drive - cs.prev.u);
                // A passive voltage-feedback fraction cannot exceed one.
                // Near a fully settled, high-gain loop both numerator and
                // denominator approach floating-point noise; accepting their
                // quotient as a new beta can freeze the next authored input
                // change behind an enormous bogus feedback factor.
                if (Number.isFinite(beta) && beta > BETA_MIN) {
                    // Unity feedback can measure infinitesimally above one as
                    // the residual and drive deltas approach machine noise.
                    // Clamp that passive estimate; discarding it falls back to
                    // open-loop slew and can strand an unloaded follower.
                    cs.beta = Math.min(1, beta);
                    beta = cs.beta;
                } else beta = cs.beta;
                if (Number.isFinite(beta) && beta > BETA_MIN) target = drive + residual / beta;
                else if (!measuredSlope) target = drive + residual;
                else target = drive + spec.a0 * residual;
                target = clamp(target, low, high);
                cs.prev = { u: drive, r: residual };

                if (cs.lastUpdateNs === null) {
                    cs.lastUpdateNs = tNs;
                    cs.wakeNs = tNs + spec.tickNs;
                    continue;
                }
                if (cs.wakeNs && tNs < cs.wakeNs) continue;

                const dtSec = Number(tNs - cs.lastUpdateNs) / 1e9;
                const dtUs = dtSec * 1e6;
                const closedLoopBw = Number.isFinite(beta) && beta > BETA_MIN
                    ? spec.gbwHz * Math.min(1, beta) : spec.gbwHz;
                const alpha = 1 - DMath.exp(-2 * Math.PI * closedLoopBw * dtSec);
                const bandwidthStep = (target - drive) * alpha;
                const slewStep = spec.slewVPerUs * dtUs;
                const delta = clamp(bandwidthStep, -slewStep, slewStep);
                const next = clamp(drive + delta, low, high);
                cs.lastUpdateNs = tNs;
                const settled = Math.abs(target - next) <= spec.settledV
                    && Math.abs(residual) <= spec.settledV;
                cs.wakeNs = settled ? null : tNs + spec.tickNs;
                if (Math.abs(next - drive) <= U_TOL) continue;
                state.drives[`${ch}_out`] = { vTh: next, rTh: spec.rOut };
                changed = true;
            }
            const wakes = channels.map(ch => state._channels[ch].wakeNs).filter(Boolean);
            state._wakeNs = wakes.length ? wakes.reduce((a, b) => a < b ? a : b) : null;
            return changed;
        },
    });
}

export function registerAnalogAmps() {
    // Preserve LM358's historical implicit 5 V fallback for old benches that
    // omitted its supply wire; LM324 is new and requires its real shared rails.
    for (const card of GROUND_SENSING_OPAMPS) registerGroundSensingOpAmp(card);
    // Solver-only per-channel stage added by expandGroundSensingOpAmps.
    registerDevice(STAGE_KIND, {
        terminals: [...STAGE_TERMINALS],
        init() { return { drives: {} }; },
        stamp(ctx, part) {
            const fixedVcc = part.params?.fixedVcc ?? null;
            const terms = fixedVcc === null ? STAGE_TERMINALS : STAGE_TERMINALS.filter(t => t !== 'vcc');
            ctx.nonlinearCurrents('ground-sensing-opamp', (read, scale) => {
                const v = Object.fromEntries(terms.map(t => [t, read(t)]));
                const { currents, jacobian } = evaluateStage(v, scale,
                    fixedVcc === null ? null : fixedVcc * scale, part.params?.bias ?? null);
                return { region: 'smooth', currents, jacobian, residualOhms: STAGE_RESIDUAL_OHMS };
            });
        },
    });
    registerLm386();
    registerPrecisionOpAmp('lm741', PRECISION_OP_AMPS.lm741);
    // Solver-only element added by expandLm741LinearPoles only when the opt-in
    // bias/supply domain is selected. It moves the hidden buffer's output
    // current from the reference net to V+ (sourcing) or V- (sinking); pole/out
    // are sense-only. The rails are admitted ideal sources, so no node moves.
    registerDevice('lm741_rail_return', {
        terminals: ['pole', 'out', 'vpos', 'vneg', 'ref'],
        init() { return {drives: {}}; },
        stamp(ctx, part) {
            const g = 1 / part.params.ohms;
            ctx.nonlinearCurrents('rail-return', (read) => {
                // Linear in voltages within each region: F_s(v) = s F(v/s).
                const amps = (read('pole') - read('out')) * g;
                const sourcing = amps >= 0;
                const slope = factor => new Map([['pole', factor * g], ['out', -factor * g]]);
                return {
                    region: sourcing ? 'source-from-vpos' : 'sink-to-vneg',
                    currents: new Map([['vpos', sourcing ? -amps : 0], ['vneg', sourcing ? 0 : -amps], ['ref', amps]]),
                    jacobian: new Map([['vpos', slope(sourcing ? -1 : 0)], ['vneg', slope(sourcing ? 0 : -1)], ['ref', slope(1)]]),
                    residualOhms: part.params.ohms,
                };
            });
        },
    });
    registerPrecisionOpAmp('ltspice_universal_opamp2', universalOpAmp2Spec,
        ['inp', 'inn', 'vpos', 'vneg', 'out']);
    registerPrecisionOpAmp('lt1001', PRECISION_OP_AMPS.lt1001);
    registerPrecisionOpAmp('lt1006', PRECISION_OP_AMPS.lt1006);
    registerPrecisionMultiOpAmp('lt1014', LT1014_SPEC, ['1', '2', '3', '4'], [
        '1_out', '1_neg', '1_pos', 'vpos', '2_pos', '2_neg', '2_out',
        '3_out', '3_neg', '3_pos', 'vneg', '4_pos', '4_neg', '4_out',
    ]);
    // LTspice's official LT1014 symbols describe one five-terminal functional
    // unit and provide no package/channel identity. This hidden logical card
    // lets an importer preserve that channel without inventing a whole
    // 14-pin package. It is never a palette/face identity, and callers must
    // retain the source-model substitution blocker.
    registerPrecisionOpAmp('lt1014_channel', LT1014_SPEC);
    registerPrecisionMultiOpAmp('adtl082', ADTL082_SPEC, ['1', '2'], [
        '1_out', '1_neg', '1_pos', 'vneg', '2_pos', '2_neg', '2_out', 'vpos',
    ]);
    // The official LTspice symbol is one five-terminal functional amplifier,
    // not the whole SOIC-8 dual. Importers retain this package-neutral card
    // together with the ADI.lib/ADTL082 substitution blocker.
    registerPrecisionOpAmp('adtl082_channel', ADTL082_SPEC);
    registerPrecisionMultiOpAmp('lt1678', LT1678_SPEC, ['1', '2'], [
        '1_out', '1_neg', '1_pos', 'vneg', '2_pos', '2_neg', '2_out', 'vpos',
    ]);
    // The official LTspice symbol exposes one five-terminal functional
    // amplifier, not a selected channel or the complete SOIC-8 package. Keep
    // its package-neutral identity and proprietary-model blocker downstream.
    registerPrecisionOpAmp('lt1678_channel', LT1678_SPEC);
    registerPrecisionMultiOpAmp('op747', OP747_SPEC, ['1', '2', '3', '4'], [
        '1_neg', '1_pos', 'vpos', '2_pos', '2_neg', '2_out', '4_out',
        '4_neg', '4_pos', 'vneg', '3_pos', '3_neg', '3_out', '1_out',
    ]);
    // The official LTspice symbol is one five-terminal logical amplifier and
    // carries no channel or package identity. Importers retain this hidden card
    // together with the ADI.lib/OP747 substitution blocker.
    registerPrecisionOpAmp('op747_channel', OP747_SPEC);
    registerPrecisionOpAmp('ad8541', AD8541_SPEC);
    // A package-neutral five-terminal source symbol does not identify R-8,
    // RJ-5 or KS-5. Importers retain this hidden logical card together with
    // the AD8541.lib substitution blocker instead of inventing a package.
    registerPrecisionOpAmp('ad8541_channel', Object.freeze({
        ...AD8541_SPEC,
        terminals: ['inp', 'inn', 'vpos', 'vneg', 'out'],
    }));
    registerPrecisionMultiOpAmp('ad8602', AD8602_SPEC, ['1', '2'], [
        '1_out', '1_neg', '1_pos', 'vneg', '2_pos', '2_neg', '2_out', 'vpos',
    ]);
    // A five-terminal source symbol identifies one functional amplifier, not
    // channel A/B or the R-8/RM-8 package. Importers keep this hidden logical
    // identity together with the external-model substitution blocker.
    registerPrecisionOpAmp('ad8602_channel', AD8602_SPEC);
    registerPrecisionOpAmp('ada4522_1', ADA4522_1_SPEC);
    // A five-terminal source symbol establishes one functional amplifier but
    // no R-8/RM-8 package identity. Importers retain its external-model blocker.
    registerPrecisionOpAmp('ada4522_1_channel', Object.freeze({
        ...ADA4522_1_SPEC,
        terminals: ['inp', 'inn', 'vpos', 'vneg', 'out'],
    }));
    registerPrecisionOpAmp('op07', PRECISION_OP_AMPS.op07);
    registerPrecisionOpAmp('op27', PRECISION_OP_AMPS.op27);
    registerPrecisionOpAmp('lt1007', PRECISION_OP_AMPS.lt1007);
    // Official LTspice symbols are five-terminal logical amplifiers without
    // N8/S8 package identity. Keep that source contract separate from the
    // physical N8 device, and let importers retain the LTC.lib blocker.
    registerPrecisionOpAmp('lt1007_channel', Object.freeze({
        ...PRECISION_OP_AMPS.lt1007,
        terminals: ['inp', 'inn', 'vpos', 'vneg', 'out'],
    }));
    registerPrecisionOpAmp('ad711', PRECISION_OP_AMPS.ad711);
    // LTspice's official source symbol is one five-terminal logical channel
    // without package identity and delegates to AD712 in ADI1.lib. Importers
    // keep that substitution blocker; this card only supplies the electrical
    // terminal contract without lending it the physical N-8 face.
    registerPrecisionOpAmp('ad711_channel', Object.freeze({
        ...PRECISION_OP_AMPS.ad711,
        terminals: ['inp', 'inn', 'vpos', 'vneg', 'out'],
    }));

    registerDevice('lm3915', {
        terminals: ['vcc', 'gnd', 'sig', 'mode',
            'l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8', 'l9', 'l10'],

        init() {
            const drives = {};
            for (let i = 1; i <= 10; i++) drives[`l${i}`] = { vTh: 0, rTh: R_OFF };
            return { drives, level: 0, bar: false };
        },

        // The SIG input is buffered on the real part — near-zero load, which
        // is exactly what an unstamped pin is. The 10 MOhm declared here named
        // no second terminal and never ran, so there is no stamp
        // (spec-updates/ideal-high-z-inputs.md).
        update(part, state, read) {
            const vcc = read('vcc') || 5.0;
            const full = part.params?.fullScale ?? 1.25;
            const v = read('sig') - (read('gnd') || 0);
            // 3 dB per step, top step at fullScale: thresholds
            // full × 10^(−3·(10−i)/20) for i = 1..10.
            let level = 0;
            for (let i = 1; i <= 10; i++) {
                const th = full * DMath.pow(10, (-3 * (10 - i)) / 20);
                if (v >= th) level = i;
            }
            const bar = read('mode') > vcc * 0.5;
            if (level === state.level && bar === state.bar) return false;
            state.level = level;
            state.bar = bar;
            for (let i = 1; i <= 10; i++) {
                const on = bar ? i <= level : i === level && level > 0;
                state.drives[`l${i}`] = on
                    ? { vTh: 0, rTh: R_SINK }          // sink: LED from VCC lights
                    : { vTh: 0, rTh: R_OFF };
            }
            return true;
        },
    });
}

export default registerAnalogAmps;
