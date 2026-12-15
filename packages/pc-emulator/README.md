# Functional 386 PC

This ESM package runs the bw-board functional 386 Worker. It ships a
Node API, a browser Worker entry point and the `bw-pc-run` command.
Provide a BIOS and any additional local ROM or disk media.

## Install from a local build

From a bw-board checkout:

```sh
npm run pack:pc-emulator -- /tmp/pc-dist
```

From your own Node project:

```sh
npm install --offline /tmp/pc-dist/crispstrobe-pc-emulator-0.1.0.tgz
npm exec -- bw-pc-run --bios bios.bin --floppy disk.img --guest-ms 6000 --report state.json
```

## Node API

```js
import {readFile} from 'node:fs/promises';
import {createNodePc} from '@crispstrobe/pc-emulator/node';

const pc = await createNodePc({
    media: {bios: await readFile('bios.bin'), floppy: await readFile('disk.img')}
});
try {
    await pc.resume();
    const update = await pc.advance(10_000_000);
    if (update.serial) process.stdout.write(update.serial);
    console.log(await pc.snapshot());
} finally {
    pc.close();
}
```

Await each Worker command before issuing another. Each advance accepts up
to 10 ms of simulated time. The `timeNs` field is a bigint. Supply
`{signal}` as the second argument to abort an owned Worker.

For browsers, serve the installed directory as static, same-origin files
and import `createI80386Worker` from its `src/i80386-worker.js`. Bundlers
with module Worker support can use the package's root export. Preserve the
relative `src` and `wasm` directories when serving the files. Both entry
points use the same commands and result types.

Version 0.1 qualifies the functional 386 interface. The package supplies no
guest media. See the [headless runner guide](https://github.com/CrispStrobe/bw-board/blob/master/docs/PORTABLE-386-PC-RUNNER.md)
for CLI input timing, display and floppy capture.
