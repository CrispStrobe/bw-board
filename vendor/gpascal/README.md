# G-Pascal ROM

Nick Gammon's G-Pascal v4.07 provides the resident Pascal compiler, 65C02 assembler and text editor for the Ben Eater board. The `GPASCAL` preset in `src/m6502-machine.js` uses the VIA at $7FF0 and 4800-baud bit-banged serial on PA0/PA1/CB2.

| Image | Size | SHA-256 | Matrix font |
| --- | ---: | --- | --- |
| `gpascal.bin` (original upstream ROM) | 32,768 B | `757d4396a25c066d4d1356b3300666bf0fa12ec1cb86a54a66d826c9dde6b89a` | Includes the 256-glyph CP437 table |
| Optional serial lesson image | 32,768 B | `68d19d14b4581b4d5118543bf2739d1466254a5305d11e273328c375c2d34593` | Omits the CP437 table and its resident assembler symbol |

The vendored ROM matches the [upstream binary at 3292b393](https://github.com/nickgammon/G-Pascal/blob/3292b3938a9c83d360fb26d42783fa3207455a16/bin/gpascal.bin). The adjacent [MIT notice](LICENSE) matches the upstream project's notice. The upstream font include gives bitmap bytes without separate authorship or license information.

To produce the optional serial image, run the following from the bw-board root, with a new output filename. Include the adjacent MIT notice with copies. The command reads the original ROM directly and checks its digest before writing.

```sh
node scripts/build-gpascal-serial-rom.mjs gpascal-serial.bin
```

[Byte derivation and real guest qualification](../../docs/receipts/gpascal-resident-compiler/serial-rom.md)
