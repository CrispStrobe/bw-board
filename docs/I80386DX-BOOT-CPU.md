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
another reset. The fixture drives each SRAM write strobe from the decoded
ADS#/READY# phase before the CPU publishes completion. The SRAMs use the
same registered 62256 device model and digital bus adapter used in the
Harris circuit.

Run the fixture with:

```sh
node --test test/i80386dx-boot-cpu.test.mjs
```

The tests check the physical fetch sequence, resolved POST data, byte and
word moves, the unaligned dword round trip, and distinct writes on all
four SRAM lanes. Negative cases exercise wait-state retirement, reset
between writes, disconnected ROM and SRAM pins, missing low ROM alias,
a segment-limit violation and an unadmitted opcode. The original fixture
bytes are in the test source. HLT stops instruction execution without
emitting a physical HALT cycle. The test decoder and write strobes are
fixture logic. The reusable circuit board, full PGA pinout, actual
clock/reset timing, general instruction execution and editor integration
still need qualification.
