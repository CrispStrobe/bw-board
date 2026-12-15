/**
 * Relay (SPDT) — coil with threshold/hysteresis, switching delay,
 * contacts as controlled switch stamps.
 *
 * @module
 */

import { registerDevice } from '../devices.js';
import { classDefaults } from '../parts-library.js';

// Contact resistances live in parts-library's classDefaults, beside the coil
// resistance, because an exporter has to reproduce all three to emit a relay
// that can switch. Read once here so the stamp and any deck agree by
// construction rather than by copy.
const R_CONTACT = classDefaults('relay').contactOhms;
const R_OPEN = classDefaults('relay').openOhms;

/**
 * Register the relay device model.
 */
export function registerRelay() {
  registerDevice('relay', {
    terminals: ['coil_a', 'coil_b', 'com', 'nc', 'no'],
    requiredParams: [],

    init(part) {
      return {
        drives: {},
        energized: false,
        // Switching delay state
        _pendingState: null,  // null | { target: boolean, deadlineNs: bigint }
      };
    },

    // A board reset is a new run from rest: the coil starts unpowered, so the
    // armature drops out, and a pending switch's deadline (an instant of the
    // previous run's clock) goes with it. Kept, the contacts started the new
    // run already closed, or a pending pull-in waited for the old deadline.
    reset(part, state) {
      state.energized = false;
      state._pendingState = null;
    },

    // Boundary B setDeviceControl (spec-updates/set-device-control.md):
    // 'state' is user intent and overrides the coil, clearing any pending
    // switch timer — like pressing the armature with a finger.
    control(part, state, verb, value) {
      if (verb === 'state') {
        state.energized = !!value;
        state._pendingState = null;
        return true;
      }
      return false;
    },

    stamp(ctx, part, state) {
      const coilR = part.params?.coilR ?? classDefaults('relay').ohms;

      // Coil: resistor between coil_a and coil_b
      ctx.conductance('coil_a', 'coil_b', 1 / coilR);

      // Contacts: controlled switch via conductance
      if (state.energized) {
        // Energized: com↔no closed, com↔nc open
        ctx.conductance('com', 'no', 1 / R_CONTACT);
        ctx.conductance('com', 'nc', 1 / R_OPEN);
      } else {
        // De-energized: com↔nc closed, com↔no open
        ctx.conductance('com', 'nc', 1 / R_CONTACT);
        ctx.conductance('com', 'no', 1 / R_OPEN);
      }
    },

    update(part, state, read, tNs) {
      const pullInV = part.params?.pullInV ?? 3.7;
      const dropOutV = part.params?.dropOutV ?? 1.5;
      const switchTimeMs = part.params?.switchTimeMs ?? 5;
      const switchTimeNs = BigInt(Math.round(switchTimeMs * 1e6));

      // Coil voltage = |V(coil_a) - V(coil_b)|
      const vCoil = Math.abs(read('coil_a') - read('coil_b'));

      // Determine target state from hysteresis
      let target = state.energized;
      if (vCoil > pullInV) target = true;
      else if (vCoil < dropOutV) target = false;

      // No change needed
      if (target === state.energized && !state._pendingState) {
        return false;
      }

      // Start a new transition
      if (target !== state.energized && !state._pendingState) {
        if (switchTimeNs === 0n) {
          // Instant switching
          state.energized = target;
          state._pendingState = null;
          return true;
        }
        state._pendingState = { target, deadlineNs: tNs + switchTimeNs };
        return false;
      }

      // Cancel pending if target reversed
      if (state._pendingState && state._pendingState.target !== target) {
        state._pendingState = null;
        return false;
      }

      // Check deadline
      if (state._pendingState && tNs >= state._pendingState.deadlineNs) {
        state.energized = state._pendingState.target;
        state._pendingState = null;
        return true;
      }

      return false;
    },
  });
}
