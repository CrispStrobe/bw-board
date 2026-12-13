# Experimental Intel386 DX bus with dynamic sizing

This is the first non-pipelined bus phase slice of the
[wired 386DX plan](https://github.com/CrispStrobe/brickwright/blob/main/docs/TARGET-EMULATOR-PERFORMANCE.md#wired-386dx-breadboard).
It models one outstanding transfer on a 32-bit bus with dynamic 16-bit
sizing, memory code, memory data and I/O read/write status. The host
supplies the transfer and the processor reset input. The ROM fixtures read
the reset-vector address through connected 32-bit and 16-bit digital nets.

## Clock and wire contract

Call `part()` for the ideal digital terminals, `submit()` for a physical
transfer and `beginPhase(read)` for the outputs. Drive them into
`DigitalCircuit` and settle the nets before calling `endPhase(read)`.
The return is either a completed transfer or `null`. The read callback
samples the resolved nets. The result value is unshifted and little-endian.

T1 drives A2–A31, active-low byte enables and status, and asserts ADS#.
T2 keeps the address and status stable and samples READY# at the end of
phase two. An unacknowledged T2 repeats. CPU data pins float during reads.
Every external data line must be defined when acknowledging a read, even
when some byte enables are inactive. Writes drive all 32 data lines from
T1 phase two through phase one of the following state after acknowledgement.
These rules follow sections 5.2.6 and 5.4.3.2 and figures 5-11 through 5-13
of the [Intel386 DX datasheet](https://datasheets.chipdb.org/Intel/x86/386/datashts/23163011.pdf).

The bus accepts one to four consecutive byte lanes within one aligned
word. Instruction-side decomposition of operands that span multiple
words belongs to the future CPU adapter.

An acknowledged BS16# cycle uses D0–D15. Upper-only writes mirror the
upper logical data on those pins even before the target asserts BS16#.
When both halves are enabled, the first acknowledgement transfers the
lower bytes and a new T1 carries the same address with BE0#/BE1#
deasserted. The target must acknowledge READY# and assert BS16# again.
Only the last acknowledgement returns a request completion. A target
observes and commits its physical writes at each acknowledgement.
The completion's wait count sums the repeated T2 periods across both
beats. The remap follows sections 5.3.4 and 5.4.3.3, figure 5-14, and
table 5-1 of the datasheet above.

RESET cancels a pending transfer, drops any latched partial read and
recovers from a circuit input fault. It cannot undo writes already
acknowledged by an external device. The phase caller owns clock ordering
and the power-on delay. CLK2 pulse widths, reset self-test, idle
electrical characteristics, a full PGA pinout, interrupt acknowledge,
HOLD/HLDA, LOCK#, and address pipelining need separate qualification.

## Verification

Run `node --test test/i80386dx-bus.test.mjs`. The fixture uses
`DigitalCircuit` and an original constant ROM responder. It checks the
active-low lane signals, the fetched bytes, READY# holds, write-data
holdover, upper-lane duplication, both beats of a split transfer and reset
cancellation. Disconnecting a ROM data line must produce a floating-net
fault at acknowledgement.
