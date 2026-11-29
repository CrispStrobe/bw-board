# ACK language execution plan

Status: proposed plan and ownership scope; review candidate, 2026-11-29.
Source inspected: `7edad380200f800fd42b4fee6c859d1cf908db33`.

This is the engine part of the
[Brickwright ANSI C, Pascal and BASIC plan](https://github.com/CrispStrobe/brickwright/blob/main/docs/ACK-LANGUAGE-PLAN.md).
The existing [CrispStrobe/ack fork](https://github.com/CrispStrobe/ack) owns compiler
work; its [integration plan](https://github.com/CrispStrobe/ack/blob/default/doc/BRICKWRIGHT-PLAN.md)
records upstream provenance and compiler qualification. Keep this work in the
existing repositories. Cross-repository plan links name the intended default-branch
destinations; the coordinated changes may initially be under review.

## Ownership and current evidence

`bw-board` owns instruction execution, machine state, loaders and supported
hardware behaviour. Brickwright owns the editor, compile-service client and
application-level DOS/CP/M routing. `brickwright-media-lab` owns redistributable
samples, build recipes, hashes and captured execution evidence. A compiler
response is not an engine acceptance result.

ACK already has two useful integration points:

| Target | Existing repository evidence | What it establishes |
| --- | --- | --- |
| `msdos86` | [Media-lab ACK project](https://github.com/CrispStrobe/brickwright-media-lab/tree/main/projects/ack), including Pascal, C and Modula-2 samples run through `scripts/run-dos.mjs` | Specific 8086 DOS programs ran. The recorded Pascal sample also reports an `OUTPUT` close diagnostic; retain that observation until a fresh run diagnoses it. |
| `cpm` | [Brickwright ACK workflow](https://github.com/CrispStrobe/brickwright/blob/main/.github/workflows/ack-z80-cpm.yml) and [CP/M test](https://github.com/CrispStrobe/brickwright/blob/main/test/cpm-z80.test.mjs) | A real ACK Pascal `.COM` is exercised by Brickwright's CP/M program runner on the Z80 core. This is distinct from qualification of a complete booted CP/M system. |

These references describe committed tests and historical receipts, not a fresh
run at every later branch head. This documentation change does not change an
engine, dependency pin or release and does not rerun those guests.

## Target identity is part of the contract

The first qualification matrix is four source languages (ANSI C, Pascal,
Modula-2 and ACK's BASIC dialect) against two platforms. Each of its eight cells
needs its own result. Some cells may remain unsupported.

| ACK platform | CPU and program environment | Required loader distinction |
| --- | --- | --- |
| `msdos86` | 8086 real-mode DOS program, normally tiny-model `.COM` | DOS startup and calls; retain the actual CPU preset and DOS service surface. |
| `cpm` | **8080** code for CP/M, executable on Z80 | CP/M transient program and BDOS contract, normally loaded at `0x100`; use the CP/M runner. |

Both outputs can end in `.com`. A filename or successful base64 decode cannot
select their ABI. Compile metadata and the selected runner must agree on the
platform before execution. A Z80 hardware bench ROM is a third environment,
even though a Z80 can execute all relevant instructions.

The pinned upstream [CP/M limitations](https://github.com/CrispStrobe/ack/blob/7afa32a0a0f13e865fa2e8104e442689005cd627/plat/cpm/README)
explicitly exclude floating point. Compilation does not prove those operations
can run. ACK BASIC may depend on floating-point runtime paths even for simple
looking programs; its CP/M cell must be measured and may remain blocked. Record
an actual unsupported-operation failure without widening the advertised support.

## Ordered execution work

### 1. Establish reproducible inputs

- [x] Record ownership, existing evidence and ABI boundaries in this plan.
- [ ] Consume the exact compiler revision, source fixtures, compiler arguments
  and output hashes from the coordinated ACK/media-lab work.
- [ ] Record the precise `bw-board` commit used for execution separately from
  the application's shipping pin. A moving branch is not a reproducible input.
- [ ] Retain compiler/runtime notices with any new checked-in compiled fixture.
  Follow [the contribution guide](CONTRIBUTING.md) and [third-party notices](../THIRD-PARTY.md).

### 2. Qualify real guests before changing engine behaviour

For each candidate cell, run a bounded program which performs arithmetic,
branches or loops, writes an independently specified console result and exits.
Assert the bytes produced by the actual guest and its actual termination state.
An exhausted instruction budget, timeout, trap, unexpected runtime diagnostic
or missing output is a failed or explicitly blocked result.

- [ ] Preserve raw stdout/stderr or guest console bytes, exit/trap information,
  instruction/work limits, source/compiler/binary identities and the runner
  preset in a reproducible receipt.
- [ ] Add source-to-binary rebuild checks separately from guest execution.
  Routine engine tests should use pinned fixtures rather than requiring a host
  compiler download, in line with the contribution guide.
- [ ] Extend the corpus only where the first fixtures leave a concrete risk:
  integer widths and signed arithmetic, bounded strings/arrays, input, runtime
  cleanup, memory ceilings, and explicitly supported numeric operations.
- [ ] Reproduce any failure with a minimal guest before changing the CPU, DOS
  service or BDOS boundary. Retain a regression at the owning layer.
- [ ] Keep compile acceptance, executable loading, guest execution and browser
  adoption as separate reported results.

The initial implementation is the ACK fork's reproducible build/compile helpers
and the media lab's execution-receipt consumer. Generalizing Brickwright's
existing compiler service remains pending its claim-first review process. These
helpers do not require speculative engine changes. An engine repair begins only
after a real guest exposes the relevant failure and its local ownership claim
is accepted through this repository's process.

### 3. Adopt qualified changes downstream

If engine code changes become necessary, qualify them here first and land them
through the repository's normal review process. Brickwright then adopts the
reviewed full SHA through its existing package-pin workflow and runs its own
consumer checks. A documentation-only engine plan requires no package pin bump.

An available compile service is a separate fact from a runnable local fixture.
Do not mark an editor route ready until a real configured endpoint and the
actual consumer path have been exercised.

## Later platforms and explicit prerequisites

| Candidate | Prerequisite and acceptance boundary |
| --- | --- |
| `pc86` | Boot the produced 8086 floppy image through a real BIOS/machine path. Its limited console runtime and memory model differ from DOS. Start with integer-only fixtures; the upstream floating-point path requires an FPU. |
| `msdos386` | Load a real DPMI host and then an ACK-built executable. Existing [bounded CWSDPMI high-memory evidence](I80386-DPMI-HIGHMEM-AT-RESULTS.md) does not qualify arbitrary DPMI clients. Start with integer-only guests; ACK's floating-point path requires an FPU, and BASIC cannot be assumed integer-only. |
| Native MINIX compilation | Separately prove the selected booted image contains a working compiler and can compile, save and execute a program. Reaching a shell proves none of those steps. |
| Planned 68000 SBC | Land and qualify the machine first. Evaluate the `minix68k` 68000 backend plus a deliberate startup/runtime/console port. `linux68k` targets 68020 and a Linux ABI, so it is not an interchangeable SBC output. |
| Other ACK Linux, Unix or OS X targets | Require the corresponding machine, loader, OS ABI and runtime, not merely a related CPU core. No current support is granted by this plan. |
| EM22 or browser-hosted ACK | Separate experiments. EM bytecode requires an interpreter and runtime contract; compiling ACK itself to WASM still produces guest-native binaries. Neither approach supplies missing machine semantics. |

ACK is not a replacement for the existing MCU toolchains or for CrispBASIC's
BBC-compatible host interpreter and C99 compilation route. The existing GCC,
SDCC and cc65 integrations retain their roles. Keep feature claims tied to the
qualified language, platform, numeric profile and execution environment.
