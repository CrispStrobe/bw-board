# Breadboard machines and experiments in bw-board

Planned on 17 December 2026. All items are open. This page scopes engine work for the
[Brickwright breadboard roadmap](https://github.com/CrispStrobe/brickwright/blob/main/docs/BREADBOARD-ROADMAP.md).
The [circuit editor](https://github.com/CrispStrobe/bw-circuit-ui/blob/master/docs/BREADBOARD-ROADMAP.md)
owns placement and wiring interactions.
[bw-parts](https://github.com/CrispStrobe/bw-parts/blob/main/docs/BREADBOARD-ROADMAP.md)
owns pin geometry. Here the deliverable is an executable model, an observable result and a
test that can distinguish wrong wiring from correct wiring.

P0 starts with the TTL stack, W65C02 music and Z80 text fixtures. P1 extends their
buses and reusable peripherals. P2 and P3 introduce larger systems. P4 covers advanced
designs and feasibility studies. The wired 386DX work continues in parallel.
Dependencies apply to individual tasks. Existing
extraction and simulation paths can run the first fixtures before shared infrastructure is
complete.

## BB-BASE · Shared engine contracts

- [ ] **ENG-01 · P0 · Address selection.** Share a decoder representation across
  [6502](../src/m6502-extract.js), [Z80](../src/z80-extract.js) and
  [8086](../src/i8086-extract.js) behind their current APIs. Record address space, mask,
  register mapping, read/write qualifier, byte lanes and source nets.
  **Done when** each legacy fixture retains its intended map and a sweep agrees with
  runtime lookup for every byte of one 64 KiB map and every read and write of one 256-port
  map. Report conflicting chips, floating selects, uncovered vectors and unsupported glue
  with a witness address or pin.

- [ ] **ENG-02 · P1 · Modules and connectors.** Give nested circuit instances stable
  names, ordered pins, widths, directions, polarity, supply references and a reversible
  path from flattened nets to sockets.
  **Done when** two instances have independent state, the flattened and direct fixtures
  produce identical traces, and swapped lanes, a missing enable and a width mismatch
  change the result or identify the offending connector.

- [ ] **ENG-03 · P2 · Multiple processors.** Schedule two clocks, link events and shared
  bus ownership on one simulation timeline. Bound work per slice, define simultaneous
  event ordering and expose wait reasons.
  **Done when** two unequal clocks complete a bidirectional handshake with identical
  ordered events across three slice sizes, Stop interrupts a stalled transfer, disconnect
  prevents receipt and reset removes pending traffic. Refuse snapshots unless both peers
  and queues are covered.

- [ ] **ENG-04 · P1 · Signal capture.** Reuse the audio mixer and video surfaces.
  Distinguish chip-rendered frames and samples from decoded sync, pixel and analogue
  output signals. Report source, simulation timestamps, sample rate and gaps.
  **Done when** a known tone and raster reproduce expected period, active pixels and frame
  bounds across slice sizes, loss of sync invalidates the frame and a disconnected channel
  cannot replay stale output.

- [ ] **ENG-05 · P1 pilot, P4 expansion · Faster digital execution.** Reuse the [execution policy](EXECUTION-POLICY-AND-OPTIMIZATION.md), event-driven updates and staged memory
  writes. Keep electrical solving, logical netlist simulation and accelerated logical
  execution separately selectable.
  **Done when** a declared supported subset matches the reference digital run at every
  observed edge, write, wait, fault and halt for stack and video fixtures. Compare
  electrical thresholds only on valid settled samples. Reject unsupported timing, floating
  inputs and conflicting drives explicitly. Report throughput, memory and Stop latency
  against the same workload.

## BB-TTL · Continue the wired computer ladder

- [ ] **ENG-06 · P0 · pc115 stack.** Use the [c14 and c15 fixtures](https://github.com/CrispStrobe/bw-circuit-ui/blob/master/docs/LADDERS.md) and
  existing [SAP-1 parts](../src/devices/sap1-chips.js). Preserve 74LS193 pin names for
  PART-02 and UI-01. Idle both clocks high. Invert 74LS189 outputs and decrement before
  the POP read.
  **Done when** clocked PUSH and POP return two distinct values in reverse order, the
  pointer and memory change on the specified edges, reset and four-bit wrap match c14, and
  disabling one count or write strobe fails the trace.

- [ ] **ENG-07 · P0 · pc116 CALL and RET.** After ENG-06, replay c15 control words and
  extend the fixture to nested calls. Place the return PC on the wired stack and load the
  target.
  **Done when** two nested calls return to the exact following instructions with the
  original stack depth, stepping and continuous execution agree, and a damaged microcode
  bit breaks the return. Preserve pc117 and pc118 observations.

- [ ] **ENG-08 · P1 · Flags and memory.** Extend the existing flag and conditional jump
  examples through carry, zero, sign and overflow. Grow the address path to 256 bytes,
  then to 16 bits with external SRAM banks.
  **Done when** arithmetic boundary vectors drive both branch outcomes, writes across page
  and bank boundaries read back independently, and an open high address line exposes
  aliasing or a named fault.

- [ ] **ENG-09 · P2 · Interrupts and peripherals.** After ENG-07 and ENG-08, expose
  decoded I/O, interrupt entry, masking, acknowledge and return.
  **Done when** a timer service writes a visible pixel and a sound register, resumes the
  interrupted instruction stream with saved state restored, and a cut interrupt line
  prevents service.

- [ ] **ENG-10 · P2 · Toolchain and debugger interface.** Supply the instruction encoding,
  microstep boundaries and memory and port trace for the host assembler, debugger and
  later compiler.
  **Done when** hand-encoded and assembled programs agree on stack and branch traces, a
  breakpoint stops before a store, inspection leaves state unchanged and a hand-coded
  subroutine respects the calling convention. Reuse that trace for TTL-07 when the
  compiler is ready.

## BB-MUSIC · W65C02 tracker

- [ ] **ENG-11 · P0 · Combined sound, display and keyboard.** Extend the [AY decode tests](../test/m6502-extract-ay.test.mjs) with an original reset ROM. Select AY-3-8912
  at `$4000/$4001`, TMS9918 at `$6000/$6001` and VIA at `$7000`.
  **Done when** the reference 1 MHz fixture yields VIA output `$55`, 13 lit glyph pixels
  and nonconstant PCM after 11,000 steps. A second fixture scans keys through the VIA,
  changes a sequencer row and changes the tone period. Moving MODE to A1 must identify the
  expected A0 connection. Test invalid BDIR during reads. Record the current VDP
  address-select approximation separately from phase-qualified strobes.

## BB-Z80 · Text computer and modular backplane

- [ ] **ENG-12 · P0 · MC6845 text terminal.** Extend the Searle-style bench with the CRTC
  at `$00/$01`, shared RAM at `$F000`, a licensed or original character set and PS/2
  capture through the input buffer.
  **Done when** guest output produces 40 columns, a 320 × 200 frame and a recognizable
  `$41` glyph. A key reaches RAM and the screen. A redistributable BASIC fixture evaluates
  an expression through that path. Removing CRTC select fails by pin name. State the
  shared-RAM rendering approximation.

- [ ] **ENG-13 · P1 · RC2014-style cards.** After ENG-01 and ENG-02, compose clock, CPU,
  RAM, ROM, MC6850 and swappable input and output cards. Preserve direction-specific
  sharing by 74HC244 and 74HC374.
  **Done when** serial echo and switch-to-LED transfer work in two card orders,
  overlapping output enables are refused and removing the input card changes the guest
  read.

- [ ] **ENG-14 · P1 · Video port decode.** Extend extraction to the TMS9918 already
  supported by [Z80Machine](../src/z80-machine.js). After ENG-01, carry the complete
  select mask into runtime dispatch. The existing extractor reports mirror ranges while
  the machine installs only the base register pair for the ACIA.
  **Done when** the old ACIA select covering `$80–$FF` conflicts at `$98`, connecting
  active-low CS2 to A4 releases `$98/$99` while preserving `$80/$81`, and guest I/O writes
  `$5A` to VRAM through the edited circuit. Check every alias in the mask. Keep legacy
  fixed-port configurations stable.

- [ ] **ENG-15 · P1–P3 · Timer, sound and storage cards.** After ENG-13, expose the
  existing CTC and its interrupt vector, add a standalone AY port decoder and qualify an
  SD or CF path with ENG-33.
  **Done when** timer ticks change the sound sequence, a read restores the saved sequence
  after reset and removing each card breaks its own observation. Share bank and full
  16-bit I/O work with
  [SHEN-0/1](../ROADMAP.md#bill-shen-standalone-machines--independent-compatibility--2026-11-29).
  Keep Z80ALL boot qualification separate.

## BB-VIDEO · Build video from signals

- [ ] **ENG-16 · P1 · Scanned displays.** With ENG-04, progress from an 8 × 8 matrix
  through glyph ROM, MC6845 scan addressing and tile lookup.
  **Done when** each matrix column is active for one eighth of a full scan, one changed
  glyph row alters the expected pixels in every referencing cell, a tile change affects
  one cell and a reversed row select produces a distinguishable frame.

- [ ] **ENG-17 · P2 · Discrete VGA.** Use counters, decode gates, blanking and an
  observable pixel stream.
  **Done when** a documented timing profile matches its line, porch, pulse and frame
  counts over two frames, an invalid divider loses lock and the monitor changes when a
  colour bit is removed.

- [ ] **ENG-18 · P4 · Shared framebuffer, sprites and blitter.** After ENG-05 and ENG-17,
  arbitrate scanout, CPU and 2D copy accesses.
  **Done when** simultaneous requests yield a deterministic grant and wait trace, sprite
  priority and collision pass overlapping fixtures, and clipped and overlapping rectangle
  copies match an independent pixel reference.

## BB-PC · Wired x86

- [ ] **ENG-19 · P2 · 8088 control card.** Extend the existing Tier A fixture with
  extracted 8255, PIT and PIC paths.
  **Done when** a guest reads switches, toggles LEDs from a timer ISR, acknowledges the
  PIC and resumes, while masking or cutting IRQ suppresses toggles. Record logical I/O and
  ALE-latched bus timing independently.

- [ ] **ENG-20 · P2 · Sampling card.** After ENG-01, connect the existing ADC0809 and
  DAC0832 register models to drawn selects and solved board voltages.
  **Done when** two channels produce distinct codes, end-of-conversion changes at the
  modeled deadline, staged DAC data waits for transfer and an analogue loopback matches
  the stated quantization tolerance. Disconnect the reference or transfer line as
  controls.

- [ ] **ENG-21 · P2 · Offline Ethernet.** After ENG-03, expose an extracted NE2000 card on
  each of two PCs using the existing [LAN](../src/net/lan.js).
  **Done when** guest code exchanges a known frame and reply through the receive rings, a
  disconnected link prevents delivery and an overlapping port window names both devices.
  Run entirely offline.

- [ ] **ENG-22 · Parallel · 386DX.** Continue
  [W386-08–12](https://github.com/CrispStrobe/brickwright/blob/main/docs/TARGET-EMULATOR-PERFORMANCE.md#wired-386dx-breadboard).
  Preserve SRAM, POST and COM1 controls.
  **Done when** separate milestone tests cover PIC/PIT access, interrupt acknowledge, ISA,
  DMA grants, locked and pipelined transfers, then DOS and protected mode on the edited
  board. Compare accelerated and clock-stepped memory, waits, ordered transfers and
  faults. Keep Tiny386 and ao486 under W386-13/14.

## BB-CPU · Additional processor families

- [ ] **ENG-23 · P2 · MC68000.** Extend the [serial bench](../src/m68k-machine.js) under
  the [existing SBC plan](https://github.com/CrispStrobe/brickwright/blob/main/notes/product-milestones.md).
  **Done when** a 24-bit map boots from reset vectors, paired byte banks respect UDS/LDS,
  MC6850 echo and debug stepping work, and a wrong lane or odd word access yields the
  expected fault or missing byte.

- [ ] **ENG-24 · P2 · CDP1802 ELF.** Model LOAD, RUN, DMA input, EF switches and Q.
  **Done when** front-panel deposits advance R0 once per accepted byte, the deposited
  program blinks Q and stalled DMA cannot alter memory.

- [ ] **ENG-25 · P3 · Apple-1-style terminal.** Reuse the 6502 and add a
  6820/6821-compatible PIA subset.
  **Done when** an original monitor accepts a strobed key and displays a memory byte, with
  independent ready, busy and lost-strobe tests.

- [ ] **ENG-26 · P3 · 6809.** Add a ROM, SRAM and ACIA trainer.
  **Done when** independent indexed-address, stack and IRQ/FIRQ vectors pass, the monitor
  echoes a byte and a broken vector prevents startup.

- [ ] **ENG-27 · P3 · 8085.** Latch the multiplexed low address on ALE and qualify memory
  and I/O strobes.
  **Done when** a program writes distinct locations and a port, loss of ALE disrupts
  addressing and a selected interrupt reaches its vector.

- [ ] **ENG-28 · P3 · 65C816.** Extend the 65xx bus with bank capture and width state.
  **Done when** reset in emulation mode, native width changes, cross-bank accesses and a
  long call and return pass, while a stuck bank bit aliases two test addresses.

- [ ] **ENG-29 · P4 · Historical trainers.** Qualify an Altair-style 8080 and a 4004
  separately.
  **Done when** the former supports examine, deposit, single-step and a serial loop, and
  the latter demonstrates multiplexed nibble transfers, separate program and data spaces
  and a carry-dependent result. Require a failed strobe test for each.

- [ ] **ENG-30 · P4 · Wider machines.** Evaluate independent PDP-8, PDP-11 and 68020
  profiles.
  **Done when** each enabled profile boots an original fixture and detects a missing
  transfer strobe. Check PDP-8 indirect addressing and 12-bit IOT, PDP-11 byte and word
  MMIO with interrupt return, and 68020 dynamic bus sizing with a 68020-specific
  addressing case. Record blocked targets as open until their own tests pass.

## BB-LAB · Reusable experiment models

- [ ] **ENG-31 · P1 · EEPROM programmer.** Reuse [28C256 edge commits](../src/devices/bus-memory.js) and expose a verified image for another socket.
  **Done when** a wired writer programs and reads back a pattern, the exported bytes boot
  a second fixture and write protection, stuck WE and an address swap between programming
  and verification each reveal a mismatch. Declare any approximation of programming delay.

- [ ] **ENG-32 · P2 · Links.** After ENG-03, connect serial, optical, FSK, parallel
  handshake and packet bridges.
  **Done when** each transports a known payload with bounded timing, loss or corruption is
  visible and a disconnected receiver cannot obtain bytes by a host shortcut.

- [ ] **ENG-33 · P2–P4 · Storage.** Qualify cassette pulse encoding, SPI SD, 8-bit CF and
  floppy adapters independently.
  **Done when** each saves and reopens a known payload through its exposed interface,
  reports missing or malformed media and preserves the original image on a refused write.

- [ ] **ENG-34 · P2–P4 · Audio and DSP.** After ENG-04, test wavetable synthesis, drum
  timing, sampling and vocoding, then FIR, echo and pitch effects.
  **Done when** impulse, tone and envelope fixtures verify tap weights, delay, frequency,
  onset and bounded sample levels per effect. Include silence and clipping controls.

- [ ] **ENG-35 · P2–P4 · Instruments and analogue computing.** Extend existing meter and
  scope acquisition for logic, spectrum and component tests. Exercise integrators, coupled
  differential equations, oscillators and trajectories.
  **Done when** each fixture matches an independent reference at two step sizes within
  published tolerances and invalid acquisition, saturation or solver failure is reported.

- [ ] **ENG-36 · P2–P4 · Control systems.** Reuse shaft, motor, encoder and sensor models
  for PID, PLC scans, CNC stepping and discrete line-following and obstacle-avoidance
  circuits with LEGO mechanisms.
  **Done when** fixed inputs reproduce position, limit and stop traces, and reversing
  encoder polarity or losing a sensor is observable.

- [ ] **ENG-37 · P3–P4 · Arithmetic and unconventional CPUs.** Test BCD, RPN,
  floating-point and mechanical calculators, then relay, transistor, one-bit, bit-serial
  and stack computers.
  **Done when** each has a carry, rounding or stack reference appropriate to its
  architecture, a trace of its physical state changes and a broken contact, clock or carry
  control.

## BB-FPGA · Compare original datapaths

- [ ] **ENG-38 · P4 · TTL graphics computer.** After ENG-05 and ENG-17, build an
  independently designed Gigatron-style datapath.
  **Done when** an original ROM produces a repeatable raster and audio sequence from
  instruction timing and a one-cycle change disturbs the expected sync.

- [ ] **ENG-39 · P4 · RV32I and HDL comparison.** After ENG-10, compare a wired teaching
  CPU and its HDL equivalent, then an RV32I datapath against the existing RISC-V
  interpreter.
  **Done when** matched programs produce the same retired PCs, writes and output traces on
  each supported pair, and an injected decode error identifies the first divergence.
  Report synthesis and physical FPGA evidence separately.

## Completion evidence for each task

For multi-stage tasks, publish the result for each stage independently. A later
card, guest program or compiler cannot block adoption of an already verified
subset. Use the [lab fixtures](https://github.com/CrispStrobe/brickwright/blob/main/docs/BREADBOARD-LABS.md)
for the observable input, output and fault cases in ENG-31 through ENG-37.

Follow [the contributor guide](CONTRIBUTING.md) and check [active work](../LANES.md)
before implementation. Reuse existing models and qualify missing behaviour. Record
provenance and redistribution terms for cores, fixtures, ROMs and fonts. Register
supported targets, device kinds and capability tests together. Keep unsupported devices
and modes explicit.

Add bounded offline tests under `test/` to the normal test command. Check cold reset
twice, positive execution, a discriminating failure and recovery after repair. Record the
circuit, guest and engine revisions, declared fidelity, clock and work limits, expected
values and actual results. Report skipped checks separately. Supply the verified commit
for downstream integration. A host lesson needs its own edited-circuit run at that
revision.
