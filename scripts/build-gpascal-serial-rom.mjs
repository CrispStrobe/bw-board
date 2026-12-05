// Derive the optional serial-lesson image from the unmodified v4.07 ROM.
// All offsets refer to the upstream gpascal.list at 3292b393 (ROM base $8000).
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const upstreamSha256 = '757d4396a25c066d4d1356b3300666bf0fa12ec1cb86a54a66d826c9dde6b89a';

export function buildSerialRom(upstream) {
    const digest = createHash('sha256').update(upstream).digest('hex');
    if (digest !== upstreamSha256) {
        throw new Error('Expected the pinned G-Pascal v4.07 ROM, received SHA-256 ' + digest);
    }

    const image = Buffer.from(upstream);
    // Skip the assembler's cp437_font entry. Move every following entry,
    // including the table terminator, but keep the routine at $ad2f in place.
    const fontEntry = 0xa8cd - 0x8000;
    const nextEntry = 0xa8da - 0x8000;
    const tableEnd = 0xad2f - 0x8000; // exclusive
    image.copyWithin(fontEntry, nextEntry, tableEnd);
    image.fill(0, tableEnd - (nextEntry - fontEntry), tableEnd);
    // The 256 eight-row glyphs end immediately before the boot message.
    image.fill(0, 0xd40d - 0x8000, 0xdc0d - 0x8000);
    return image;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
    if (process.argv.length !== 3) {
        throw new Error('Usage: node scripts/build-gpascal-serial-rom.mjs <new-output.bin>');
    }
    const original = readFileSync(new URL('../vendor/gpascal/gpascal.bin', import.meta.url));
    writeFileSync(process.argv[2], buildSerialRom(original), { flag: 'wx' });
}
