# Portable Z80 CPU probe

`scripts/probe-portable-z80.mjs` runs the existing instruction-stepped Z80
core in an in-memory bus. An authored fixture exercises LDIR, indexed
addressing, CALL and RET, 16-bit I/O port addresses, and the EI latch.
It checks the instruction cycle counts, final registers and RAM, and the
order of data and port accesses. The JSON result includes the complete
memory and port trace. Interrupt delivery and machine profiles such as
CP/M and Spectrum have their own qualification.

## Run and compare

```sh
node scripts/probe-portable-z80.mjs > node.json
deno run --no-config scripts/probe-portable-z80.mjs > deno.json
bun scripts/probe-portable-z80.mjs > bun.json
cmp node.json deno.json
cmp node.json bun.json
```

Node 26.4.0, Deno 2.7.7 and Bun 1.4.5 on macOS arm64 produced identical
results. The SHA-256 of the JSON line was
`bfd639d04b03ec270572c6db09802cdd1b468ac2de67a0936f6a3f29d15615b6`.

## Build standalone macOS arm64 executables

```sh
deno compile --no-config --target aarch64-apple-darwin \
  --output portable-z80-deno scripts/probe-portable-z80.mjs
bun build --compile scripts/probe-portable-z80.mjs --outfile portable-z80-bun
```

After relocation, both executables ran with an empty environment except
for `PATH=/usr/bin:/bin` and matched the reference output byte for byte.
The uncompressed Deno executable measured 79,114,082 bytes and the Bun
executable measured 89,176,578 bytes. Bun also matched Node on the
W65C02 and NMOS 6502 fixture in source and standalone form.
See the [6502 probe](PORTABLE-6502-PROBE.md) for its reference receipt.

The probe covers runtime compatibility and executable size for this
fixture. Sustained throughput, distribution licensing, installation on
other targets, and a public package API are separate checks.
