import { replayAccepted, replayRefused } from './debug-replay-contract.js';

/**
 * emu8051-stc adapter — bridges the WASM emulator API to boundary A.
 *
 * Two modes, selected automatically:
 *
 *   PUSH MODE (preferred): the emulator calls on_pin_change(port, bit,
 *   mode, drive) directly via a C callback registered through
 *   emu_set_board_callbacks / Emscripten addFunction. Zero polling loss.
 *   Every pin toggle is seen, including sub-microsecond buzzer edges.
 *
 *   POLL MODE (fallback): for WASM builds that don't expose the callback
 *   registration. Polls emu_get_pin_mode/emu_get_pin_drive after each
 *   run step and diffs against last known state. Toggle edges between
 *   polls are invisible — buzzer frequency degrades at high frequencies.
 *
 * The adapter auto-detects which mode is available.
 *
 * @module
 */

/** Mode index to PinMode string */
const MODE_NAMES = ['quasi', 'pushpull', 'input', 'opendrain'];

/**
 * @typedef {object} PinSnapshot
 * @property {string} mode
 * @property {boolean} driveHigh
 */

/**
 * @typedef {object} Emu8051Wasm
 * @property {(stc12: number) => void} _emu_init
 * @property {(wipe: number) => void} _emu_reset
 * @property {(fosc: number) => void} _emu_set_fosc
 * @property {(lo: number, hi: number) => number} _emu_advance_to_ns
 * @property {(port: number, bit: number) => number} _emu_get_pin_mode
 * @property {(port: number, bit: number) => number} _emu_get_pin_drive
 * @property {(port: number, bit: number, level: number) => void} _emu_set_pin_input
 * @property {(channel: number, volts: number) => void} _emu_set_adc_voltage
 * @property {(vcc: number) => void} _emu_set_vcc
 * @property {() => number} _emu_get_time_ns_lo
 * @property {() => number} _emu_get_time_ns_hi
 * @property {(addr: number) => number} _emu_get_sfr
 * @property {(addr: number, val: number) => void} _emu_set_sfr
 * @property {(ptr: number, len: number) => number} [_emu_load_hex]
 * @property {(pinCb: number, readCb: number, analogCb: number, advCb: number, ud: number) => void} [_emu_set_board_callbacks]
 * @property {(sig: string, fn: Function) => number} [addFunction]
 * @property {(ptr: number) => void} [removeFunction]
 * @property {(size: number) => number} _malloc
 * @property {(ptr: number) => void} _free
 * @property {Uint8Array} HEAPU8
 */

/**
 * Create an emu8051 adapter that satisfies boundary A.
 *
 * @param {Emu8051Wasm} wasm - the WASM module instance
 * @param {object} [opts]
 * @param {number} [opts.fosc] - oscillator frequency (default 11059200)
 * @param {number} [opts.vcc] - supply voltage (default 5.0)
 * @param {number[]} [opts.ports] - which ports to track in poll mode (default [1, 3])
 * @param {number} [opts.pollIntervalNs] - poll interval in fallback mode (default 1000)
 * @param {'push' | 'poll' | 'auto'} [opts.mode] - force a mode (default 'auto')
 */
export function createEmu8051Adapter(wasm, opts = {}) {
  const fosc = opts.fosc ?? 11059200;
  const vcc = opts.vcc ?? 5.0;
  const ports = opts.ports ?? [1, 3];
  const pollIntervalNs = opts.pollIntervalNs ?? 1000;
  const part = String(opts.part ?? 'stc12c5a60s2').toLowerCase();

  // Initialize
  wasm._emu_init(1); // STC12 mode
  // Part selection — the ABI contract with emu8051-stc: _emu_set_part(id)
  // after emu_init, before any hex load. The table is the contract; both
  // sides cite it (STC15-PERIPHERAL-MODEL.md §3 for what each id implies —
  // an STC15 program on the STC12 model loses P5 SILENTLY, which is how
  // the RBS15667 console's buzzer would die with no error anywhere).
  const PART_IDS = {
    stc12c5a60s2: 0, stc12c5a16s2: 4,
    stc15f2k60s2: 1, stc15w408as: 3,
    stc89c52: 2, stc89c52rc: 2,
  };
  const partId = PART_IDS[part] ?? 0;
  if (typeof wasm._emu_set_part === 'function') {
    wasm._emu_set_part(partId);
  } else if (partId !== 0) {
    // Truthful refusal, not silence: the build cannot model this part.
    console.warn(`[emu8051-adapter] this emulator build has no _emu_set_part — ` +
      `'${part}' runs on the STC12 model (P5 and STC15-only registers will refuse)`);
  }
  wasm._emu_set_fosc(fosc);
  wasm._emu_set_vcc(vcc);

  /** @type {{ setPin: Function, advanceTo: Function, readPin: Function, readAnalog: Function } | null} */
  let board = null;

  /** @type {Map<string, PinSnapshot>} */
  let lastState = new Map();

  // ─── The RECORD half of the replay surface ──────────────────────────
  // Declared in debug-replay-contract.js. Facts are emitted as the machine
  // OBSERVES them, which is why the hooks sit at the native boundary rather
  // than at the board: what matters for replay is the value the MCU actually
  // received, not the value the circuit was carrying.
  let observedInputs = new Map();
  let inputListeners = [];
  // A reset restarts the clock, so facts from before it are not comparable
  // with facts after. The domain says which era a fact belongs to; without it
  // a replay could interleave two runs and look ordered.
  //
  // THIS COVERAGE IS BY ENUMERATION, NOT BY DETECTION, and that is the thing to
  // know before adding an ABI call. The z80, 6502 and 8086 targets compare the
  // clock against the last stamped tick and notice a rewind whoever caused it.
  // This one cannot: the clock lives in the WASM core
  // (`_emu_get_time_ns_lo/hi`) and the epoch bumps only where `reset()` below
  // says so. That is correct TODAY and was measured rather than assumed —
  // `reset()` takes the clock to 0 and `loadHex` leaves it exactly where it
  // was — but it is correct only for as long as the enumeration holds.
  //
  // `test/emu8051-clock-enumeration.test.mjs` is that enumeration, executable:
  // it calls every public method of this adapter and asserts the clock never
  // moves backwards except where a row says it does, and it reddens on a method
  // it has never been told about. If you add one that moves time, that test
  // will tell you, and the answer is either a trigger here or a switch to
  // detection.
  let inputTimeEpoch = 0;

  const inputTime = () => ({
    ticks: getCurrentTimeNs(),
    domain: inputTimeEpoch ? `8051-input-ns-reset-${inputTimeEpoch}` : '8051-input-ns',
    hz: 1e9
  });

  /**
   * Emit a fact, but only when the value the machine receives has CHANGED.
   *
   * The 8051 core polls its input pins continuously, so an undeduplicated
   * recorder would emit a fact per poll — a log of the sampling rate rather
   * than of the inputs. Deduplication belongs to the target because only the
   * target knows what "the same value" means at its own boundary.
   */
  function recordInput(producer, key, payload) {
    const signature = JSON.stringify(payload);
    if (observedInputs.get(key) === signature) return;
    observedInputs.set(key, signature);
    const fact = {time: inputTime(), producer, payload: {...payload}};
    // Each listener gets its own copy: a recorder that stored the object and a
    // listener that mutated it would corrupt the log in place.
    for (const listener of inputListeners) {
      listener({...fact, time: {...fact.time}, payload: {...fact.payload}});
    }
  }

  /** Record the volts the MCU receives, which is what the native setter clamps to. */
  const normalizeVolts = value => Math.max(0, Math.min(vcc,
    Number.isFinite(Number(value)) ? Number(value) : 0));

  let stats = {
    pollCount: 0,
    pinChangeCount: 0,
    advanceToCount: 0,
    pushCallbackCount: 0,
    /** Oscillator clocks the emulator's PCON.IDL fast-forward has jumped.
     *  Deterministic, so a gate can assert on it without a wall clock. */
    sleptClocks: 0,
    mode: /** @type {'push' | 'poll' | 'none'} */ ('none'),
  };

  /** Is the emulated core parked on PCON.IDL? The 8051's answer to
   *  rp2040js's `core.waiting`. Older WASM builds do not export it — treat a
   *  missing export as "never idle" so the adapter keeps its old behaviour
   *  rather than guessing. */
  function coreIsIdle() {
    return typeof wasm._emu_core_is_idle === 'function' && wasm._emu_core_is_idle() === 1;
  }

  /** Slept clocks from the emulator, as a Number (the counter is 64-bit but
   *  stays far below 2^53 for any plausible session). */
  function sleptClocks() {
    if (typeof wasm._emu_get_idle_skipped_lo !== 'function') return 0;
    const lo = wasm._emu_get_idle_skipped_lo() >>> 0;
    const hi = wasm._emu_get_idle_skipped_hi() >>> 0;
    return hi * 4294967296 + lo;
  }

  // ─── Push mode setup ─────────────────────────────────────────────────

  const hasPushAPI = !!(wasm._emu_set_board_callbacks && wasm.addFunction);
  let requestedMode = opts.mode ?? 'auto';
  const usePush = requestedMode === 'push' || (requestedMode === 'auto' && hasPushAPI);

  /** @type {number | null} registered function pointer for cleanup */
  let pinCbPtr = null;
  let readPinCbPtr = null;
  let serialCbPtr = null;
  let readAnalogCbPtr = null;
  let advanceCbPtr = null;

  function setupPushCallbacks() {
    if (!wasm.addFunction || !wasm._emu_set_board_callbacks) return false;

    // Guard: Emscripten's addFunction can fail with WASM type signature
    // mismatches (e.g., i64 legalization splits uint64_t into two i32 args,
    // but the generated WASM shim expects the original signature).
    // Try it and fall back to poll mode if it throws.

    // on_pin_change(port, bit, mode, drive, user_data)
    try {
      // Emscripten type sig: v=void, i=int32, d=double
      pinCbPtr = wasm.addFunction((port, bit, modeIdx, drive, _ud) => {
        if (!board) return;
        // Advance board time to the emulator's current time BEFORE applying
        // the pin change. Without this, the brightness integrator sees all
        // toggles at the same board time and cannot integrate duty.
        board.advanceTo(getCurrentTimeNs());
        const pinId = `P${port}.${bit}`;
        const mode = MODE_NAMES[modeIdx] ?? 'quasi';
        const driveHigh = drive !== 0;
        lastState.set(pinId, { mode, driveHigh });
        board.setPin(pinId, mode, driveHigh);
        stats.pushCallbackCount++;
        stats.pinChangeCount++;
      }, 'viiiii');

      readPinCbPtr = wasm.addFunction((port, bit, _ud) => {
        if (!board) return 0;
        // A level a DEVICE changes on its own (an echo ending, a 1-Wire
        // slave's slot) is current at the read only if the board has caught
        // up with the core (board.dueDeviceDeadline).
        if (board.dueDeviceDeadline) {
          const t = getCurrentTimeNs();
          if (board.dueDeviceDeadline(t)) { board.advanceTo(t); stats.advanceToCount++; }
        }
        const level = board.readPin(`P${port}.${bit}`) ? 1 : 0;
        recordInput('emu8051.pin', `pin:${port}.${bit}`, {port, bit, level});
        return level;
      }, 'iiii');

      readAnalogCbPtr = wasm.addFunction((port, bit, _ud) => {
        if (!board) return 0;
        const volts = normalizeVolts(board.readAnalog(`P${port}.${bit}`));
        recordInput('emu8051.adc', `adc:${bit}`, {channel: bit, volts});
        return volts;
      }, 'diii');

      // on_advance: uint64_t is legalized to two i32 args without WASM_BIGINT
      advanceCbPtr = wasm.addFunction((tNsLo, tNsHi, _ud) => {
        if (!board) return;
        const tNs = BigInt(tNsLo >>> 0) | (BigInt(tNsHi >>> 0) << 32n);
        board.advanceTo(tNs);
        stats.advanceToCount++;
      }, 'viii');

      wasm._emu_set_board_callbacks(
        pinCbPtr, readPinCbPtr, readAnalogCbPtr, advanceCbPtr, 0
      );

      stats.mode = 'push';
      return true;
    } catch (e) {
      // WASM function signature mismatch — fall back to poll mode.
      // This happens when Emscripten legalizes i64 into split i32 args
      // and the addFunction shim doesn't match. Clean up any partial
      // registrations.
      if (wasm.removeFunction) {
        if (pinCbPtr) { try { wasm.removeFunction(pinCbPtr); } catch {} }
        if (readPinCbPtr) { try { wasm.removeFunction(readPinCbPtr); } catch {} }
        if (readAnalogCbPtr) { try { wasm.removeFunction(readAnalogCbPtr); } catch {} }
        if (advanceCbPtr) { try { wasm.removeFunction(advanceCbPtr); } catch {} }
      }
      pinCbPtr = readPinCbPtr = readAnalogCbPtr = advanceCbPtr = null;
      return false;
    }
  }

  // ─── Poll mode helpers ───────────────────────────────────────────────

  function splitNs(ns) {
    const lo = Number(ns & 0xFFFFFFFFn);
    const hi = Number((ns >> 32n) & 0xFFFFFFFFn);
    return [lo, hi];
  }

  function getCurrentTimeNs() {
    // >>> 0 is load-bearing: the wasm returns uint32_t but Emscripten's
    // glue delivers a SIGNED i32, so past 2^31 ns (2.147 s of sim time)
    // the low word goes negative — time ran backwards, the brightness
    // window integrated nothing (dark display digits), and the next
    // splitNs built a target near 2^64 that advance chased forever
    // (found by the 76-multimeter chain test, 2026-08-17). The push
    // callbacks already guarded with tNsLo >>> 0; this path did not.
    const lo = wasm._emu_get_time_ns_lo() >>> 0;
    const hi = wasm._emu_get_time_ns_hi() >>> 0;
    return BigInt(lo) | (BigInt(hi) << 32n);
  }

  function pollPins() {
    if (!board) return false;
    let changed = false;
    stats.pollCount++;
    for (const port of ports) {
      for (let bit = 0; bit < 8; bit++) {
        const pinId = `P${port}.${bit}`;
        const modeIdx = wasm._emu_get_pin_mode(port, bit);
        const driveVal = wasm._emu_get_pin_drive(port, bit);
        const mode = MODE_NAMES[modeIdx] ?? 'quasi';
        const driveHigh = driveVal !== 0;
        const prev = lastState.get(pinId);
        if (!prev || prev.mode !== mode || prev.driveHigh !== driveHigh) {
          lastState.set(pinId, { mode, driveHigh });
          board.setPin(pinId, mode, driveHigh);
          stats.pinChangeCount++;
          changed = true;
        }
      }
    }
    return changed;
  }

  function syncPinInputs() {
    if (!board) return;
    for (const port of ports) {
      for (let bit = 0; bit < 8; bit++) {
        const pinId = `P${port}.${bit}`;
        const state = lastState.get(pinId);
        // reset() clears lastState, so between a reset and the next poll there is
        // no remembered mode and this loop used to seat nothing -- an external
        // input arrived one run slice late. The core knows the mode throughout.
        const mode = state?.mode ?? MODE_NAMES[wasm._emu_get_pin_mode(port, bit)] ?? 'quasi';
        if (mode === 'input' || mode === 'quasi' || mode === 'opendrain') {
          const level = board.readPin(pinId) ? 1 : 0;
          wasm._emu_set_pin_input(port, bit, level);
          recordInput('emu8051.pin', `pin:${port}.${bit}`, {port, bit, level});
        }
      }
    }
  }

  function syncAdcInputs() {
    if (!board) return;
    for (let ch = 0; ch < 8; ch++) {
      const volts = normalizeVolts(board.readAnalog(`P1.${ch}`));
      wasm._emu_set_adc_voltage(ch, volts);
      recordInput('emu8051.adc', `adc:${ch}`, {channel: ch, volts});
    }
  }

  // ─── The adapter ─────────────────────────────────────────────────────

  const adapter = {
    checkpointSupport() {
      return board ? {supported: false, code: 'live-board-checkpoint-unsupported',
        reason: 'the attached board and its reactive state are outside the native MCU checkpoint'} :
        {supported: true};
    },

    captureCheckpointState() {
      if (board) return {refused: 'the attached board has no complete deterministic checkpoint codec',
        code: 'live-board-checkpoint-unsupported'};
      return {
        schema: 1,
        config: {fosc, vcc, ports: [...ports], pollIntervalNs, part, requestedMode: opts.mode ?? 'auto'},
        lastState: [...lastState], observedInputs: [...observedInputs],
        inputTimeEpoch, stats: {...stats}
      };
    },

    prepareCheckpointRestore(state) {
      if (board) return {accepted: false, code: 'live-board-checkpoint-unsupported',
        reason: 'the attached board has no complete deterministic checkpoint codec'};
      const config = state?.config;
      const sameConfig = state?.schema === 1 && config?.fosc === fosc && config?.vcc === vcc &&
        config?.pollIntervalNs === pollIntervalNs && config?.part === part &&
        config?.requestedMode === (opts.mode ?? 'auto') && Array.isArray(config?.ports) &&
        config.ports.length === ports.length && config.ports.every((value, i) => value === ports[i]);
      const validLast = Array.isArray(state?.lastState) && state.lastState.every(entry =>
        Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' &&
        entry[1] && typeof entry[1] === 'object' && MODE_NAMES.includes(entry[1].mode) &&
        typeof entry[1].driveHigh === 'boolean');
      const validObserved = Array.isArray(state?.observedInputs) && state.observedInputs.every(entry =>
        Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' &&
        typeof entry[1] === 'string');
      const counterNames = ['pollCount', 'pinChangeCount', 'advanceToCount',
        'pushCallbackCount', 'sleptClocks'];
      const validStats = state?.stats && typeof state.stats === 'object' &&
        counterNames.every(name => Number.isSafeInteger(state.stats[name]) && state.stats[name] >= 0) &&
        ['push', 'poll', 'none'].includes(state.stats.mode);
      if (!sameConfig || !validLast || !validObserved ||
          !Number.isSafeInteger(state?.inputTimeEpoch) || state.inputTimeEpoch < 0 ||
          !validStats) {
        return {accepted: false, code: 'invalid-adapter-checkpoint',
          reason: '8051 adapter checkpoint state or immutable configuration does not match'};
      }
      let stagedLast;
      let stagedObserved;
      let stagedStats;
      try {
        stagedLast = new Map(structuredClone(state.lastState));
        stagedObserved = new Map(structuredClone(state.observedInputs));
        stagedStats = structuredClone(state.stats);
      } catch {
        return {accepted: false, code: 'invalid-adapter-checkpoint',
          reason: '8051 adapter checkpoint state cannot be staged'};
      }
      if (stagedLast.size !== state.lastState.length ||
          stagedObserved.size !== state.observedInputs.length) {
        return {accepted: false, code: 'invalid-adapter-checkpoint',
          reason: '8051 adapter checkpoint contains duplicate keys'};
      }
      // Preparation is read-only. `commit` performs only reference assignments
      // and an integer increment, so after native restore succeeds there is no
      // JS validation/allocation step left which could create a partial refusal.
      return {accepted: true, commit() {
        lastState = stagedLast;
        observedInputs = stagedObserved;
        stats = stagedStats;
        inputTimeEpoch++;
      }};
    },

    reset() {
      wasm._emu_reset(1);
      lastState.clear();
      stats.pollCount = 0;
      stats.pinChangeCount = 0;
      stats.advanceToCount = 0;
      stats.pushCallbackCount = 0;
      // The dedup map remembers values from before the reset; keeping it would
      // suppress the first post-reset fact for every pin whose level happens to
      // match. The epoch then marks the new era in every fact's domain.
      observedInputs.clear();
      inputTimeEpoch++;
    },

    setFosc(hz) { wasm._emu_set_fosc(hz); },

    attachBoard(b) {
      board = b;

      // Try push mode first
      if (usePush && !pinCbPtr) {
        setupPushCallbacks();
      }

      if (stats.mode !== 'push') {
        stats.mode = 'poll';
      }
      // Initial full publish in BOTH modes. Push callbacks fire only on
      // CHANGES, so a pin the firmware never writes — a button input
      // sitting at its reset value — was never seated on the board: the
      // net floated at 0 V and the read-back callback returned 0, i.e.
      // every untouched active-low button read as held-down forever
      // (found by the 76-multimeter mode button, 2026-08-17).
      pollPins();
    },

    writePort(port, value) {
      wasm._emu_set_sfr(0x80 + port * 0x10, value);
      if (stats.mode === 'poll') pollPins();
    },

    setPortMode(port, m1, m0) {
      const m1Addrs = [0x93, 0x91, 0x95, 0xB1, 0xB3, 0xC9];
      const m0Addrs = [0x94, 0x92, 0x96, 0xB2, 0xB4, 0xCA];
      if (port < m1Addrs.length) {
        wasm._emu_set_sfr(m1Addrs[port], m1);
        wasm._emu_set_sfr(m0Addrs[port], m0);
      }
      if (stats.mode === 'poll') pollPins();
    },

    readPort(port) {
      if (stats.mode === 'poll') syncPinInputs();
      return wasm._emu_get_sfr(0x80 + port * 0x10);
    },

    runNs(ns) {
      if (stats.mode === 'poll') {
        syncPinInputs();
        syncAdcInputs();
      }

      const targetNs = getCurrentTimeNs() + BigInt(ns);

      if (stats.mode === 'push') {
        // Push mode: callbacks fire during execution — no polling needed
        const [lo, hi] = splitNs(targetNs);
        wasm._emu_advance_to_ns(lo, hi);
        // The on_advance callback already called board.advanceTo
      } else {
        // Poll mode: step in intervals
        if (pollIntervalNs > 0 && ns > pollIntervalNs) {
          let current = getCurrentTimeNs();
          while (current < targetNs) {
            // A PARKED core cannot change a pin, so polling it every
            // pollIntervalNs (1 us by default) observes nothing new — and the
            // sub-slicing caps how far the emulator's own PCON.IDL
            // fast-forward may jump inside one call. Measured on the
            // sleep/wake/sleep loop over 100 ms of sim: poll mode spent 830 ms
            // of wall making 92,161 board advances, against 1 ms in push mode,
            // even though the emulator was already skipping a million clocks.
            //
            // While idle, hand the whole remaining slice to the emulator in
            // one call. It jumps to just before the Timer 0 overflow, runs the
            // ISR on the normal per-clock path and returns, so the loop still
            // polls once per wake — which is the only moment a pin can move.
            //
            // The re-check is per iteration, never hoisted: the moment the
            // core is executing again this reverts to the 1 us cadence. That
            // ordering is the whole lesson of the avr8js fast-forward, whose
            // first cut let execution fall through a sleep at a slice
            // boundary and took blinkenrocket dark.
            const idle = coreIsIdle();
            const stepEnd = idle ? targetNs : current + BigInt(pollIntervalNs);
            const end = stepEnd < targetNs ? stepEnd : targetNs;
            const [lo, hi] = splitNs(end);
            wasm._emu_advance_to_ns(lo, hi);
            const pinsChanged = pollPins();
            if (board) {
              stats.advanceToCount++;
              board.advanceTo(getCurrentTimeNs());
            }
            // A shift clock or keypad row can change a different input pin.
            if (pinsChanged) syncPinInputs();
            const next = getCurrentTimeNs();
            // A slice that advanced nothing would spin for ever; the emulator
            // always moves at least one clock, but assert the contract rather
            // than trust it.
            if (next <= current) break;
            current = next;
          }
        } else {
          const [lo, hi] = splitNs(targetNs);
          wasm._emu_advance_to_ns(lo, hi);
          const pinsChanged = pollPins();
          if (board) {
            stats.advanceToCount++;
            board.advanceTo(getCurrentTimeNs());
          }
          if (pinsChanged) syncPinInputs();
        }
      }
    },

    startAdc(channel) {
      if (stats.mode === 'poll') syncAdcInputs();
      wasm._emu_set_sfr(0xBC, 0xE8 | (channel & 0x07));
    },

    adcReady() {
      return (wasm._emu_get_sfr(0xBC) & 0x10) !== 0;
    },

    readAdc() {
      const hi = wasm._emu_get_sfr(0xBD);
      const lo = wasm._emu_get_sfr(0xBE);
      wasm._emu_set_sfr(0xBC, wasm._emu_get_sfr(0xBC) & ~0x10);
      return (hi << 2) | (lo & 0x03);
    },

    getStats() { return { ...stats, sleptClocks: sleptClocks() }; },

    /**
     * The RECORD half: subscribe to host-input facts as the machine observes
     * them. Returns an unsubscribe function.
     *
     * NAMED `onDebugInput`, NOT `onInput`. A downstream copy of this adapter
     * calls it `onInput`, and nothing consumes that: the recorder tests for
     * `onDebugInput` and skips a target without it, so the downstream 8051 has
     * never actually been recorded. The contract declares the name with a
     * consumer; the other is a divergence for this move to retire, not a second
     * spelling to bless.
     *
     * @param {(fact: {time: object, producer: string, payload: object}) => void} cb
     * @returns {() => void} unsubscribe
     */
    onDebugInput(cb) {
      if (typeof cb !== 'function') throw new TypeError('debug input listener must be a function');
      inputListeners.push(cb);
      return () => { inputListeners = inputListeners.filter(listener => listener !== cb); };
    },

    /**
     * The APPLY half: put a recorded fact back into the core.
     *
     * ONLY WHERE NO LIVE BOARD CAN OVERRIDE IT. In push mode the core reads the
     * attached board directly, so a replayed value would be overwritten by the
     * next poll and the replay would silently diverge from the recording. That
     * is refused rather than attempted.
     *
     * Every failure is a return value. The payload is validated before it
     * reaches the native setters, because a recorded fact is untrusted input by
     * the time it is replayed.
     *
     * @param {{producer: string, payload: object}} input a recorded fact
     * @returns {{accepted: boolean, code?: string, reason?: string}}
     */
    applyReplayInput(input) {
      // THE HAZARD IS THE ATTACHED BOARD, NOT THE MODE. An earlier version of
      // this guard tested `stats.mode === 'push'` while giving the board as its
      // reason — the right cause named beside the wrong predicate. In POLL mode
      // `runNs`, `readPort`, `writePort` and `setPortMode` all reach
      // `syncPinInputs`/`pollPins`, which read the live board and push its
      // values into the core through the same native setter this method uses.
      // Measured with a control: with a board pulling P1.0 to ground, replaying
      // level 1 was ACCEPTED and the board reasserted 0 one run slice later;
      // with no board attached, nothing contradicted the replayed value.
      //
      // So a live board is the authority whenever it is attached, in either
      // mode, and replay must not pretend otherwise.
      if (board) {
        return replayRefused('live-board-input-authority',
          'a board is attached and re-asserts its own pin values; replay into a machine with ' +
          'no board attached, or the replayed value is overwritten on the next run slice');
      }
      const payload = input?.payload;
      if (input?.producer === 'emu8051.pin') {
        if (!Number.isInteger(payload?.port) || payload.port < 0 || payload.port > 5 ||
            !Number.isInteger(payload?.bit) || payload.bit < 0 || payload.bit > 7 ||
            (payload.level !== 0 && payload.level !== 1)) {
          return replayRefused('invalid-replay-input',
            'emu8051.pin needs port 0-5, bit 0-7 and level 0 or 1');
        }
        wasm._emu_set_pin_input(payload.port, payload.bit, payload.level);
        // Seed the dedup map so a replayed value does not immediately re-record
        // itself as a freshly observed fact.
        observedInputs.set(`pin:${payload.port}.${payload.bit}`, JSON.stringify(payload));
        return replayAccepted();
      }
      if (input?.producer === 'emu8051.adc') {
        if (!Number.isInteger(payload?.channel) || payload.channel < 0 || payload.channel > 7 ||
            !Number.isFinite(payload?.volts)) {
          return replayRefused('invalid-replay-input',
            'emu8051.adc needs channel 0-7 and a finite volts');
        }
        const applied = {...payload, volts: normalizeVolts(payload.volts)};
        wasm._emu_set_adc_voltage(applied.channel, applied.volts);
        observedInputs.set(`adc:${applied.channel}`, JSON.stringify(applied));
        return replayAccepted();
      }
      return replayRefused('unsupported-replay-input',
        `no replay path for producer ${input?.producer ?? '(none)'}`);
    },

    /** Is the emulated core parked on PCON.IDL right now? */
    isCoreIdle() { return coreIsIdle(); },

    loadHex(hexString) {
      if (!wasm._emu_load_hex) return;
      if (wasm.stringToUTF8 && wasm._malloc) {
        // Emscripten module with stringToUTF8 helper
        const len = hexString.length;
        const ptr = wasm._malloc(len + 1);
        wasm.stringToUTF8(hexString, ptr, len + 1);
        wasm._emu_load_hex(ptr, len);
        wasm._free(ptr);
      } else if (wasm.ccall) {
        // Emscripten ccall fallback
        wasm.ccall('emu_load_hex', 'number', ['string', 'number'],
                   [hexString, hexString.length]);
      }
    },

    /** UART1 transmit: `cb(byte)` for every byte the firmware writes to SBUF
     *  (the same surface as the avr8js/rp2040js/stm32 adapters' onSerial). */
    onSerial(cb) {
      if (!wasm._emu_set_serial_callback || !wasm.addFunction) return false;
      if (serialCbPtr && wasm.removeFunction) {
        wasm._emu_set_serial_callback(0);
        wasm.removeFunction(serialCbPtr);
      }
      serialCbPtr = wasm.addFunction((byte) => { if (cb) cb(byte & 0xff); }, 'vii');
      wasm._emu_set_serial_callback(serialCbPtr);
      return true;
    },

    /** Bytes arriving on RXD (a serial monitor's "send"). An emulator with a
     *  receive FIFO (emu_serial_rx_pending) hands them over one per
     *  character time as the firmware takes them; an older build overwrites
     *  SBUF, so only the last of a burst would be read. */
    sendSerial(byteOrBytes) {
      if (!wasm._emu_serial_write) return false;
      const bytes = typeof byteOrBytes === 'number' ? [byteOrBytes] : Array.from(byteOrBytes);
      for (const b of bytes) wasm._emu_serial_write(b & 0xff);
      return true;
    },

    /** Clean up registered function pointers. */
    destroy() {
      // Reset preserves external bindings. Detach them before releasing the
      // function-table slots, or a reused module could call a freed function.
      // Once our slots are released, repeated cleanup must leave a replacement
      // adapter's bindings alone when it reuses the same WASM module.
      if (serialCbPtr && wasm._emu_set_serial_callback) wasm._emu_set_serial_callback(0);
      if ((pinCbPtr || readPinCbPtr || readAnalogCbPtr || advanceCbPtr) && wasm._emu_set_board_callbacks) {
        wasm._emu_set_board_callbacks(0, 0, 0, 0, 0);
      }
      if (wasm.removeFunction) {
        if (serialCbPtr) wasm.removeFunction(serialCbPtr);
        if (pinCbPtr) wasm.removeFunction(pinCbPtr);
        if (readPinCbPtr) wasm.removeFunction(readPinCbPtr);
        if (readAnalogCbPtr) wasm.removeFunction(readAnalogCbPtr);
        if (advanceCbPtr) wasm.removeFunction(advanceCbPtr);
      }
      serialCbPtr = pinCbPtr = readPinCbPtr = readAnalogCbPtr = advanceCbPtr = null;
    },

    // Conformance adapter interface
    getPinHistory() {
      return [...lastState.entries()].map(([pin, s]) => ({
        pin, mode: s.mode, driveHigh: s.driveHigh, tNs: getCurrentTimeNs(),
      }));
    },
    getTimeHistory() { return [getCurrentTimeNs()]; },
  };

  return adapter;
}

/**
 * Format a polling loss report for documentation.
 * @param {object} stats
 * @param {number} elapsedNs
 * @returns {string}
 */
export function formatPollingLossReport(stats, elapsedNs) {
  const lines = [
    'Adapter Mode Report',
    '─'.repeat(40),
    `Mode: ${stats.mode}`,
    `Pin changes detected: ${stats.pinChangeCount}`,
    `advanceTo calls: ${stats.advanceToCount}`,
  ];

  if (stats.mode === 'push') {
    lines.push(`Push callbacks received: ${stats.pushCallbackCount}`);
    lines.push('');
    lines.push('Push mode: every pin toggle is seen. Zero polling loss.');
  } else {
    lines.push(`Polls: ${stats.pollCount}`);
    lines.push('');
    lines.push('Poll mode: toggle edges between polls are invisible.');
    lines.push('Upgrade to a WASM build with emu_set_board_callbacks');
    lines.push('to eliminate this loss.');
  }

  return lines.join('\n');
}
