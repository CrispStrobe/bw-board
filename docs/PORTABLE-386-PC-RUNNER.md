# Headless functional 386 PC

Run the 386 machine from a local checkout with Node.js. The command uses the
same functional Worker as Brickwright. It accepts media supplied by the
caller and starts with the normal x86 reset vector.

```sh
npm run pc:run -- --profile freedos-vga \
  --bios roms/free-at-bios/BIOS-bochs-legacy \
  --vga-rom roms/free-at-bios/vgabios-lgpl.bin \
  --floppy disk.img --guest-ms 6000 \
  --screen screen.ppm --save-floppy disk-copy.img --report state.json
```

The `at` profile is the default and has a CGA display. The `freedos-vga`
profile adds the VGA configuration and permits a VGA option ROM. BIOS and
disk files stay on the host. A raw hard disk must match the default 4-head,
17-sector geometry. The floppy copy reflects guest writes and opens a new
file. Existing output paths and source media are protected from overwrite.

Use `--key 2000:0x1c --key 2020:0x9c` to send Enter press and release
scancodes after boot. Use `--serial-in 500:65` to send a byte to COM1. Input
times are simulated milliseconds since reset. The Worker admits each input
at the first reached slice boundary, and reports a refusal if its device
cannot accept the byte. Keyboard events at a shared timestamp are delivered
before serial events. COM1 output goes to stdout as raw bytes. Redirect it
to a file if the guest emits binary output.

`--guest-ms` limits simulated time. The final time can cross the boundary
by an execution quantum. The wall deadline applies to the Worker. A deadline,
invalid media, a refused input or a reported serial overflow exits with an
error. The state report includes the actual guest time, final registers and
stop reason. An available frame is written in binary PPM format.

Run the fixture and the adjacent Worker contracts with:

```sh
node --test --test-concurrency=1 test/i80386-pc-run.test.mjs \
  test/i80386-worker.test.mjs test/i80386-worker-session.test.mjs
```

This first EMBED-3 step covers the functional 386. The independent
distribution package, interactive terminal, other PC generations, and
graphical player remain open.
