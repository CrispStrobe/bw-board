# QuickJS standalone CPU probes and throughput comparison

QuickJS 2026-06-04 ran the 6502 and Z80 probes in its interpreter and
as standalone macOS arm64 executables. The stock QuickJS runtime was
built with Apple Clang 17.0.0 using one Make job and the release defaults.
The binaries link the QuickJS archive and macOS system libraries.
Both emitted the Node 26.4.0 reference traces byte for byte after
relocation with only `PATH=/usr/bin:/bin` in the environment.
[QuickJS release and documentation](https://bellard.org/quickjs/)

| Fixture | Executable size | Verified output |
| --- | ---: | --- |
| W65C02 and NMOS 6502 | 1,053,592 bytes | [6502 trace](PORTABLE-6502-PROBE.md) |
| Z80 | 1,053,528 bytes | [Z80 trace](PORTABLE-Z80-PROBE.md) |

## Reproduce the builds

Build QuickJS with `make -j1 qjs qjsc libquickjs.a`. From the board
repository, set `QJS` to the QuickJS source and build directory and run:

```sh
set -e
mkdir -p out
for cpu in 6502 z80; do
    source_file="scripts/probe-portable-$cpu.mjs"
    node "$source_file" > "out/$cpu.node.json"
    "$QJS/qjs" -m "$source_file" > "out/$cpu.qjs.json"
    "$QJS/qjsc" -e -m -o "out/$cpu.c" "$source_file"
    clang -O2 -Wl,-dead_strip -I "$QJS" "out/$cpu.c" "$QJS/libquickjs.a" \
      -lm -pthread -o "out/probe-$cpu"
    "out/probe-$cpu" > "out/$cpu.standalone.json"
    cmp "out/$cpu.node.json" "out/$cpu.qjs.json"
    cmp "out/$cpu.node.json" "out/$cpu.standalone.json"
done
```

The same `qjsc` and runtime archive must be used together. The
[QuickJS documentation](https://bellard.org/quickjs/quickjs.html#Executable-generation)
describes the generated C and version-specific bytecode format.

## Compare fixed CPU loops

`scripts/bench-portable-cpu.mjs` uses in-memory instruction loops.
Each core warms up for 25,000 loop iterations and measures 250,000
iterations on a fresh instance. W65C02 executes 1,000,000 instructions
and Z80 executes 750,000. The script asserts the final address,
accumulator, RAM write and guest cycle count before reporting time.

Run it directly with Node, build it with the same QuickJS commands as
above, or compile it with `porf -j1 scripts/bench-portable-cpu.mjs -o bench-porffor`.
Each command prints two JSON records with a loop duration in milliseconds.

Three fresh processes per engine ran in rotating order on macOS arm64.
All nine runs agreed on the amount of work and the guest results.
The process CPU time also includes runtime startup and warmup. Its
samples were collected from child process user and system time.

| Runtime | W65C02 wall ms, median | Z80 wall ms, median | Process CPU ms, samples |
| --- | ---: | ---: | --- |
| Node 26.4.0 | 49 | 43 | 211.0, 214.9, 204.3 |
| Porffor alpha 27 | 388 | 301 | 549.8, 579.5, 576.9 |
| QuickJS 2026-06-04 | 3,407 | 2,363 | 4,092.3, 4,230.6, 4,230.3 |

The process CPU medians were about 2.7 times Node's for Porffor and
20 times Node's for QuickJS. Host load affected the wall times. The
result covers these instruction loops only. The runtime choice for
interactive machines still needs media, I/O and responsiveness checks.
