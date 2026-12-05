# G-Pascal v4.07 resident compiler on the GPASCAL board

On 5 December 2026, the resident compiler printed 42 from entered Pascal, 54 after replacement, and 48 after recovery from a syntax error. All four board tests passed on Node 24.22.3 at each of these revisions:

| Checkout exercised with the regression | Commit |
| --- | --- |
| bw-board master | `df225e1fbd3853928d9e68c42551441a94e54733` |
| bw-board dependency selected by Brickwright `9be69617f8b3f5c13084b0915552bebccb3a0d48` | `b63701e58f47b949503a0779eb8453bab3262c91` |

Replay with `node --test test/gpascal.test.mjs`. The test reads the [ordered serial transcript](serial.json). Each `tx` is input from the terminal and each `rx` is the exact response decoded by the board's serial hook. Run the entire transcript on one board.

## Serial handoff

Use the 1 MHz `GPASCAL` preset with the VIA at `$7ff0`, 4800 baud, 8N1, PA1 for transmit and PA0/CB2 for receive. Start input after the complete monitor prompt, including the space after the colon. Send LF (0x0a) after each line and Esc (0x1b) to finish source entry. The test spaces input bytes by seven simulated milliseconds. After each send it waits for the corresponding response with ten-millisecond advances and a maximum of 100 polls.

| Guest operation | Observation | Simulated time from boot |
| --- | --- | ---: |
| Boot and receive the first monitor prompt | Firmware identifies itself as version 4.07 | 250.036 ms |
| Insert the first program with `I`, compile with `C`, run with `RU` | Output line `42` followed by the completion message | 1,008.175 ms |
| Send a space, wait for the monitor, issue `DEL ALL`, then `LOAD` the edited text | Clean compile, output line `54` | 2,120.382 ms |
| Replace the text with the missing-operand example and compile | Line 1, caret below the offending token, `Illegal factor` | 3,074.530 ms |
| Replace the broken text before issuing the next run | Clean compile, output line `48` | 3,929.684 ms |
| Compile and run the loop, then advance another 200 ms | Firmware prints `Running` and stays silent until reset | 5,231.880 ms |
| CPU reset and return to the monitor | Firmware prints its banner and prompt | 5,481.922 ms |
| List, compile, recover and list again | Recovery exposes the retained text with its first character replaced by a space | 5,877.989 ms |

A completed `RU` ends at `Run finished - press a key ...`. Send one space and wait for the monitor prompt before issuing another command. On a compile error the monitor prompt returns directly. Preserve the firmware diagnostic and skip `RU` for that attempt. The elapsed times include the test's input pacing and polling.

After resetting during the loop, `LIST ALL` yields an empty listing and `C` reports `No source file.`. The ROM's `RECOVER` command then exposes ` egin while 1 = 1 do begin end end.`. A controller that intends to resume the exact authored program must resend the editor text.

## ROM and guest storage

`vendor/gpascal/gpascal.bin` is 32,768 bytes, mapped at `$8000–$ffff`. Its SHA-256 is `757d4396a25c066d4d1356b3300666bf0fa12ec1cb86a54a66d826c9dde6b89a`. The [upstream binary](https://github.com/nickgammon/G-Pascal/blob/3292b3938a9c83d360fb26d42783fa3207455a16/bin/gpascal.bin) and vendored binary have the same Git blob ID, `5ebae767093da299fbb135d4326133f69ce16873`. The [vendored notice](../../../vendor/gpascal/LICENSE) accompanies the ROM. The machine module has SHA-256 `540b8c09f67a6b228a3e2cc5d9836e30bd3beacb6b954f50fb1f099a348998d5` at both tested board commits.

| Successful source | Authored ASCII bytes | Source in guest RAM, including LF and NUL | Generated guest P-code |
| --- | ---: | --- | --- |
| `begin writeln(6 * 7) end.` (also operands 9 and 8) | 25 | 27 bytes, `$0300–$031a` | 12 bytes, `$031b–$0326` |
| `begin while 1 = 1 do begin end end.` | 35 | 37 bytes, `$0300–$0324` | 16 bytes, `$0325–$0334` |

The monitor reports the first free address after source and after P-code. The compiler begins emitting at the end of the NUL-terminated source. Subtracting those addresses gives the P-code sizes above. The board supplies 16 KiB of guest RAM. The symbol table end was `$3f1f` in both successful programs. Total occupied RAM and runtime stack high-water use were unmeasured. [Compiler initialization](https://github.com/nickgammon/G-Pascal/blob/3292b3938a9c83d360fb26d42783fa3207455a16/src/utilities.inc) · [Source storage](https://github.com/nickgammon/G-Pascal/blob/3292b3938a9c83d360fb26d42783fa3207455a16/src/editor.inc)

Brickwright can replay this fixture against its existing board pin. Its Code-to-Controller run, browser media checks and any new distribution review belong to the [separate handoff tasks](https://github.com/CrispStrobe/bw-board/pull/837).
