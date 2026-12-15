# Portable CPU package candidate

`@crispstrobe/cpu-cores` provides one ESM entry point with named exports
for W65C02, NMOS 6502 and Z80, plus TypeScript declarations. The build
stages the existing implementation files and the repository MIT license.
The tarball includes the three CPU cores and has zero runtime dependencies.

## Use from a separate project

From the repository root:

```sh
npm run pack:cpu-cores -- ./out
```

Install that tarball in the consumer project and import the cores:

```sh
npm install --ignore-scripts /path/to/out/crispstrobe-cpu-cores-0.1.0.tgz
```

```js
import {W65C02, NMOS6502, Z80} from '@crispstrobe/cpu-cores';
```

The [package README](../packages/cpu-cores/README.md) shows a memory bus
and a single-instruction example. TypeScript users can import
`MemoryBus`, `NMOS6502Bus` and `Z80Bus` from the same package name.

## External consumer check

Two builds using Node 26.4.0 and npm 11.17.0 on macOS arm64
produced identical tarballs. The package SHA-256 was
`deb914177e3f52371eee56ff21d555f8e9513664cfdd4c63a0177add42964aa0`.

The tarball installed offline into a fresh project as the sole dependency.
The [6502](PORTABLE-6502-PROBE.md) and [Z80](PORTABLE-Z80-PROBE.md)
fixtures used the package import in place of their source imports.
Both matched their source-reference JSON output byte for byte. Deno
2.7.7 type-checked a separate consumer using the declarations from the
installation, including checks for a wrong port callback type and a
machine-layer method on the Z80 core. Each constructor also ran when
loaded by relative URL from the packaged ESM entry point in Deno.

This is a local package candidate. Registry publication, a Brickwright
consumer of this artifact, and machine-level APIs remain separate
milestones.
