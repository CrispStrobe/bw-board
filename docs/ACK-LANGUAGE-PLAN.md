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

The table describes committed tests and historical receipts, not a fresh run
at every later branch head. The bounded diagnostic below replays one new
retained-pin Pascal fixture; it does not refresh the whole language matrix or
change an engine, dependency pin or release.

## Observed DOS Pascal standard-handle failure — 2026-11-29

The [minimal trace](receipts/ack-dos-close-20261129/trace.json) records a real
Pascal `.COM` on **unmodified `bw-board` revision
`7edad380200f800fd42b4fee6c859d1cf908db33`**. It prints the expected line, then
reports `file OUTPUT: close error` and exits **103** after 5,457 runner steps.
The 100,000-step diagnostic budget was not exhausted. This is a failed guest,
not a clean exit or a repaired runtime.

| Reproducible input | Identity |
| --- | --- |
| Compiler | ACK `7afa32a0a0f13e865fa2e8104e442689005cd627`, `-mmsdos86 -O` |
| Fixture source | [`examples/brickwright/smoke.p`](https://github.com/CrispStrobe/ack/blob/4c4250cf8b02f724d8565f2fd86846278af1e777/examples/brickwright/smoke.p), SHA-256 `278ffdce7bc33df4cfb7cf1e09191d1a90121639515611fa91beb42fc33caaf2` |
| Compiled artifact | [Retained `msdos86/pascal.com`](https://github.com/CrispStrobe/brickwright-media-lab/blob/93e39c456323fdc1d0a937b4cd4209cb9ba6280e/projects/ack/results/2026-11-29-matrix/consumer-pin/msdos86/pascal.com), 3,858 bytes, SHA-256 `3e695ac41792bc0d34f32312e537788a4161667dff6696ff85efb9ff8412c4b4` |
| Build receipt | [ACK compile run 46232485163](https://github.com/CrispStrobe/ack/actions/runs/46232485163), [consumer-pin artifact 15298157885](https://github.com/CrispStrobe/ack/actions/runs/46232485163/artifacts/15298157885), named `ack-compile-matrix-consumer-pin-4c4250cf8b02f724d8565f2fd86846278af1e777` |
| Machine | `DOSBOX8086_XT`, explicit `variant: '8086'`, DOS service layer, default COM load at `0800:0100` |

Only two calls were retained; the observer wrapped the public `service()`
method, called its original implementation and recorded register values
without changing guest registers, handlers or return values.

| Actual guest call | Observed result |
| --- | --- |
| `INT 21h`, `AH=3Eh`, `BX=1` — close stdout | Carry set, `AX=0006h` — invalid handle |
| `INT 21h`, `AX=4C67h` — terminate | Exit code `67h` = 103 |

The cause is the DOS layer's inconsistent standard-handle bookkeeping.
[`src/i8086-dos.js`](https://github.com/CrispStrobe/bw-board/blob/7edad380200f800fd42b4fee6c859d1cf908db33/src/i8086-dos.js)
starts its handle map empty. Write, IOCTL and duplication treat standard
handles implicitly, but close requires a map entry. Consequently closing the
already-used stdout handle fails. `unsupported: []` is expected here: function
3Eh exists and returns a handled error; the function is not missing.

The compiler-runtime chain explains both the message and the exit status:
[`_ini`](https://github.com/CrispStrobe/ack/blob/7afa32a0a0f13e865fa2e8104e442689005cd627/lang/pc/libpc/ini.c)
assigns OUTPUT descriptor 1;
[`_hlt`](https://github.com/CrispStrobe/ack/blob/7afa32a0a0f13e865fa2e8104e442689005cd627/lang/pc/libpc/hlt.c)
closes external files through
[`_cls`](https://github.com/CrispStrobe/ack/blob/7afa32a0a0f13e865fa2e8104e442689005cd627/lang/pc/libpc/cls.c).
ACK's [DOS close wrapper](https://github.com/CrispStrobe/ack/blob/7afa32a0a0f13e865fa2e8104e442689005cd627/plat/msdos86/libsys/close.s)
issues the observed call, and
[its return adapter](https://github.com/CrispStrobe/ack/blob/7afa32a0a0f13e865fa2e8104e442689005cd627/plat/msdos86/libsys/sys_xret.s)
converts the carry/error result into a failed C close.
[`ECLOSE` is 102](https://github.com/CrispStrobe/ack/blob/7afa32a0a0f13e865fa2e8104e442689005cd627/lang/pc/include/pc_err.h),
and [`_catch`](https://github.com/CrispStrobe/ack/blob/7afa32a0a0f13e865fa2e8104e442689005cd627/lang/pc/libpc/catch.c)
exits with the error number plus one. All seven linked ACK runtime files are
byte-identical between the retained compiler pin and fork candidate
`4c4250cf8b02f724d8565f2fd86846278af1e777`. This diagnosis does not call for a
compiler-version change or suppression of the Pascal cleanup error.

### Repeat the bounded observation

Extract the retained consumer-pin artifact and use its `msdos86/pascal.com`.
The source pathname is embedded in the binary, so a fresh build at another
path need not reproduce this artifact hash. Use an isolated checkout at the
recorded engine revision; run this command from that checkout's root:

```sh
ACK_CLOSE_COM=/absolute/path/to/retained/msdos86/pascal.com
node --input-type=module - "$ACK_CLOSE_COM" <<'JS'
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {I8086Machine} from './src/i8086-machine.js';
import {createDos8086, DOSBOX8086_XT} from './src/i8086-dos.js';
const head = execFileSync('git', ['rev-parse', 'HEAD'], {encoding: 'utf8'}).trim();
if (head !== '7edad380200f800fd42b4fee6c859d1cf908db33') throw Error('wrong engine revision');
execFileSync('git', ['diff', '--exit-code', 'HEAD', '--', 'src']);
const bytes = new Uint8Array(readFileSync(process.argv[2]));
const sha256 = createHash('sha256').update(bytes).digest('hex');
if (sha256 !== '3e695ac41792bc0d34f32312e537788a4161667dff6696ff85efb9ff8412c4b4') throw Error('wrong fixture');
const machine = new I8086Machine({...DOSBOX8086_XT, variant: '8086'});
const dos = createDos8086(machine);
const calls = [];
const service = dos.service.bind(dos);
dos.service = () => {
    const before = {ah: machine.cpu.ah, bx: machine.cpu.bx, ax: machine.cpu.ax};
    const interrupt = service();
    if (interrupt === 0x21 && (before.ah === 0x3e || before.ah === 0x4c)) {
        if (calls.length === 16) throw Error('trace budget exceeded');
        calls.push({interrupt, before,
            after: {ax: machine.cpu.ax, carry: Boolean(machine.cpu.flags & 1)}});
    }
    return interrupt;
};
dos.install();
dos.loadCom(bytes);
const result = dos.run(100000);
console.log(JSON.stringify({sha256, result, calls, report: dos.report()}, null, 2));
JS
```

### Proposed next engine lane; not implemented

Claim a narrow standard-handle lifetime repair in `src/i8086-dos.js` and
`test/i8086-dos.test.mjs`, plus an attributed real-compiler fixture regression.
The existing invalid-handle test must remain: an unopened handle 7 returns
carry/error 6. Add independent hand-encoded calls for an initially valid stdout
close, repeated close, and operations on a closed standard handle. Make
read/write, IOCTL and duplication consult the same explicit open/closed state;
do not make every handle below 5 permanently valid to hide this failure.
Specify fresh-program initialization and duplicate/force-duplicate behaviour
within the existing service contract without adding unrelated device support.

Then run the exact Pascal fixture above and require its expected output with
exit 0, no cleanup diagnostic, no unsupported services and no budget exhaustion.
Retain the original failed trace beside the new result. Existing ordinary-file
create/read/write/close and invalid-handle tests are relevant controls. Land and
qualify the engine change before an exact Brickwright package adoption and
fresh media qualification. This evidence amendment changes no executable
source, fixture bytes, package pin, verification flag or production endpoint.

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
and the media lab's execution-receipt consumer. Brickwright's service claim was
merged in [PR 1870](https://github.com/CrispStrobe/brickwright/pull/1870);
service implementation, qualification and deployment remain separate steps.
The concrete engine failure above now supplies a focused follow-up, whose local
ownership claim must still be accepted through this repository's process before
repair work begins.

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
