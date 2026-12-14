# Pico 2 and native supplier integration — 2026-12-14

This candidate joins native supplier `c584734bbe72fc962e8a089b7de97614262afad9`
with the existing Pico 2 producer
`88aa7696e7a6d160e709b6a8c3de02927f73274b`. The source tree is
`f857e3561afbe613026b4596d06b2c08afd948a0`. The only runtime changes from
the native supplier are the four original Pico 2 GPIO files; their Git blobs
remain byte-identical to the original producer. All other runtime files,
including the 6502 implementation, are unchanged.

[Claim #879](https://github.com/CrispStrobe/bw-board/pull/879) was merged to
master before integration. No owner PR existed for `feat/pico2-wired-circuit`.
Current master already contained the native supplier, and none of these four
files had changed since the Pico 2 branch point. The narrow producer retains
master's coordination ledger as metadata. It does not import the later COM1
runtime; normal upstream merge ancestry preserves that independently completed
work. The adopted source commit and its later upstream merge must be reported
separately.

## Observed results

| Check | Result |
| --- | --- |
| New Pico 2 bridge/adapter contracts | 6 passed, no skips |
| New and adjacent bridge, chip, nRF I2C, target, board-kind and CI-event contracts | 164 passed, no skips |
| Actual compiled firmware matrix | 15 routes, 78 scenarios, zero failures |
| Original native supplier, same actual BMP280 input | Refused by name: `chip-unmapped` for `pico2` |
| Only the routing adapter restored to its prior bytes | Exactly the two no-edge feedback contracts fail; the other four new contracts pass |
| Same routing rollback with actual BMP280 firmware and real WASM | Program reports `SENSOR ERROR`; unchanged verifier rejects it |

The compiled matrix runs all packaged CrispBASIC, Logo and Cowgol programs for
BMP280, servo, 20×4 LCD, SSD1306 and SH1106 circuits. It retains two cold boots
per route and the original device-specific negative scenarios: missing device,
bad sensor identity, display data NACK, missing servo signal, held SCL and held
SDA. It checks actual UART results, I2C ACKs and bytes, framebuffer contents,
servo pulse width/period and motion, released lines and blank faulted displays.
No deadline, assertion or scenario was shortened.

The six new upstream tests distinguish metadata and JavaScript call contracts
from this real-engine proof. They cover the admitted RP2350 pads, physical
controller selection, retained attachments, rail exclusion, unsupported-pad
refusal, direct and level-shifted I2C direction changes without a logic edge,
and the ordinary GPIO path. A repeated low pad value cannot substitute for
publishing the change between input and output.

These are local results. Complete exact-head hosted CI, vector/corpus and
Harris gates remain required before upstream landing. The source checks do not
claim browser rendering, physical hardware timing or a new COM1 qualification.

## Inputs and evidence

`source.json` binds the source tree, four original source blobs and measured
results. The local merge identity is an input observation; publication through
GitHub object APIs may assign a different commit identity with the same source
tree. `source-inputs.json` records SHA-256 digests of the unchanged app verifier,
its helpers, circuit/firmware inputs and real WASM/glue used in the private
harness. Source and firmware files were copied from the current Brickwright
integration worktree before execution.

The real LabWired assets came from Brickwright's assembled production artifact
16725495096, Build run 49229106907, source merge
`ffafb4e00f569cb24ca30116c44f73779327067a`. Its original ZIP SHA-256 is
`f35c388337383efae9b71791b38403f31254a675b759d472f4cb889d91668854`.
Only the selected assets were extracted to the isolated harness; they are not
republished here. `board-loader.mjs` resolves all `bw-board` package imports
to the explicit candidate source, including imports made by Circuit UI.
The positive run does not set `BW_ADAPTER_CONTROL`. That separate input is
used only to inject the old routing adapter for the documented negative proof.

`real-matrix.jsonl` contains every route's result and the final 15/78/0 census.
The corresponding stderr file contains only Node's experimental-loader notice.
The three TAP files retain the six-test, adjacent and deliberate rollback
results. The two negative logs retain the actual original-supplier refusal
and routing-rollback failure. Historical failure outputs remain failures.

## Reproduction

Prepare an isolated directory with the source/firmware paths recorded in
`source-inputs.json`, the two recorded real LabWired assets at
`packages/scratch-gui/static/labwired/`, and the ordinary installed app
dependencies. Copy the unchanged app scripts and helpers under their recorded
paths. Point the resolver at the exact candidate source; do not rewrite an
installed supplier in place.

```sh
BW_BOARD_SOURCE=/path/to/exact/bw-board \
NODE_OPTIONS='--experimental-loader=/path/to/harness/board-loader.mjs' \
node scripts/verify-crisplib-display-sensor-servo-matrix.mjs pico2
```

The upstream contract selection is:

```sh
node --test \
  test/labwired-pico2.test.mjs test/labwired-bridge.test.mjs \
  test/labwired-chips.test.mjs test/labwired-nrf-i2c.test.mjs \
  test/labwired-target-surface.test.mjs \
  test/labwired-microbit-variant-factory.test.mjs \
  test/labwired-microbit-variant.test.mjs test/labwired-microbit-matrix.test.mjs \
  test/labwired-avr-policy.test.mjs test/labwired-esp32s040.test.mjs \
  test/board-kinds.test.js test/ci-full-qualification.test.mjs
```

For the isolated rollback proof, extract `src/labwired-adapter.js` from the
native base into a temporary file and set `BW_ADAPTER_CONTROL` to that file.
The resolver preserves the original module URL and every other candidate
source file. Run the new contracts, then run the unchanged actual verifier
with `pico2 bmp280`, the recorded CrispBASIC ELF and `cold-boot-1`. Both
commands must fail with the recorded behavioral mismatch. Unset the control
to restore ordinary candidate resolution.
