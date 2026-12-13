# Wired 386DX reset ROM execution

This candidate runs an original reset ROM on the existing
[386 instruction core](../src/experimental/i80386.js) through the
[386DX bus phases](I80386DX-BUS.md). It starts at the physical reset vector
`0xFFFFFFF0`, far-jumps to `F000:0100`, writes a byte to port `0x80` and
halts. A second ROM program writes an unaligned dword to four
independently wired 62256 SRAM banks, clears EAX, reloads the dword and
sends the reloaded low byte to POST. The instruction core has no backing
memory buffer to fall back to.

The opt-in [adapter](../src/experimental/i80386dx-boot-cpu.js) submits
one code byte at a time to the phase bus. It admits the real-mode forms
`JMP FAR ptr16:16`, `CLI`, immediate MOV into AL/AX/EAX, direct
`MOV` between AL/AX/EAX and a 16-bit DS offset, `OUT imm8, AL`, and
`HLT`. The operand-size prefix is admitted only on the listed EAX moves.
The phase caller settles the circuit between `beginPhase(read)` and
`endPhase(read)`, following the bus contract.

The adapter fetches the complete admitted instruction from the pins. For
a memory load, it also acquires the direct operand from bus completions
before calling the core. For a store, it collects the data bytes emitted
by the core and submits each physical transfer once. The adapter verifies
both code and operand addresses against the planned transfers. A dword at
`0x0503` crosses a naturally aligned bus word and is submitted as one byte
at `0x0503` and three at `0x0504`. Bus transfers within a word use the
existing byte enables and READY# protocol.

The public snapshot stays at the previous instruction until READY#
acknowledges the final write. RESET cancels a pending transfer and restores
the core's reset state. A physical write already acknowledged by an external
device remains committed. An unsupported instruction or CPU access requires
another reset. ## Reusable board and headless lesson

[`createI80386DXMemoryBoard`](../src/experimental/i80386dx-memory-board.js)
constructs the ideal digital topology with four 62256 SRAMs and four
read-only 28c256 EEPROM models. It maps SRAM from `0x0000` to `0xFFFF`,
ROM from `0xFFFF0000` to `0xFFFFFFFF`, and the default ROM alias from
`0xF0000` to `0xFFFFF`. The decoder selects byte lanes for writes.
The phase controller derives acknowledgement from ADS#, drives READY#,
and pulses the SRAM write-enable line before the CPU retires the bus
transfer. The POST latch samples resolved data at port `0x80`.

Pass `enabled: true` to opt in and `netBackend: 'compiled'` to use the
indexed ideal-net solver. Both modes use the same wiring and device
controllers. Use `stepPhase({reset: true})` before running. The
`runPhases(budget)` limit leaves a waiting or running board resumable.
Pass `holdReady: true` to `stepPhase` to hold an eligible transfer.
Use `editWires` at construction to alter the topology. Memory inspection
returns copied diagnostics. After a circuit fault, construct a fresh
board to run again.

```sh
node scripts/run-i80386dx-memory-board.mjs --experimental
node scripts/run-i80386dx-memory-board.mjs --experimental --compiled
node --test test/i80386dx-boot-cpu.test.mjs
```

The two headless runs check an original ROM that retires seven
instructions, restores `EAX=0x1796C35A`, and outputs `0x5A` once. The
tests compare ordered transfers, all four SRAM lane writes and POST
output across both solvers. They also cover byte and word moves,
unmapped or disconnected ROM/SRAM nets, missing READY#, bounded
resumption, and reset between physical writes. A CPU reset leaves
already acknowledged SRAM writes in place.

This profile uses fixed-width 32-bit memory banks, an ideal address
decoder, and instruction-boundary CPU inspection. It has no physical
PGA component, clock/reset timing qualification, or general wired 386
support. HLT stops instruction execution without emitting a physical
HALT cycle.
