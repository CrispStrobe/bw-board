# Wired 386DX reset ROM execution

This candidate runs an original reset ROM on the existing
[386 instruction core](../src/experimental/i80386.js) through the
[386DX bus phases](I80386DX-BUS.md). It starts at the physical reset vector
`0xFFFFFFF0`, far-jumps to `F000:0100`, writes a byte to port `0x80` and
halts. The fixture varies the byte in ROM and verifies that the resolved
POST port sees each value. The CPU has no memory buffer to fall back to.

The opt-in [adapter](../src/experimental/i80386dx-boot-cpu.js) submits
one code byte at a time to the phase bus. It admits the unprefixed 16-bit
forms `JMP FAR ptr16:16`, `CLI`, `MOV AL, imm8`, `OUT imm8, AL`, and
`HLT`. Once all bytes for the current instruction have arrived, the core
decodes and executes it once. The adapter verifies its fetch addresses
against the bytes received on the nets. Data accesses and other opcodes
raise an explicit fault. The phase caller settles the circuit between
`beginPhase(read)` and `endPhase(read)`, following the bus contract.

On `OUT`, the core's callback captures the port and byte. The adapter
drives that transfer in subsequent bus phases. The CPU remains private
and the public snapshot stays at the previous instruction until READY#
acknowledges the write. This lets a caller pause between phases and change
an input while the instruction is in flight. RESET abandons a pending
write and restores the reset state. A fault requires another reset.
The core has already computed the pending instruction's internal state
during a wait, and only the published snapshot represents retirement.

Run the fixture with:

```sh
node --test test/i80386dx-boot-cpu.test.mjs
```

The test drives the boot board, checks the exact fetch sequence and
reads the POST data from the peer's resolved pins. It exercises READY#
waits, reset during a wait, a disconnected data pin, a missing low ROM
alias and an unadmitted opcode. The original fixture bytes are in the
test source. This milestone covers neither memory operands nor a general
wired 386, and its HLT stops instruction execution without emitting a
physical HALT cycle. The test decoder supplies the high and low ROM
windows. A full board with clock/reset timing, address-decode parts,
latches, RAM and an editor-visible PGA component is a later milestone.
