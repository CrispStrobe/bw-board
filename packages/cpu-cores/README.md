# Brickwright CPU cores

An ESM package for the W65C02, documented-opcode NMOS 6502 and
instruction-stepped Z80 cores from bw-board. It includes TypeScript
declarations and uses synchronous bus callbacks supplied by the caller.

```js
import {W65C02} from '@crispstrobe/cpu-cores';

const memory = new Uint8Array(0x10000);
memory[0x0200] = 0xe8; // INX
memory[0xfffd] = 0x02; // Reset vector is $0200.

const cpu = new W65C02({
    read: address => memory[address],
    write: (address, value) => { memory[address] = value; }
});
cpu.reset();
const cycles = cpu.step();
console.log(cpu.x, cycles); // 1 2
```

All three cores expose registers and a cycle counter. Callers own RAM,
program loading, step budgets and peripheral timing. The 6502 cores
provide reset and interrupt entry points. NMOS 6502 can report dummy
reads through an optional callback. Z80 exposes its port callbacks and
interrupt-enable register state. The Z80 machine layer owns interrupt
delivery and handling of HALT. Access callbacks use 16-bit addresses and
byte values.

From the bw-board checkout, build the local package tarball:

```sh
npm run pack:cpu-cores -- ./out
```

In a separate project, install the resulting tarball with `npm install`.
For a browser module, serve the package directory and import `index.js`.
Memory callbacks, guest programs, and any machine devices are supplied
by the application. This CPU package carries the bw-board MIT license.

## Run a raw ROM from the command line

After installing the package, run its local npm executable:

```sh
npm exec --offline -- bw-cpu-run --cpu w65c02 --load 0x0200 --steps 100 --peek 0x10 program.bin
```

Choose `w65c02`, `nmos6502`, or `z80`. The loader starts at
`0x0200` by default. The initial program counter defaults to the load
address, with `--start` available for a different entry point. Execution
starts directly at that address. The instruction budget defaults to
1,000. Repeat `--peek` to read additional RAM bytes after execution.

The command emits one JSON result with the stop reason, executed steps,
guest cycles, registers and requested memory bytes. It stops at HALT,
STP, WAI, or the instruction budget. Unsupported operations and invalid
input return a nonzero exit status. The runner provides memory and the
core's default I/O behavior.
