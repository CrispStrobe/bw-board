# bw-board — handover

## Bill Shen retrocomputer compatibility — independent implementation — 2026-11-29

Status: **planned, unclaimed; documentation only**. Owner decision: implement
what we can independently, starting with Z80ALL Rev2/Rev3, functional first and
a separately qualified Circuits representation afterward. No exact reproduction
or redistribution of Bill Shen's schematics, PCB layouts/Gerbers, CPLD source
or programming files, firmware/monitors, CF images, fonts or artwork. Public
availability does not grant redistribution rights. Reference the published
[Z80ALL interface documentation](https://github.com/Plasmode/Z80ALL/blob/main/Z80ALL_rev3/Memory_and_IO_Map.md)
for behavior facts; write original MIT engine/device source, firmware,
fixtures and circuit contracts. Record source URLs, reviewed revisions,
ambiguities, model scope and per-artifact license/provenance; do not copy
upstream implementation or automatically fetch, cache or vendor original
assets. Optional lawful user-supplied media remains local and non-bundled.
A separate owner decision and rights review would be needed to change this
boundary. CP/M CCP/BDOS already separately admitted under the 2022 DRDOS
grant retains its notices and provenance; new board firmware is ours.

Engine responsibilities: reuse the Z80 CPU and debugger and PS/2 generator,
but provide a bank-aware bus with full 16-bit I/O and independently modeled
CPLD logic, 128 KiB SRAM, writable text/glyph video memory, keyboard status
and vertical-blank IRQ, and CF/ATA in 8-bit mode. Reuse shared storage logic
only after qualifying its 8-bit semantics. Keep legacy Z80 profiles,
flat-memory users and CPU/debug contracts intact; qualify checkpoints,
timing domains and provider selection for the new target separately. An
original firmware path must cold-boot real CP/M from emulated CF, not hide
behind the existing host BDOS trap or RAM-disk BIOS. Expose meaningful
device state for reusable parts and wiring-derived machine extraction; never
let an unsupported circuit silently become a known preset. Behavioral
operation is not a pin-, pixel-cycle- or electrical-fidelity claim.

See [engine roadmap](ROADMAP.md#bill-shen-standalone-machines--independent-compatibility--2026-11-29)
for test gates and later **65ALL**, **VGA65**, **VGARC** and **ZRC512** targets.
Each revision has a separately documented compatibility/provenance contract.
The application-side [Brickwright PLAN](https://github.com/CrispStrobe/brickwright/blob/main/PLAN.md)
owns Machine Manager, Widgets, debugger UI and bilingual lessons; bw-circuit-ui
owns editor rendering and circuit interaction. Qualified engine work lands
here before exact-SHA downstream adoption. No new lane, package pin,
implementation or shipped capability is claimed by this plan; existing
priorities and ownership remain unchanged.

The active x86 source-unit checkpoint and next implementation contracts are in
[docs/X86-NEXT-LANES.md](docs/X86-NEXT-LANES.md#unconnected-source-units-and-concrete-next-work).

## ACK language execution work — planned, 2026-11-29

Follow [docs/ACK-LANGUAGE-PLAN.md](docs/ACK-LANGUAGE-PLAN.md) for the engine
part of the coordinated ANSI C, Pascal, Modula-2 and BASIC work. Begin with
reproducible DOS86/CP/M guest evidence using the existing ACK fork and service.
Keep compiler acceptance, actual machine execution and consumer deployment
separate. This checkpoint is documentation only; engine repairs require a
demonstrated guest failure and a focused regression before downstream adoption.

## Current circuit/instrument work — 2026-10-15

This repository owns the shared numerical engine, component behaviour and
engine-side instrument authority. Circuit import/export, CLI policy and GUI
instruments belong in `bw-circuit-ui`; Brickwright Lite consumes both through
exact Git-SHA npm packages, not tracked engine copies. Source qualification,
consumer adoption and deployed-application evidence are separate claims.

The ordered [circuit/instrument campaign](https://github.com/CrispStrobe/bw-circuit-ui/blob/master/docs/CIRCUIT-INSTRUMENT-NEXT.md)
starts from the qualified bounded LM741 CLI source, then qualifies the actual
installed consumer, runs a fresh stratified regression, repairs demonstrated
causes, and proves a bounded instrument-realism improvement. The upstream
six-case nominal-model result is complete; later stages must carry their own
package identities, raw observations and acceptance results. Historical corpus
totals are not a current-head resweep or physical-device certification.

For the engine, the next implementation is driven by a minimal reproduced
failure and an independent oracle, not a target match percentage. Preserve
work limits, refusal reasons, current conventions and explicit model domains.
Missing physics, unsupported models and unavailable independent inputs remain
named gaps; never convert them to plausible readings or numerical passes.
Changes to `mna.js` still require their specification and independent oracle
tests in the same lane. `LANES.md` controls ownership and qualification.

Read current inventory and dependency facts from `DEVICE-CENSUS.md`,
`package.json` and the exact source's CI records. There is no blanket claim that
the old circuit-parity inventory completes the current engine or all imports.

## Historical circuit-parity snapshot

The inventory, blockers and ownership lists below are retained from the early
circuit-parity campaign. Their counts are historical, their session labels are
not live assignments, and “vendored” describes the retired copy architecture.
Recheck source and the current ledger before reopening any listed item.

**Complete for the circuit-parity campaign.** 98 part kinds, 1159 tests, 0 dependencies.
Vendored into brickwright-lite. All items from the target inventory implemented except
power supply CC mode (blocked on mna.js, spec filed).

**Recorded next campaign: `ROADMAP.md` (2026-08-23)** — engine correctness fixes,
sparse solver with factorization reuse, adaptive transient, true small-signal AC, model
depth, scheduled device events. The mna.js items have their spec-updates filed
(`referenced-device-drives`, `sparse-lu-factor-reuse`, `adaptive-transient`,
`shockley-junction-limiting`, `ac-small-signal`). Licence rulings for solver work are
in `ROADMAP.md` §"Backends and licence policy" — read them before importing anything.

### What is done

- **Core engine**: closed-form solver + MNA with Newton-Raphson. 70 ngspice oracles +
  55 Python oracles + RC/555 cross-validation (within 3-5% of analytic).
- **98 part kinds** across 12 device modules:
  - Built-in (31): passives, semiconductors, MCU, displays
  - Logic ICs (20): full 74HC family via chip-composer + CD4017/CD4511
  - Sensors (8): ultrasonic, PIR, tilt, flex, force, gas, ambient light, phototransistor
  - Power (8): batteries (9V/AA/coin), LM7805, LD1117V33, vreg, fuse
  - Actuators (7): DC motor (+encoder), servo, stepper, solenoid, vibration, relay
  - Analog ICs (5): 555, 556, LM393, LM339, TIP120
  - Other (19): H-bridge, gates, FFs, Darlington, optocoupler, light bulb, etc.
- **Scope channels**: fixed sim-time cadence, (min,max) decimation, NaN for unwritten,
  current channels at display rate. Adopted into boundary-B v2.
- **Device state readout**: `getDeviceState(partId)` for bw-cfront assertions.
- **74HC595 FSM**: shift/latch/OE, tested with 0xA5 oracle.
- **advanceTo runs device updates**: timed transitions (relay, motor, echo) fire correctly.
- **Non-convergence reporting**: `getWarnings()` surfaces MNA divergence as danger.
- **input-pullup PinMode**: 35kΩ, adopted into boundary A.
- **Serial debug target**: UART baud-not-modelled stated in capability matrix.
- **Engineering bar** (3/4 classes): property/fuzz, determinism, perf budgets.
- **Conformance**: 10/10 against real emu8051-stc WASM.
- **Performance**: advanceTo 233K/s, setPin 184K/s, branchCurrent cached 7.6M/s.
  Meter cliff: 8.0K edges/sec = 1.1× real time. Display-rate sampling is load-bearing.

### What is blocked

See `BLOCKED.md`:
- vsource current-limit (mna.js, coordinator)
- Headless live E2E (Playwright, memory constraint)

### What is NOT ours

- mna.js internals (coordinator)
- Cube name mismatch (bw-circuit-ui: rename `ledcube` → `led_cube`, remove filter)
- Rung 8 ladder (ucsim-stc)
- Gallery example assertions (bw-cfront — our capabilities are now unblocked for them)

## Standing rules

- **Push at every checkpoint.** Work in a process is one OOM away from never having happened.
- **No heavy native builds while the fleet runs.** Check `free -m` first.
- **No competitor names in committed content** including commit messages.
- **Diff files you didn't edit before committing.** `git add <specific files>`, never `-A`.
- **Never return a plausible 0 when the answer is "not available".** Refuse with a reason.
- **Non-convergence must be reported, never returned as a plausible answer.**
- **A fallback silently worse than the real thing is a bug, not resilience.**
