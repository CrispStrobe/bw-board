/**
 * Sensor devices — ultrasonic, PIR, tilt, flex, force, phototransistor.
 *
 * These are behavioral models controlled via setControl():
 * - Ultrasonic: control = distance (cm), output = pulse width
 * - PIR: control = 0/1 (motion detected), output = digital HIGH/LOW
 * - Tilt: control = 0/1 (tilted), acts as switch
 * - Flex: control = 0..1 (bend amount), resistance varies
 * - Force: control = 0..1 (pressure), resistance varies
 * - Phototransistor: control = 0..1 (light), current source
 *
 * @module
 */

import { registerDevice, DMath } from '../devices.js';
import { ambient, lightLevel, opticalAmps, surfaceDistanceCm } from '../world.js';
import { vceShape } from '../photo-junctions.js';
import { controlledResistance } from '../mna.js';

// Input pins draw nothing here, on purpose. These models used to declare
// `ctx.conductance(pin, null, 1 / R_INPUT)` with R_INPUT = 1e6 — a call that
// names no second terminal, which stampTwoTerminal's air-leg guard declines,
// so it never stamped. 1 MOhm is not a CMOS input either (a 74HC draws 1 uA
// max). The ideal high-Z input IS the model, and GMIN keeps every pin a real
// node. See spec-updates/ideal-high-z-inputs.md.

/**
 * Register all sensor device models.
 */
export function registerSensors() {

  // ─── Ultrasonic (HC-SR04) ──────────────────────────────────────────
  // The module's own sequence (HC-SR04 datasheet): a TRIG pulse of at least
  // 10 µs; when it ENDS the module sends 8 cycles of 40 kHz (200 µs) and
  // only then raises ECHO, which stays high for the round trip — at
  // 343 m/s, 58 µs per cm. It ignores TRIG while a measurement runs.
  //
  // Until 2026-10-05 ECHO rose at the TRIG RISING edge. A fast core never
  // noticed; a 12T 8051 spends ~400 µs between its trigger and its first
  // look at ECHO, so it saw the pulse already running and read 29 cm for
  // 37. The burst delay is what gives every core time to get ready.
  const ultrasonicInitialState = () => ({
    drives: { echo: { vTh: 0, rTh: 50 } },
    _trigHigh: false,
    _echoStartNs: 0n,
    _echoEndNs: 0n,
    _pending: false,
    _measuring: false,
  });

  registerDevice('ultrasonic', {
    terminals: ['vcc', 'gnd', 'trig', 'echo'],

    init() { return ultrasonicInitialState(); },

    // A board reset is a new run at t = 0. A measurement in flight belongs
    // to the old timeline: kept, ECHO stayed high and every new trigger was
    // ignored until board time caught up with the old _echoEndNs. The
    // distance the module sees (externalDistance, params) is not reset.
    reset(part, state) { Object.assign(state, ultrasonicInitialState(), { _wakeNs: 0n }); },

    update(part, state, read, tNs) {
      const vcc = read('vcc') || 5.0;
      const threshold = vcc * 0.5;
      const trigHigh = read('trig') > threshold;

      let changed = false;

      // Trigger FALLING edge → burst, then the echo (unless one is running).
      if (!trigHigh && state._trigHigh && !state._pending && !state._measuring) {
        // Own param, else the surface in front (world.js), else 1 m.
        const distanceCm = state.externalDistance ? state.externalDistance.distanceMm === null ? null : state.externalDistance.distanceMm / 10 : part.params?.distance ?? surfaceDistanceCm(part) ?? 100;
        if (distanceCm !== null) {
        state._echoStartNs = tNs + 200_000n;              // 8 cycles at 40 kHz
        state._echoEndNs = state._echoStartNs + BigInt(Math.round(distanceCm * 58 * 1000));
        state._pending = true;
        state._wakeNs = state._echoStartNs;
        }
      }
      state._trigHigh = trigHigh;

      if (state._pending && tNs >= state._echoStartNs) {
        state._pending = false;
        state._measuring = true;
        state._wakeNs = state._echoEndNs;
        state.drives.echo = { vTh: vcc, rTh: 50 };
        changed = true;
      }

      // End echo pulse when time is up
      if (state._measuring && tNs >= state._echoEndNs) {
        state._measuring = false;
        state._wakeNs = 0n;
        state.drives.echo = { vTh: 0, rTh: 50 };
        changed = true;
      }

      return changed;
    },
  });

  // ─── PIR motion sensor ─────────────────────────────────────────────
  // Digital output: HIGH when motion detected (control = 1).
  registerDevice('pir', {
    terminals: ['vcc', 'gnd', 'out'],

    init() {
      return { drives: { out: { vTh: 0, rTh: 50 } } };
    },

    stamp(ctx) { /* no analog loading */ },

    update(part, state, read) {
      const vcc = read('vcc') || 5.0;
      const motion = part.params?.motion ?? 0;
      const newDrive = motion ? { vTh: vcc, rTh: 50 } : { vTh: 0, rTh: 50 };

      if ((state.drives.out?.vTh ?? 0) === newDrive.vTh) return false;
      state.drives.out = newDrive;
      return true;
    },
  });

  // ─── Tilt sensor ───────────────────────────────────────────────────
  // Acts as a switch: closed when upright, open when tilted.
  // Control = 0 (upright/closed) or 1 (tilted/open).
  registerDevice('tilt_sensor', {
    terminals: ['a', 'b'],

    init() { return { drives: {}, _closed: true }; },

    stamp(ctx, part, state) {
      if (state._closed) {
        ctx.conductance('a', 'b', 1 / 0.1); // closed: ~0.1Ω
      }
      // open: no conductance
    },

    update(part, state) {
      const tilted = (part.params?.tilted ?? 0) === 1;
      const shouldClose = !tilted;
      if (shouldClose === state._closed) return false;
      state._closed = shouldClose;
      return true;
    },
  });

  // ─── Flex sensor ───────────────────────────────────────────────────
  // Resistance varies with bend: straight = rFlat, fully bent = rBent.
  // Control = 0..1 (bend amount).
  registerDevice('flex_sensor', {
    terminals: ['a', 'b'],

    init() { return { drives: {}, _ohms: 25000 }; },

    stamp(ctx, part, state) {
      ctx.conductance('a', 'b', 1 / state._ohms);
    },

    update(part, state) {
      const bend = part.params?.bend ?? 0;
      const rFlat = part.params?.rFlat ?? 25000;
      const rBent = part.params?.rBent ?? 100000;
      // Linear interpolation
      const newOhms = rFlat + (rBent - rFlat) * bend;
      if (Math.abs(newOhms - state._ohms) < 1) return false;
      state._ohms = newOhms;
      return true;
    },
  });

  // ─── Force sensor (FSR) ────────────────────────────────────────────
  // Resistance decreases with pressure: no force = very high R, full force = low R.
  registerDevice('force_sensor', {
    terminals: ['a', 'b'],

    init() { return { drives: {}, _ohms: 1e6 }; },

    stamp(ctx, part, state) {
      ctx.conductance('a', 'b', 1 / state._ohms);
    },

    update(part, state) {
      const force = part.params?.force ?? 0;
      const rNone = part.params?.rNone ?? 1e6;   // no force: 1MΩ
      const rFull = part.params?.rFull ?? 200;    // full force: 200Ω
      // Exponential interpolation (FSRs are logarithmic)
      const newOhms = force > 0.01
        ? rNone * DMath.pow(rFull / rNone, force)
        : rNone;
      if (Math.abs(newOhms - state._ohms) / state._ohms < 0.01) return false;
      state._ohms = newOhms;
      return true;
    },
  });

  // ─── Phototransistor ───────────────────────────────────────────────
  // Current source proportional to light (control = 0..1).
  // Collector-emitter, like a transistor but light-controlled.
  // ─── Photoresistor module (light_sensor) ──────────────────────────
  // A three-pin LDR module modelled as the divider it is: the LDR from VCC
  // to OUT and a fixed load resistor (params.rLoad, default 10 kOhm) from
  // OUT to GND, so OUT RISES with light. The LDR is the SAME model as the
  // built-in `ldr` kind — controlledResistance(), driven by this part's own
  // control (board.setControl(id, 0..1), 0 = dark) with params.rDark /
  // params.rLight — so one light number means one resistance on both kinds.
  // Only this two-resistor network is modelled: no comparator/DO pin, no
  // spectral response, no LDR time constant.
  registerDevice('light_sensor', {
    terminals: ['vcc', 'gnd', 'out'],

    stamp(ctx, part) {
      const ohms = /** @type {number} */ (controlledResistance(
        { id: part.id, kind: 'ldr', params: { rDark: part.params?.rDark, rLight: part.params?.rLight } },
        new Map([[part.id, ctx.control ?? 0]])));
      const rLoad = /** @type {number} */ (part.params?.rLoad ?? 10000);
      ctx.conductance('vcc', 'out', 1 / ohms);
      ctx.conductance('out', 'gnd', 1 / rLoad);
    },
  });

  // Light-driven collector current with VCE compliance (photo-junctions.js):
  // light × iMax in the active region, saturating at VCE(sat) ≈ 0.2 V, and
  // never driving a node beyond the rails as the old ideal source did.
  //
  // STATE. `_ambientAmps` is the room-light photocurrent this stamp drives.
  // `_current` is what the part REPORTS: the collector current the accepted
  // solution carries, room light plus every optical link (whose share is
  // solved in a hidden `<id>_optical` part beside it, src/optics.js), after
  // the VCE compliance. Until 2026-11-25 `_current` was the stamp's room-light
  // value: 0 for a part lit only through a light path, however hard it
  // conducted, and the full light × iMax for a saturated one.
  registerDevice('phototransistor', {
    terminals: ['collector', 'emitter'],

    init() { return { drives: {}, _ambientAmps: 0, _current: 0 }; },

    stamp(ctx, part, state) {
      if (!ctx.netFor('collector') || !ctx.netFor('emitter')) return;
      const iL = state._ambientAmps;
      ctx.nonlinearCurrents('photo-collector', (read, scale) => {
        const [s, ds] = vceShape(read('collector') - read('emitter'));
        const i = iL * scale * s;           // collector → emitter inside the part
        const g = iL * scale * ds;
        return {
          region: 'smooth',
          currents: new Map([['collector', -i], ['emitter', i]]),
          jacobian: new Map([
            ['collector', new Map([['collector', -g], ['emitter', g]])],
            ['emitter', new Map([['collector', g], ['emitter', -g]])],
          ]),
          residualOhms: 1e6,
        };
      });
    },

    update(part, state, read, tNs) {
      const light = lightLevel(part, 0);
      const iMax = part.params?.iMax ?? 0.005; // 5mA at full light
      const ambientAmps = light * iMax;
      const changed = Math.abs(ambientAmps - state._ambientAmps) >= 1e-6;
      if (changed) state._ambientAmps = ambientAmps;
      const wired = typeof read?.connected !== 'function'
        || (read.connected('collector') && read.connected('emitter'));
      const iL = state._ambientAmps + opticalAmps(part, Number(tNs ?? 0) / 1e9);
      state._current = wired && read && iL > 0
        ? iL * vceShape(read('collector') - read('emitter'))[0] : 0;
      return changed;
    },
  });
}
