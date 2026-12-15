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
