# G-Pascal serial lesson ROM

The optional serial lesson image runs the resident Pascal compiler and assembler. It omits the upstream 2,048-byte CP437 bitmap and its assembler-library entry. The existing machine profile continues to use its original image. A lesson adopting the serial image can pin the digest below and include the [MIT notice](../../../vendor/gpascal/LICENSE).

| Artifact | Bytes | SHA-256 |
| --- | ---: | --- |
| Original ROM | 32,768 | `757d4396a25c066d4d1356b3300666bf0fa12ec1cb86a54a66d826c9dde6b89a` |
| Optional serial lesson ROM | 32,768 | `68d19d14b4581b4d5118543bf2739d1466254a5305d11e273328c375c2d34593` |
| Original bitmap, decoded from 256 rows in the upstream include | 2,048 | `75c79a7e7fa423dda67ec6d6d76cec86b63f85677726368750c75b0920ddf319` |
| Upstream and vendored MIT notice | 1,068 | `4991b7d7a6e34d090cf89f5b38bbf428efba21ea5649adf28a25b1562fad4429` |

## Derivation

The [pinned upstream sources](https://github.com/nickgammon/G-Pascal/blob/3292b3938a9c83d360fb26d42783fa3207455a16/src/gpascal.asm) select the Pascal compiler, assembler, LCD and optional CP437 bitmap, use the hardware serial path and set the upper RAM address to $3FFF. The [font include](https://github.com/nickgammon/G-Pascal/blob/3292b3938a9c83d360fb26d42783fa3207455a16/src/cp437_font.inc) lists the bit patterns without a separate authorship or license statement. The [upstream SPI guide](https://github.com/nickgammon/G-Pascal/blob/3292b3938a9c83d360fb26d42783fa3207455a16/markdown/spi.md#cp437_font) documents their use with an external matrix.

The [builder](../../../scripts/build-gpascal-serial-rom.mjs) starts from the pinned upstream binary. Its two edits follow the addresses and data layout in the [upstream assembly listing](https://github.com/nickgammon/G-Pascal/blob/3292b3938a9c83d360fb26d42783fa3207455a16/list/gpascal.list).

1. At $A8CD, remove the 13-byte assembler entry for `cp437_font`. Shift the following entries, through the terminator at $AD2E, and zero the resulting padding. Code resumes at its original address, $AD2F.
2. Zero the glyph bytes at $D40D–$DC0C. The introduction string begins at $DC0D. An independent comparison against the 256 eight-byte rows in the source include found their exact bytes in this interval.

The two files differ at 2,598 positions. Every byte outside the indicated intervals is identical, including all interrupt vectors. This derivation establishes the removal of this particular bitmap. The firmware code and all other input bytes come from the original binary. A rebuild of all firmware from assembly source and an audit of unrelated upstream material are separate work.

## Replay

Use Node 20 or newer and two new output filenames.

```sh
node scripts/build-gpascal-serial-rom.mjs gpascal-serial-a.bin
node scripts/build-gpascal-serial-rom.mjs gpascal-serial-b.bin
cmp gpascal-serial-a.bin gpascal-serial-b.bin
sha256sum gpascal-serial-a.bin gpascal-serial-b.bin
node --test test/gpascal.test.mjs test/rtc-display.test.mjs
```

Two Node 24.22.3 CLI processes produced the recorded digest. The six G-Pascal tests and four display/RTC tests passed on [the supplier regression base](https://github.com/CrispStrobe/bw-board/commit/6f35bd212d126c7abdb3e4c8c8257622092bcd0e) and on [the board revision selected by Brickwright](https://github.com/CrispStrobe/bw-board/commit/b63701e58f47b949503a0779eb8453bab3262c91). For the second run the builder, test and serial fixture were overlaid on that revision. Its vendored ROM produced the same derived image. The [regressions](../../../test/gpascal.test.mjs) replay the same [34 serial exchanges](serial.json) on the original and derived images. Both boards print 42, then 54 after source replacement, report the line-one `Illegal factor` error, print 48 after correction, and return to the monitor on a CPU reset during a running loop.

A second guest program assembles against the derived image. The assembler reports `Undeclared identifier` for `lda cp437_font`. After replacing that source, the guest runs the resident SPI routines and sends its own register/data pairs over VIA PB0, PB1 and PB3. The MAX7219 device leaves shutdown and latches 0xA5 into its third row. The other seven rows read zero. The guest can supply its own display patterns.

The [installed Brickwright import check](https://github.com/CrispStrobe/brickwright/blob/6defd74209dc55930dc1d3f6ef50a450c4df941a/scripts/verify-imported-machine-profiles.mjs) reads the original ROM from `node_modules/bw-board/vendor/gpascal/gpascal.bin`. A new serial lesson must select its own digest and copy the MIT notice when it packages the derived image. Its rendered Code-to-Controller test belongs to Brickwright.
