/**
 * labwired-wasm → boundary A: the HEAVY tier's adapter.
 *
 * STM32-PATH.md Phase 4 decided two tiers permanently. The light tier is the
 * hand-rolled `CortexM0Machine` (M0-class, peripherals capped at what our
 * codegen emits). Everything beyond — foreign binaries, F103/F4, RISC-V,
 * Xtensa/ESP32 — goes through labwired. The wasm spike passed on 2026-08-25
 * (builds for wasm32 unchanged, 2.12 MB brotli); what it named as remaining
 * was "the wasm-bindgen API surface → boundary-A adapter mapping, and their
 * board-manifest → our-netlist bridge". This file is the first of those, and
 * it carries enough of the second to be usable.
 *
 * THE IMPEDANCE MISMATCH, STATED
 * ------------------------------
 * Every other adapter here wraps an emulator with a pin-shaped API: a
 * callback fires per pad edge, and a setter forces a pad low or high.
 * labwired has neither, by design — it is BOARD-centric. So the mapping is:
 *
 *   OUT  `watch_logic_signals(refs)` arms a capture set and RETURNS the
 *        current level of every ref, which is exactly contract pillar 1
 *        (attach seats all pins) for free. `read_logic_edges(cursor)` then
 *        yields `{ch, cycle, value}` transitions, oldest first.
 *   MODE `pin_routing(refs)` answers input/output/af/analog from the same
 *        register truth the engine reads — so `board.setPin`'s mode argument
 *        is the chip's own answer, not a guess from the pin name.
 *   IN   `set_board_io_input(id, active)` writes the GPIO IDR bit — but only
 *        for a binding declared in the system manifest. That is the coupling,
 *        and it is why this adapter GENERATES the manifest (below).
 *   TIME edges carry an engine CYCLE, not nanoseconds. The board wants ns.
 *
 * WHY THE MANIFEST IS GENERATED HERE
 * ----------------------------------
 * `set_board_io_input` resolves its `id` against `board_io` in the system
 * YAML, so a pin with no binding cannot be driven from the board at all —
 * contract pillar 2 (input readback) would be unimplementable for it. Rather
 * than ask every caller to hand-write one binding per header pin, the adapter
 * emits `board_io` itself: one `signal: input` entry per pin it exposes,
 * `active_high: true`, id = the header name. That is a deliberate slice of
 * the "board-manifest → netlist" bridge: enough for boundary A, and no more.
 * A caller that already has a manifest passes `systemYaml` and keeps it.
 *
 * THREE THINGS THAT COST A DAY EACH, WRITTEN DOWN SO THEY DO NOT AGAIN
 * --------------------------------------------------------------------
 * 0. **There is no pull-up.** `pin_routing` reports input/output/af/analog and
 *    says nothing about PUPDR, and labwired's V2 GPIO model never applies a
 *    pull: `effective_idr()` is `(odr & push_pull) | (idr & !driven)`, so an
 *    undriven input reads its raw IDR latch — 0 — whatever PUPDR holds. That
 *    makes the pulled-up idle button (the gallery's only button idiom) read as
 *    held down from reset. See `refreshPulls()` for how the register truth is
 *    recovered and handed to the board instead.
 * 1. `serde-wasm-bindgen` returns JS `Map`s, not plain objects — see `plain()`.
 * 2. The chip manifest MUST give every V2-layout STM32 GPIO port
 *    `config: { profile: stm32v2 }`. `type: stm32_gpioport` routes to
 *    labwired's STM32**F1** map (CRL @0x00, ODR @0x0C, BSRR @0x10); an F0/F4/F7
 *    is MODER @0x00, ODR @0x14, BSRR @0x18. Without it every output write lands
 *    on a different register, the pads never move, and NOTHING errors — the
 *    firmware runs and the UART talks while every pad reads low forever.
 *    Upstream's own onboarding configs (stm32f0/f072/f4/f746/h743) share this
 *    shape, so a manifest copied from them needs the profile added.
 * 3. **`pin_routing` says nothing about OTYPER either**, so an open-drain pad
 *    driving 1 looked like a 3.3 V source and lit an LED silicon leaves dark.
 *    Recovered from the same snapshot as the pull — see `modeOf` — and fixed
 *    on the LIGHT tier in the same commit, because a pad description that
 *    differs between the tiers is worse than one that is uniformly coarse.
 *
 * @module
 */

/**
 * serde-wasm-bindgen hands back JS `Map`s, not plain objects.
 *
 * This is the single most expensive detail in the whole mapping, because it
 * fails SILENTLY: `batch.cursor` on a Map is `undefined`, `row.value` is
 * `undefined`, and `JSON.stringify` of the result prints `{}` — so an adapter
 * written against the documented field names appears to work, seats every pin
 * low, and reports that the firmware never moved. (It had: `step_batch`
 * returned its full cycle count and the PC advanced. Only the readback was
 * blind.) Everything crossing the boundary goes through here.
 *
 * @param {*} v value from a wasm-bindgen accessor
 * @returns {*} the same shape with every Map turned into a plain object
 */
export function plain (v) {
  if (v instanceof Map) {
    const out = {};
    for (const [k, val] of v.entries()) out[k] = plain(val);
    return out;
  }
  if (Array.isArray(v)) return v.map(plain);
  return v;
}

import { toLoadableElf, isElf } from './bin-to-elf.js';
import { isUf2, uf2ToElf } from './uf2-to-elf.js';
import { prepareLabwiredFirmwareBoot } from './labwired-firmware-boot.js';
import { prepareLabwiredBoardProfile, validateEsp32S040Inputs, readEsp32S040PadConfiguration,
  validateEsp32S040Elf } from './labwired-board-profile.js';

/** ns per second, as a bigint numerator for cycle→ns without float drift. */
const NS_PER_S = 1_000_000_000n;

/**
 * Build a system manifest whose board_io makes every exposed pin drivable.
 *
 * @param {string} name manifest name
 * @param {string} chipPath value for the manifest's `chip:` key
 * @param {Record<string,{peripheral:string,pin:number}>} pins header map
 * @returns {string} YAML
 */
export function generateSystemYaml (name, chipPath, pins) {
  const rows = Object.entries(pins).map(([id, def]) =>
    `- id: "${id}"\n  kind: button\n  peripheral: "${def.peripheral}"\n` +
    `  pin: ${def.pin}\n  signal: input\n  active_high: true`);
  return [
    `name: "${name}"`,
    `chip: "${chipPath}"`,
    // One input binding per header pin — see the module header. `kind: button`
    // is the engine's plain digital contact; nothing about it implies a UI.
    rows.length ? `board_io:\n${rows.join('\n')}` : 'board_io: []',
    ''
  ].join('\n');
}

/**
 * The chip YAML's top-level `arch:` (`arm`, `avr`, `riscv`, `xtensa-lx6`,
 * `xtensa-lx7`), or 'arm' when it names none. That default is only for THIS
 * module's decisions (ELF wrapping, the Thumb bit); the engine itself refuses a
 * descriptor with no architecture, so a missing field fails at construction.
 * @param {string} chipYaml
 * @returns {string}
 */
export function chipArch (chipYaml) {
  const m = /^\s*arch:\s*["']?([a-z0-9-]+)["']?\s*$/m.exec(chipYaml ?? '');
  return m ? m[1] : 'arm';
}

/**
 * @param {object} opts
 * @param {object} opts.wasm            the instantiated labwired-wasm module
 * @param {string} opts.chipYaml        chip descriptor YAML
 * @param {Uint8Array} opts.firmware    ELF, or a contiguous raw flash image (wrapped for you)
 * @param {number} [opts.firmwareAddress] load address of a raw image; ignored for ELF
 * @param {Record<string,{peripheral:string,pin:number}>} opts.pins header map
 * @param {number} [opts.clockHz]       engine cycle rate, for cycle→ns
 * @param {boolean} [opts.pico2FastGpio] return responses from Pico 2 GPIO-timed SPI and keypad devices
 * @param {string[]} [opts.pico2I2cPins] RP2350 pads using SIO for wired I²C
 * @param {boolean} [opts.gpioFeedback] bound the delay between GPIO edges and circuit input updates
 * @param {string} [opts.systemYaml]    override the generated manifest
 * @param {Array<{address: number, bytes: Uint8Array}>} [opts.extraSegments]
 *   records beside a raw image (an nRF .hex's UICR words), loaded with it
 * @param {{display: string, partId: string}} [opts.boardMatrix] an LED matrix
 *   ON the controller module (the micro:bit's): after every advance the
 *   engine's picture of `display` is written onto the board part `partId`'s
 *   device state as `matrix: {width, height, brightness, levels}` — the shape
 *   bw-circuit-ui's matrix faces read (`brightness` 0..1, `levels` 0..9).
 * @param {Record<string,Uint8Array>} [opts.blobs] images for image_env regions, by name
 * @param {string} [opts.softdeviceS110] emulate the S110 SoftDevice under this
 *   node name (micro:bit V1 / Calliope mini applications)
 * @param {object} [opts.labAir] a labwired-wasm `AirBus` this machine's radio
 *   joins, as the node `opts.softdeviceS110`. Machines given the SAME bus hear
 *   each other; one given none keeps a private air. The caller owns the bus and
 *   gives every machine on it a different node name.
 * @param {string} [opts.name]
 * @param {object} [opts.firmwareBoot] explicit ESP32-S3 merged-flash/ROM profile;
 *   firmware-only unless composed with the exact trusted board selector
 * @param {string} [opts.labwiredBoardId] trusted supplier board identity;
 *   a closed profile, mutually exclusive with chip/config overrides
 * @returns {object} boundary-A adapter
 */
export function createLabwiredAdapter (opts) {
  const { wasm } = opts;
  const boot = opts.firmwareBoot !== undefined ? prepareLabwiredFirmwareBoot(opts) : null;
  const boardProfile = boot?.boardProfile ?? (opts.labwiredBoardId !== undefined
    ? prepareLabwiredBoardProfile(opts) : null);
  if (boot && !boardProfile && opts.firmwareOnly !== true) {
    throw new Error('labwired-adapter: explicit flash boot requires firmwareOnly');
  }
  if (boardProfile && (!(opts.firmware instanceof Uint8Array) || !opts.firmware.length)) {
    throw new Error('labwired-adapter: a trusted board requires non-empty firmware bytes');
  }
  const chipYaml = boot ? boot.chipYaml : boardProfile ? boardProfile.chipYaml : opts.chipYaml;
  // FIRMWARE-ONLY: a user's own image on a catalog chip, with no circuit. No
  // header map (so no board_io and no pad traffic), and the image must be an
  // ELF: a raw .bin says nothing about where it loads, and the one default
  // binToElf knows (STM32 flash at 0x0800_0000) is wrong for an nRF (flash at
  // 0) or an RP2040 (XIP at 0x1000_0000) — the core would fetch its reset
  // vector from empty memory and look like broken firmware.
  const firmwareOnly = boardProfile ? boardProfile.firmwareOnly : opts.firmwareOnly === true;
  const pins = boardProfile ? boardProfile.pins : opts.pins ?? (firmwareOnly ? {} : undefined);
  const arch = chipArch(chipYaml);
  // Accept a raw flash image as readily as an ELF. labwired's ARM path ends in
  // `load_elf_bytes` and takes nothing else, while everything lite compiles is
  // a raw image — so without this the heavy tier could only run firmware built
  // by a toolchain lite does not have. See bin-to-elf.js for what is lost
  // (symbols; there were none in a .bin to lose).
  const isAvr = arch === 'avr';
  // A UF2 says where every block loads, so it converts without a guess; a raw
  // .bin does not, and is refused rather than loaded at a made-up origin.
  const inputFirmware = boardProfile && !boot ? Uint8Array.from(opts.firmware) : opts.firmware;
  if (boardProfile && !boot) {
    if (isUf2(inputFirmware)) {
      throw new Error('ESP32-4848S040 UF2 is not qualified: the existing UF2 loader is Cortex-M-only; use Xtensa ELF or merged flash');
    }
    validateEsp32S040Elf(inputFirmware);
  }
  const given = firmwareOnly && !boardProfile && inputFirmware && isUf2(inputFirmware)
    ? uf2ToElf(inputFirmware).elf
    : inputFirmware;
  if (!boot && (firmwareOnly || boardProfile) && given && !isElf(given)) {
    throw new Error('labwired-adapter: firmware-only needs an ELF or UF2 image (a raw .bin carries ' +
      'no load address, and guessing one boots the chip from the wrong memory)');
  }
  const firmwareOpts = isAvr
    ? { architecture: 'avr', loadAddress: opts.firmwareAddress }
    : { loadAddress: opts.firmwareAddress, extraSegments: opts.extraSegments };
  const firmware = boot ? boot.firmware : given
    ? toLoadableElf(given, firmwareOpts)
    : given;
  if (!wasm || !wasm.WasmSimulator) throw new Error('labwired-adapter: opts.wasm must expose WasmSimulator');
  if (!chipYaml) throw new Error('labwired-adapter: opts.chipYaml is required');
  if (!pins || (!firmwareOnly && Object.keys(pins).length === 0)) {
    throw new Error('labwired-adapter: opts.pins is required');
  }

  if (opts.labAir && !opts.softdeviceS110) {
    throw new Error('labwired-adapter: opts.labAir needs opts.softdeviceS110 (the radio that joins the air ' +
      'is the emulated SoftDevice\'s, under its node name)');
  }

  const clockHz = boot ? boot.clockHz : boardProfile ? boardProfile.clockHz : (opts.clockHz ?? 48_000_000);
  const clockHzBig = BigInt(clockHz);
  const names = Object.keys(pins);
  const nrfI2cPins = new Set(opts.nrfI2c?.signals ?? []);
  // Return device responses to the guest inside the same GPIO transaction.
  const maxBatchCycles = nrfI2cPins.size || opts.gpioFeedback
    ? Math.max(1, Math.floor(clockHz / 2_000_000)) : undefined;
  const nrfI2cOnly = opts.nrfI2c?.exclusive === true;
  const i2cBanks = new Map();
  for (const name of nrfI2cPins) {
    const port = pins[name].peripheral;
    if (!i2cBanks.has(port)) i2cBanks.set(port, []);
    i2cBanks.get(port).push(name);
  }
  // Channel index IS the ref's position (documented by watch_logic_signals),
  // so this array is the ch→name table for every edge record.
  const pico2I2cPins = new Set(opts.pico2I2cPins);
  const refs = names.map((n) => ({ kind: 'gpio', peripheral: pins[n].peripheral, pin: pins[n].pin }));

  const systemYaml = boot ? boot.systemYaml : boardProfile ? boardProfile.systemYaml : opts.systemYaml
    ?? generateSystemYaml(opts.name ?? 'bw-labwired', opts.chipPath ?? './chip.yaml', pins);

  const build = () => {
    // Named images for the chip's `image_env` ROM regions (the RP2040's
    // `bootrom`): the browser has no filesystem to read a ROM dump from.
    const instance = wasm.WasmSimulator.new_from_config(systemYaml, chipYaml, firmware, boot ? boot.blobs : opts.blobs);
    // An nRF51 S110 application (micro:bit V1 / Calliope mini) needs the
    // emulated SoftDevice attached before it runs -- on every build, so a
    // reset (which rebuilds) keeps it.
    // A classic-ESP32 Arduino image (arduino-esp32 + FreeRTOS) needs the
    // engine's Arduino boot thunks before it runs — on every build, so a reset
    // keeps them. Symbol-driven: they come from this ELF's own symbol table.
    if (!boot && opts.arduinoEsp32) {
      if (typeof instance.install_arduino_esp32_quirks !== 'function') {
        throw new Error('labwired-adapter: this labwired-wasm build cannot boot an Arduino-ESP32 image');
      }
      instance.install_arduino_esp32_quirks(firmware);
    }
    if (!boot && opts.softdeviceS110) {
      if (typeof instance.attach_softdevice_s110 !== 'function') {
        throw new Error('labwired-adapter: this labwired-wasm build cannot emulate the S110 SoftDevice');
      }
      instance.attach_softdevice_s110(String(opts.softdeviceS110));
    }
    // A shared radio air: joined on every build, after the SoftDevice it
    // belongs to, so a reset (which rebuilds) stays on the same air.
    if (!boot && opts.labAir) {
      if (typeof instance.attach_lab_air !== 'function') {
        throw new Error('labwired-adapter: this labwired-wasm build cannot join a shared radio air');
      }
      instance.attach_lab_air(String(opts.softdeviceS110), opts.labAir);
    }
    // LabWired knows which buses are fully event-scheduled and which still
    // require a peripheral service pass after every instruction.  Use that
    // answer instead of leaving every chip on the exact-but-slow default.
    // Timing-sensitive devices and multi-core machines return 1 here, so this
    // cannot widen a batch that the engine has not declared safe.
    if (typeof instance.recommended_tick_interval === 'function'
        && typeof instance.set_peripheral_tick_interval === 'function') {
      instance.set_peripheral_tick_interval(instance.recommended_tick_interval());
    }
    return instance;
  };
  let sim = build();

  let board = null;
  let serialListener = null;
  let traceListener = null;
  let inInputSync = false;
  let cursor = 0;
  let cycleNow = 0n;
  const stats = { pinChangeCount: 0, advanceToCount: 0, edgesDropped: 0 };

  /** Last (mode, high) published per pin — the board sees edges, not repeats. */
  const published = new Map();
  /** Last routing mode per pin, refreshed with the edges. */
  const routing = new Map();
  /** Last pull config per pin: 'up' | 'down' | null. See refreshPulls(). */
  const pulls = new Map();
  /** True while the pin's OTYPER bit says open drain. See refreshPulls(). */
  const openDrain = new Map();
  /** Last MODER|PUPDR|OTYPER signature per port — the reconfiguration detector. */
  const portConfig = new Map();
  // The S040 circuit bridge is intentionally limited to its five H1 pads.
  // These exact configuration registers have side-effect-free reads; the
  // general read_memory API is a bus read and is NOT an arbitrary MMIO peek.
  const s040Circuit = boardProfile && !firmwareOnly;
  const connectedPins = new Set(boardProfile?.connectedPins ?? []);
  const outputLatch = new Map();
  const nrfI2cOutputs = new Map();
  const matrixOutput = new Map();
  const outputEnabled = new Map();
  const padAdmission = new Map();
  const injectedInputs = new Set();
  let electricalError = null;
  let pico2Direction;

  const cycleToNs = (cycle) => (BigInt(Math.round(cycle)) * NS_PER_S) / clockHzBig;
  const timeNs = () => (cycleNow * NS_PER_S) / clockHzBig;

  /** labwired's routing vocabulary → the board's Thevenin mode names. */
  const modeOf = (name) => {
    const r = nrfI2cPins.has(name) ? (nrfI2cOutputs.get(name) ? 'output' : 'input') : routing.get(name);
    if (s040Circuit && padAdmission.get(name)?.state !== 'gpio') return 'input';
    if (s040Circuit && matrixOutput.get(name) !== 256) {
      if (connectedPins.has(name)) refuseS040Pad(name, 'alternate-function electrical binding is not qualified');
      return 'input'; // no external net; do not manufacture a peripheral drive
    }
    // `af` drives the pad from a peripheral, which is still a driven output as
    // far as the circuit is concerned. `unknown` is reported by families that
    // cannot say; treating it as an input is the safe default — it makes the
    // board solve the node instead of asserting a level we do not know.
    if (r === 'output' || r === 'af') {
      // OTYPER, which `pin_routing` does not report either — recovered from
      // the register snapshot exactly the way the pull is. An open-drain pad
      // driving 1 has LET GO: it is high-Z, and the board (or the internal
      // pull-up, `quasi`) owns the level, not a 3.3 V source. Driving 0 it
      // pulls to ground through the same on-resistance as push-pull, which
      // `pin-model.js`'s `opendrain` already says.
      //
      // `af` is deliberately not covered: an AF pad's level comes from the
      // peripheral rather than ODR, so an open-drain AF (I²C) needs the
      // peripheral's release state, which no accessor reports. Ledgered.
      if (r === 'output' && openDrain.get(name) === true) {
        return pulls.get(name) === 'up' ? 'quasi' : 'opendrain';
      }
      return 'pushpull';
    }
    if (r === 'analog') return 'analog';
    const pull = pulls.get(name);
    return pull === 'up' ? 'input-pullup' : pull === 'down' ? 'input-pulldown' : 'input';
  };

  /** True for every mode where the BOARD owns the pad level, not the chip. */
  const isInputMode = (mode) => mode === 'input' || mode === 'input-pullup' || mode === 'input-pulldown';

  /**
   * The rest level of an undriven pad — what the board should seat it at.
   *
   * An input pad's level is the board's to solve, so what we publish is the
   * PULL, not a read-back: `input-pullup` seats high, `input-pulldown` low,
   * a bare input low. This mirrors `stm32f0-board.js`'s `_publishAll`, which is
   * the point — the two tiers must hand the board the same description of the
   * same pad.
   */
  const restLevelOf = (name) => (!s040Circuit || padAdmission.get(name)?.state === 'gpio') && pulls.get(name) === 'up';

  function refreshRouting () {
    if (!sim.pin_routing) {
      if (s040Circuit) throw new Error('ESP32-4848S040 needs qualified H1 pin_routing');
      return;
    }
    const rows = plain(sim.pin_routing(refs));
    if (s040Circuit && (!Array.isArray(rows) || rows.length !== names.length ||
        rows.some((row, i) => !row || row.peripheral !== refs[i].peripheral || row.pin !== refs[i].pin ||
          !['input', 'output', 'af'].includes(row.mode)))) {
      throw new Error('ESP32-4848S040 engine cannot qualify all H1 GPIOs, including bank 1');
    }
    if (s040Circuit && rows.some((row, i) => row.mode !== (outputEnabled.get(names[i])
      ? matrixOutput.get(names[i]) === 256 ? 'output' : 'af' : 'input'))) {
      throw new Error('ESP32-4848S040 H1 routing disagrees with GPIO direction registers');
    }
    if (!Array.isArray(rows)) return;
    let changed = false;
    rows.forEach((row, i) => {
      if (row && typeof row.mode === 'string' && routing.get(names[i]) !== row.mode) {
        routing.set(names[i], row.mode);
        changed = true;
      }
    });
    return changed;
  }

  /**
   * Publish EVERY pin's current mode and level, the way the light tier's
   * `_publishAll` does after a MODER/PUPDR write.
   *
   * A pad whose CONFIGURATION changed produces no logic edge — nothing on it
   * moved — so the edge stream alone can never tell the board that a pin just
   * became a pulled-up input. That is not hypothetical: `01-blink` configures
   * PA1's pull-up in `main`, AFTER attach, and PA1 is wired to nothing, so it
   * emits no edge for the rest of the run. Without this the board would hold
   * the seat-time description of that pad forever.
   */
  function publishAll (atNs) {
    if (!board) return;
    const sampled = sim.sample_logic_signals ? plain(sim.sample_logic_signals(refs)) : null;
    names.forEach((name, i) => {
      const row = Array.isArray(sampled) ? sampled[i] : null;
      publish(name, !!(row && row.value === true), atNs);
    });
  }

  /**
   * THE PULL-UP THE ROUTING API DOES NOT REPORT.
   *
   * `pin_routing` answers input/output/af/analog and nothing about PUPDR, and
   * labwired's V2 GPIO model does not apply a pull at all: `effective_idr()` is
   * `(odr & push_pull) | (idr & !driven)`, so an undriven input reads its raw
   * IDR latch — 0 — however PUPDR is configured. Left alone, that turns the
   * pulled-up idle button idiom (which is the gallery's ONLY button idiom) into
   * a key that is held down from reset: on 01-blink it printed 23 spurious
   * bytes where the light tier printed none, silently, with the firmware
   * running and the LED blinking correctly the whole time.
   *
   * The register truth IS reachable — `get_peripheral_snapshot(port)` returns
   * the flat V2 struct including `pupdr` — so the pull is read here and handed
   * to the BOARD, which does model pull resistors (`pin-model.js`
   * R_INPUT_PULLUP). The board then solves the pad, and `syncInputs` pushes
   * that solved level back into IDR. That is the same route the light tier
   * takes, and it is why the two tiers now agree.
   *
   * AVR exposes DDR and PORT, while nRF52 exposes one PIN_CNF word per pad.
   * Other families without a supported pull field leave the pad as a plain input.
   */
  function refreshNrfI2cPin(name, snap) {
    const pin = pins[name].pin;
    const config = snap.pin_cnf[pin];
    nrfI2cOutputs.set(name, ((snap.dir >>> pin) & 1) === 1);
    outputLatch.set(name, ((snap.odr >>> pin) & 1) === 1);
    openDrain.set(name, ((config >>> 8) & 7) >= 6);
    const pull = (config >>> 2) & 3;
    pulls.set(name, pull === 3 ? 'up' : pull === 1 ? 'down' : null);
  }

  function refreshPulls () {
    if (s040Circuit) return refreshS040Pads();
    if (!sim.get_peripheral_snapshot) return false;
    let changed = false;
    const perPort = new Map();
    for (const name of names) {
      const port = pins[name].peripheral;
      if (!perPort.has(port)) {
        let snap = null;
        try { snap = plain(sim.get_peripheral_snapshot(port)); } catch { snap = null; }
        perPort.set(port, snap);
        // The port's CONFIGURATION registers, as one signature. This doubles as
        // the change detector for `publishAll`: two accessor calls per drain,
        // against a full routing + republish pass only when the firmware has
        // actually reconfigured something.
        const sig = snap
          ? `${snap.moder}|${snap.pupdr}|${snap.otyper}|${snap.ddr}|${snap.port}|${snap.dir}|${snap.pin_cnf}`
          : 'none';
        if (portConfig.get(port) !== sig) { portConfig.set(port, sig); changed = true; }
      }
      const snap = perPort.get(port);
      // OTYPER travels the same road as PUPDR and for the same reason: the
      // register is in the snapshot, `pin_routing` does not report it, and a
      // family whose snapshot has no numeric `otyper` (F1: CRL/CRH; nRF52:
      // PIN_CNF) reports push-pull rather than acquiring an invented drive.
      const otyper = snap && typeof snap.otyper === 'number' ? snap.otyper : null;
      openDrain.set(name, otyper === null ? false : ((otyper >>> pins[name].pin) & 1) === 1);
      // Classic AVR enables its input pull-up with PORTx=1 while DDRx=0.
      // The LabWired AVR snapshot exposes those exact two latches. It has no
      // pull-down mode, so a clear PORT bit remains a plain high-Z input.
      if (snap && typeof snap.ddr === 'number' && typeof snap.port === 'number') {
        const bit = 1 << pins[name].pin;
        pulls.set(name, (snap.ddr & bit) === 0 && (snap.port & bit) !== 0 ? 'up' : null);
        continue;
      }
      if (Array.isArray(snap?.pin_cnf)) {
        const pin = pins[name].pin;
        const config = snap.pin_cnf[pin];
        if (nrfI2cPins.has(name)) {
          refreshNrfI2cPin(name, snap);
          continue;
        }
        const field = (config >>> 2) & 3;
        pulls.set(name, field === 3 ? 'up' : field === 1 ? 'down' : null);
        continue;
      }
      const pupdr = snap && typeof snap.pupdr === 'number' ? snap.pupdr : null;
      if (pupdr === null) { pulls.set(name, null); continue; }
      const field = (pupdr >>> (2 * pins[name].pin)) & 3;
      pulls.set(name, field === 1 ? 'up' : field === 2 ? 'down' : null);
    }
    return changed;
  }

  function refreshS040Pads () {
    if (electricalError) throw new Error(electricalError);
    let changed = false;
    for (const state of readEsp32S040PadConfiguration(sim)) {
      const { name, pullUp: up, pullDown: down } = state;
      const connected = connectedPins.has(name);
      const prior = padAdmission.get(name);
      const pending = { name, pin: state.pin, connected, function: state.function,
        state: state.gpioFunction ? 'gpio' : 'pending',
        ...(state.gpioFunction ? {} : {
          reason: `IO_MUX function ${state.function} is not GPIO; circuit coupling is suspended until GPIO is selected`,
        }) };
      padAdmission.set(name, pending);
      if (!state.gpioFunction && prior?.state === 'gpio' && connected) {
        // Stop contributing circuit drive before releasing a former input.
        // The explicit external-pad API clears the hold; a synthetic button
        // binding cannot represent this transition and is never constructed.
        if (board?.advanceTo) board.advanceTo(timeNs());
        if (board?.setPin) board.setPin(name, 'input', false);
        published.delete(name);
        releaseS040Input(name);
      }
      // Reset FUNC0 on GPIO40/43/44 is MTDO/U0TXD/U0RXD, not GPIO.
      // Leave these pads electrically isolated while the guest starts, and
      // admit their GPIO coupling only after it writes function 1.
      if (!state.gpioFunction) {
        if (portConfig.get(name) !== state.signature) { portConfig.set(name, state.signature); changed = true; }
        pulls.set(name, null); openDrain.set(name, false);
        outputLatch.set(name, state.outputHigh); matrixOutput.set(name, state.matrixOutput);
        outputEnabled.set(name, state.enabled);
        continue;
      }
      if ((state.outputInverted || state.outputEnableInverted) && connectedPins.has(name)) {
        refuseS040Pad(name, 'inverted GPIO matrix electrical binding is not qualified');
      }
      if (up && down && connectedPins.has(name)) {
        refuseS040Pad(name, 'simultaneous pull-up and pull-down is not qualified');
      }
      if (down && state.openDrain && connectedPins.has(name)) {
        refuseS040Pad(name, 'open-drain with pull-down is not qualified');
      }
      if (!state.inputEnabled && (!state.enabled || state.openDrain) && connectedPins.has(name)) {
        refuseS040Pad(name, 'disabled input-buffer electrical binding is not qualified');
      }
      if (portConfig.get(name) !== state.signature) { portConfig.set(name, state.signature); changed = true; }
      pulls.set(name, up ? 'up' : down ? 'down' : null);
      openDrain.set(name, state.openDrain);
      outputLatch.set(name, state.outputHigh);
      matrixOutput.set(name, state.matrixOutput);
      outputEnabled.set(name, state.enabled);
    }
    return changed;
  }

  function levelOf(name, mode, highIn) {
    // An input pad's level belongs to the board. Publish its pull, so the
    // board does not feed back the level that it injected a moment ago.
    if (isInputMode(mode)) return restLevelOf(name);
    if (nrfI2cPins.has(name) || s040Circuit && openDrain.get(name) && routing.get(name) === 'output')
      return outputLatch.get(name);
    // When SIO is driving, a captured high can still be the external
    // level from before the direction changed. Check the actual output latch.
    if (highIn && pico2I2cPins.has(name) && routing.get(name) === 'output') {
      const pin = pins[name].pin;
      const latch = sim.read_memory(0xd0000010, 4);
      return !!(latch[pin >>> 3] & (1 << (pin & 7)));
    }
    return highIn;
  }

  const publish = (name, highIn, atNs) => {
    if (!board) return;
    const mode = modeOf(name);
    const high = levelOf(name, mode, highIn);
    const prev = published.get(name);
    if (prev && prev.mode === mode && prev.high === high) return;
    published.set(name, { mode, high });
    if (board.advanceTo) board.advanceTo(atNs);      // time first, edge second
    board.setPin(name, mode, high);
    stats.pinChangeCount++;
    if (!inInputSync) syncInputs();
  };

  function sampleNrfI2c() {
    const now = timeNs();
    if (board?.dueDeviceDeadline?.(now)) {
      board.advanceTo(now);
      syncInputs();
    }
    for (const [port, namesOnPort] of i2cBanks) {
      const snap = plain(sim.get_peripheral_snapshot(port));
      for (const name of namesOnPort) refreshNrfI2cPin(name, snap);
    }
    for (const name of nrfI2cPins) publish(name, false, now);
  }

  function drainEdges () {
    const batch = plain(sim.read_logic_edges(cursor));
    if (!batch) return;
    cursor = batch.cursor ?? cursor;
    if (batch.dropped) stats.edgesDropped = batch.dropped;
    if (typeof batch.nowCycle === 'number') cycleNow = BigInt(Math.round(batch.nowCycle));
    const edges = batch.edges ?? [];
    const reconfigured = refreshPulls();
    let pollRouting = opts.gpioFeedback;
    if (opts.pico2FastGpio) {
      // SIO output enable can change while a key already holds the line low.
      // Poll its latch every slice and refresh routing only on a change or an edge.
      const bytes = sim.read_memory(0xd0000030, 4);
      const direction = bytes[0] | bytes[1] << 8 | bytes[2] << 16 | bytes[3] << 24;
      pollRouting = direction !== pico2Direction;
      pico2Direction = direction;
    }
    const routingChanged = (edges.length || reconfigured || pollRouting) && refreshRouting();
    for (const e of edges) {
      const name = names[e.ch];
      if (name === undefined || nrfI2cPins.has(name)) continue;             // never fall through to ch 0
      publish(name, !!e.value, cycleToNs(e.cycle));
    }
    // A reconfiguration moves no pad, so it produces no edge — republish
    // everything, or the board keeps a description the chip has abandoned.
    if (reconfigured || routingChanged) publishAll(timeNs());
    // An event may show the former input level after DIR has changed.
    // Couple these pins from the same register snapshot instead.
    for (const name of nrfI2cPins) publish(name, false, timeNs());
  }

  /**
   * Hand the firmware's UART bytes to the listener.
   *
   * labwired's serial is PULL (`drain_uart_output` returns what has
   * accumulated) while every other adapter here PUSHES a byte at a time. The
   * difference is real but it is not the caller's problem: a host that had to
   * poll one adapter and subscribe to the others would grow a branch per
   * engine, which is the thing boundary A exists to prevent. So this is called
   * wherever the engine has just run, and `onSerial` behaves the same
   * everywhere.
   */
  /**
   * RTT, semihosting and ITM: the other ways firmware prints. The engine
   * captures all three and nothing surfaced them, so a `SEGGER_RTT_printf` or
   * a semihosted `printf` produced a silent console. Drained with the UART, on
   * the same pump; a stream the firmware does not use drains empty.
   */
  const TRACE_CHANNELS = [
    ['rtt', 'drain_rtt_output'],
    ['semihosting', 'drain_semihosting_output'],
    ['itm', 'drain_itm_output'],
  ];
  function drainTraces () {
    if (!traceListener) return;
    for (const [channel, fn] of TRACE_CHANNELS) {
      if (typeof sim[fn] !== 'function') continue;
      let out;
      try { out = sim[fn](); } catch (e) { continue; }   // not attached is not an error
      if (out && out.length) traceListener(channel, Uint8Array.from(out));
    }
  }

  // The module's own LED matrix onto its part (opts.boardMatrix). Metadata
  // every call, pixels only when the engine's `generation` moved.
  let matrixGeneration = null;
  function publishMatrix () {
    const bm = opts.boardMatrix;
    if (!bm || !board || typeof sim.get_display !== 'function') return;
    // A board that can host a module's display (setPartMatrix) takes it
    // whatever the part's kind; otherwise a registered part's state does.
    const state = typeof board.setPartMatrix === 'function' ? null
      : (typeof board.getDeviceState === 'function' ? board.getDeviceState(bm.partId) : null);
    if (typeof board.setPartMatrix !== 'function' && !state) return;
    let meta;
    try { meta = plain(sim.get_display(bm.display, false)); } catch (e) { return; }
    if (!meta) return;
    const gen = String(meta.meta?.generation ?? meta.generation ?? '');
    if (gen && gen === matrixGeneration) return;
    let full;
    try { full = plain(sim.get_display(bm.display, true)); } catch (e) { return; }
    const width = full?.width ?? full?.meta?.w;
    const height = full?.height ?? full?.meta?.h;
    const bytes = full?.bytes;
    if (!Number.isInteger(width) || !Number.isInteger(height) || !bytes) return;
    const n = width * height;
    const brightness = new Float64Array(n);
    const levels = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const b = bytes[i] ?? 0;
      brightness[i] = b / 255;
      levels[i] = Math.round(b * 9 / 255);
    }
    const matrix = { width, height, brightness, levels };
    if (typeof board.setPartMatrix === 'function') board.setPartMatrix(bm.partId, matrix);
    else state.matrix = matrix;
    matrixGeneration = gen;
  }

  function drainSerial () {
    drainTraces();
    if (!serialListener || !sim.drain_uart_output) return;
    let out;
    try {
      out = sim.drain_uart_output();
    } catch (e) {
      return;                       // a UART-less machine is not an error
    }
    if (out && out.length) for (const b of out) serialListener(b);
  }

  function syncInputs () {
    if (!board || !board.readPin) return;
    inInputSync = true;
    try {
      for (const name of names) {
        if (s040Circuit && !connectedPins.has(name)) continue;
        if (s040Circuit && padAdmission.get(name)?.state !== 'gpio') {
          releaseS040Input(name);
          continue;
        }
        // Only pads the firmware is NOT driving take a level from the board.
        const releasedOpenDrain = openDrain.get(name) && outputLatch.get(name) &&
          (s040Circuit && routing.get(name) === 'output' || nrfI2cOutputs.get(name));
        if (!isInputMode(modeOf(name)) && !releasedOpenDrain) {
          if (s040Circuit) releaseS040Input(name);
          continue;
        }
        try {
          if (s040Circuit) {
            const ref = pins[name];
            sim.set_gpio_external(ref.peripheral, ref.pin, board.readPin(name) === 1);
            injectedInputs.add(name);
          } else sim.set_board_io_input(name, board.readPin(name) === 1);
        } catch (e) {
          if (s040Circuit) refuseS040Pad(name, `input binding failed: ${e.message || e}`);
          // A pin with no binding (caller-supplied manifest) is not fatal:
          // it simply cannot be driven. Silence here would be worse than a
          // slow read, so record it once per pin.
          if (!syncInputs.warned) syncInputs.warned = new Set();
          if (!syncInputs.warned.has(name)) {
            syncInputs.warned.add(name);
            stats.unbindablePins = (stats.unbindablePins ?? 0) + 1;
          }
        }
      }
    } finally {
      inInputSync = false;
    }
  }

  function refuseS040Pad (name, reason) {
    if (board && published.has(name)) {
      if (board.advanceTo) board.advanceTo(timeNs());
      board.setPin(name, 'input', false);
      published.delete(name);
    }
    releaseS040Input(name);
    electricalError = `ESP32-4848S040 ${name}: ${reason}; reset required`;
    padAdmission.set(name, { ...padAdmission.get(name), state: 'refused', reason: electricalError });
    throw new Error(electricalError);
  }

  function releaseS040Input (name) {
    if (!injectedInputs.has(name)) return;
    const ref = pins[name];
    try {
      sim.set_gpio_external(ref.peripheral, ref.pin, null);
      injectedInputs.delete(name);
    } catch (error) {
      electricalError = `ESP32-4848S040 ${name}: external pad release failed; reset required: ${error.message || error}`;
      const prior = padAdmission.get(name);
      padAdmission.set(name, { ...prior, state: 'refused', reason: electricalError });
      throw new Error(electricalError);
    }
  }

  function releaseS040Board () {
    const previous = board;
    // Stop coupling immediately, including reentrant notifications from the
    // Board. A failed release must not prevent other pads from being released.
    board = null;
    let firstError = null;
    for (const name of published.keys()) {
      try { previous?.setPin(name, 'input', false); } catch (error) { firstError ??= error; }
    }
    published.clear();
    for (const name of [...injectedInputs]) {
      try { releaseS040Input(name); } catch (error) { firstError ??= error; }
    }
    if (firstError) throw firstError;
  }

  const adapter = {
    sim,
    clockHz,
    systemYaml,
    pins,
    ...(boot ? { firmwareBoot: boot.metadata } : {}),
    ...(boardProfile ? { labwiredBoard: boardProfile.metadata } : {}),
    ...(s040Circuit ? {
      boardElectricalStatus: () => ({ boardId: boardProfile.metadata.id,
        state: electricalError ? 'refused' : [...padAdmission.values()].some(p => p.connected && p.state !== 'gpio') ? 'pending' : 'ready',
        pads: [...padAdmission.values()].filter(p => p.connected).map(p => ({ ...p })),
        ...(electricalError ? { reason: electricalError } : {}) }),
      assertRunnable: () => { if (electricalError) throw new Error(electricalError); },
      releaseBoard: releaseS040Board,
    } : {}),
    /** The chip's `arch:` — the debug target masks the Thumb bit only on 'arm'. */
    arch,
    /** True when built from a user image with no circuit (no header map). */
    firmwareOnly,

    /** Discover engineering-unit channels; absence is not an empty device list. */
    discoverInputs () {
      if (typeof sim.list_inputs !== 'function') {
        throw new Error('labwired-adapter: this backend has no input discovery (list_inputs)');
      }
      const channels = plain(sim.list_inputs());
      if (!Array.isArray(channels)) {
        throw new Error('labwired-adapter: list_inputs returned an invalid channel list');
      }
      if (boardProfile) {
        const touch = channels.filter(row => row.peripheral === 'touch');
        if (touch.length !== 3 || !['x', 'y', 'pressed'].every(key => touch.some(row => row.key === key))) {
          throw new Error('ESP32-4848S040 engine has no complete typed touch input surface');
        }
        return touch;
      }
      return channels;
    },

    /**
     * Apply ONE atomic engineering-unit transaction, without retiring a step.
     * component is the discovered external-device id, not a channel prefix.
     * The engine validates device identity/ranges before applying any row.
     * Never fall back to sequential set_input calls on an older backend.
     * Returns the copied applied rows, useful for a debugger's input receipt.
     */
    setInputs (sets) {
      if (typeof sim.set_inputs !== 'function') {
        throw new Error('labwired-adapter: this backend has no atomic inputs (set_inputs)');
      }
      if (!Array.isArray(sets)) throw new TypeError('labwired-adapter: inputs must be an array');
      // Array.from visits holes too: a sparse request is not a smaller pose.
      const rows = Array.from(sets, (set) => {
        if (!set || typeof set !== 'object' || Array.isArray(set) ||
            Object.keys(set).some(k => !['channel', 'component', 'value'].includes(k)) ||
            typeof set.channel !== 'string' || set.channel.trim().length === 0 ||
            typeof set.value !== 'number' || !Number.isFinite(set.value) ||
            (set.component !== undefined &&
              (typeof set.component !== 'string' || set.component.trim().length === 0))) {
          throw new TypeError('labwired-adapter: each input needs channel, finite value and optional component id');
        }
        return { channel: set.channel, value: set.value,
          ...(set.component === undefined ? {} : { component: set.component }) };
      });
      if (boardProfile) validateEsp32S040Inputs(rows);
      sim.set_inputs(rows);
      return rows;
    },

    attachBoard (b) {
      if (s040Circuit && b !== opts.board) throw new Error('ESP32-4848S040 cannot replace its selected circuit; create a new target');
      if (s040Circuit && typeof sim.set_gpio_external !== 'function') {
        throw new Error('ESP32-4848S040 engine needs explicit external GPIO drive/release');
      }
      board = b;
      published.clear();
      cursor = 0;
      pico2Direction = undefined;
      // Arming the watch RETURNS every ref's current level — pillar 1 (seat
      // all pins) and the ch table in one call, before any edge exists.
      const seated = plain(sim.watch_logic_signals(refs));
      refreshPulls();            // pulls FIRST: the seat mode depends on them
      refreshRouting();
      if (s040Circuit) {
        if (!Array.isArray(seated) || seated.length !== names.length ||
            seated.some(row => !row || typeof row.value !== 'boolean')) {
          throw new Error('ESP32-4848S040 engine cannot sample every H1 GPIO');
        }
        // Admit the complete configuration before publishing any pad. An
        // unknown later H1 function must not leave a partly seated circuit.
        names.forEach(modeOf);
      }
      const atNs = timeNs();
      if (Array.isArray(seated)) {
        seated.forEach((row, i) => {
          const name = names[i];
          const mode = modeOf(name);
          // `value: null` means the engine cannot say (unknown pad). Seat it
          // low rather than skipping: an unseated pin is the bug pillar 1
          // exists to catch, and the board must have a level for every pin.
          const high = levelOf(name, mode, row && row.value === true);
          published.set(name, { mode, high });
          if (board.advanceTo) board.advanceTo(atNs);
          board.setPin(name, mode, high);
          stats.pinChangeCount++;
        });
      }
      syncInputs();
    },

    syncInputs,
    maxBatchCycles,

    advanceNs (deltaNs) {
      if (s040Circuit) {
        if (electricalError) throw new Error(electricalError);
        drainEdges();
      }
      syncInputs();
      const cycles = Number((BigInt(deltaNs) * clockHzBig) / NS_PER_S);
      if (maxBatchCycles) {
        const end = cycleNow + BigInt(cycles);
        while (cycleNow < end) {
          const advanced = sim.step_batch(Math.min(maxBatchCycles, Number(end - cycleNow)));
          if (nrfI2cOnly) {
            cycleNow += BigInt(advanced);
            sampleNrfI2c();
          } else drainEdges();
          if (!advanced) break;
        }
        if (nrfI2cOnly) drainEdges();
      } else {
        if (cycles > 0) sim.step_batch(cycles);
        drainEdges();
      }
      drainSerial();
      publishMatrix();
      if (board && board.advanceTo) {
        board.advanceTo(timeNs());
        stats.advanceToCount++;
      }
    },

    timeNs,

    resetToProgram () {
      const previous = sim;
      sim = build();
      adapter.sim = sim;
      // A flash-boot machine owns a sizeable flash/ROM backing. A successful
      // reset replaces it; keep the previous machine only if rebuilding fails.
      if ((boot || boardProfile) && typeof previous.free === 'function') previous.free();
      published.clear();
      routing.clear();
      pulls.clear();
      openDrain.clear();
      portConfig.clear();
      outputLatch.clear();
      nrfI2cOutputs.clear();
      matrixOutput.clear();
      outputEnabled.clear();
      padAdmission.clear();
      injectedInputs.clear();
      electricalError = null;
      cursor = 0;
      cycleNow = 0n;
      if (board) adapter.attachBoard(board);
    },

    onSerial (cb) { serialListener = cb; },

    /** RTT / semihosting / ITM output: cb(channel, bytes). See drainTraces. */
    onTrace (cb) { traceListener = cb; },

    feedSerial (byte) {
      sim.feed_uart_input(Uint8Array.from([byte & 0xff]));
    },

    /**
     * Publish whatever the engine has produced since the last look, without
     * advancing it.
     *
     * A debug loop steps the simulator itself (one instruction at a time, to
     * compare the PC against breakpoints), so it never goes through
     * `advanceNs` — but the board still has to see the edges those steps
     * caused, and still has to be advanced to the new time. This is that,
     * factored out so a debug target does not have to reach into the
     * adapter's internals or call `advanceNs(0)` and rely on the special case.
     */
    pump () {
      if (!s040Circuit) syncInputs();
      drainEdges();
      if (s040Circuit) syncInputs();
      drainSerial();
      publishMatrix();
      if (board && board.advanceTo) {
        board.advanceTo(timeNs());
        stats.advanceToCount++;
      }
    },

    /**
     * Drain UART bytes explicitly. `advanceNs` and `pump` already do this, so
     * a normal consumer never needs it; it is here for a host that steps the
     * engine by some other route and still wants the console.
     */
    pumpSerial: () => drainSerial(),

    stats,
  };

  return adapter;
}

export default createLabwiredAdapter;
