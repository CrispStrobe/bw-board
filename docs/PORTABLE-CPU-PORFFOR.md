# Porffor native CPU probe pilot

Porffor alpha 27 (`09fd45a`) built the 6502 and Z80 probes on macOS
arm64 using Apple Clang 17.0.0. Both probes imported the existing CPU
modules unchanged. Their reference outputs came from Node 26.4.0.
[Porffor alpha 27](https://github.com/CanadaHonk/porffor/releases/tag/alpha-27)

From the repository root, build and run each probe:

```sh
for cpu in 6502 z80; do
    node "scripts/probe-portable-$cpu.mjs" > "$cpu.node.json"
    porf -j1 "scripts/probe-portable-$cpu.mjs" -o "portable-$cpu"
    "./portable-$cpu" > "$cpu.native.json"
    cmp "$cpu.node.json" "$cpu.native.json" || exit 1
done
```

With the executables moved to a directory of their own and
`PATH=/usr/bin:/bin`, both emitted the reference traces byte for byte.
The traces cover the ordered CPU memory and port callbacks, final CPU state,
and cycle counts described in the [6502](PORTABLE-6502-PROBE.md) and
[Z80](PORTABLE-Z80-PROBE.md) probe notes.

| Fixture | Native Mach-O size | Output SHA-256 |
| --- | ---: | --- |
| W65C02 and NMOS 6502 | 697,088 bytes | `322b3b6074158f4c8a4167b458d7fd0bc1fccf15ea5f21b78baf54543a54a91c` |
| Z80 | 548,128 bytes | `bfd639d04b03ec270572c6db09802cdd1b468ac2de67a0936f6a3f29d15615b6` |

## Reproduce the emitted C

```sh
for cpu in 6502 z80; do
    porf c "scripts/probe-portable-$cpu.mjs" -o "probe-$cpu.c" || exit 1
    clang -O2 "probe-$cpu.c" -lm -o "from-c-$cpu" || exit 1
    "./from-c-$cpu" > "$cpu.from-c.json"
    cmp "$cpu.node.json" "$cpu.from-c.json" || exit 1
done
```

Two emissions of each C file from the same source revision were
byte-identical. Directly compiling that C and running both outputs
also reproduced the reference traces.

| Emitted file | SHA-256 |
| --- | --- |
| `probe-6502.c` | `07a26076fc78fabd2e9ea49fab424416c85a59e2597f62130f2ce0b3796518db` |
| `probe-z80.c` | `ce1490914de257a1b9362544ca47d6838a0f8d371c2e71109e8578fb966d111b` |

This pilot covers the authored CPU probes on macOS arm64. Full opcode
conformance on the compiled path, sustained throughput, and qualification
on other operating systems remain open.
