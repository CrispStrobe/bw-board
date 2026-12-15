# Portable 6502 CPU probe

`scripts/probe-portable-6502.mjs` runs the existing W65C02 and documented-opcode
NMOS 6502 cores with an authored RAM/ROM fixture. It uses standard JavaScript
modules and an in-memory bus. The fixture checks reset, IRQ masking and
delivery, a page-crossing load, a subroutine, read/modify/write bus order and
return from interrupt. It emits one JSON line containing final registers,
instruction cycles, memory output and the complete bus trace for each core.

## Run and compare

From the repository root:

```sh
node scripts/probe-portable-6502.mjs > node.json
deno run --no-config scripts/probe-portable-6502.mjs > deno.json
cmp node.json deno.json
```

On macOS arm64, Node 26.4.0 and Deno 2.7.7 both produced this SHA-256:
`322b3b6074158f4c8a4167b458d7fd0bc1fccf15ea5f21b78baf54543a54a91c`.

## Build a standalone executable on macOS arm64

Deno 2.7.7 builds directly from the module:

```sh
deno compile --no-config --target aarch64-apple-darwin \
  --output portable-6502-deno scripts/probe-portable-6502.mjs
```

For Node, use the official Node 26.4.0 executable and bundle the probe first.
This example uses Deno's bundler:

```sh
deno bundle --no-config --format=cjs --output probe.cjs scripts/probe-portable-6502.mjs
printf '%s\n' '{"main":"probe.cjs","output":"portable-6502-node","disableExperimentalSEAWarning":true}' > sea.json
node --build-sea=sea.json
codesign --force --sign - portable-6502-node
```

The Homebrew Node executable on the test Mac lacked the required SEA fuse.
The verified upstream Node executable built successfully. macOS required the
generated executable to be signed before it would launch. The examples use
local ad hoc signing. A distributed macOS release needs its own signing and
installation qualification.

Both generated binaries ran after relocation with an empty environment
except for `PATH=/usr/bin:/bin`. Their results matched the interpreted
runs byte for byte. The uncompressed Deno binary measured 79,114,082 bytes,
and the signed Node binary measured 143,565,360 bytes.

These results cover the authored fixture on macOS arm64. Other architectures,
installation, complete opcode conformance and comparisons with Bun, QuickJS
and Porffor remain separate qualification tasks.
