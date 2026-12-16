// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import test from 'node:test';
import {createI80386BlankFloppy, createI80386FloppyFromFiles, getI80386FloppyGeometry, readI80386FloppyFiles} from '../src/i80386-blank-floppy.js';

const formats = [
    {size: 360, tracks: 40, sectors: 9, cluster: 2, root: 112, fat: 2, media: 0xfd, freeClusters: 354},
    {size: 1200, tracks: 80, sectors: 15, cluster: 1, root: 224, fat: 7, media: 0xf9, freeClusters: 2371},
    {size: 1440, tracks: 80, sectors: 18, cluster: 1, root: 224, fat: 9, media: 0xf0, freeClusters: 2847}
];

for (const {size, tracks, sectors, cluster, root, fat, media, freeClusters} of formats) {
    test(`blank ${size} KiB floppy has an empty standard FAT12 filesystem and matching drive geometry`, () => {
        const image = createI80386BlankFloppy(size);
        const bpb = new DataView(image.buffer);
        assert.equal(image.length, size * 1024);
        assert.deepEqual(getI80386FloppyGeometry(image.length),
            {cylinders: tracks, heads: 2, sectors, bytesPerSector: 512});
        assert.deepEqual([...image.slice(510, 512)], [0x55, 0xaa]);
        assert.equal(bpb.getUint16(11, true), 512);
        assert.equal(bpb.getUint8(13), cluster);
        assert.equal(bpb.getUint16(14, true), 1);
        assert.equal(bpb.getUint8(16), 2);
        assert.equal(bpb.getUint16(17, true), root);
        assert.equal(bpb.getUint16(19, true), tracks * 2 * sectors);
        assert.equal(bpb.getUint8(21), media);
        assert.equal(bpb.getUint16(22, true), fat);
        assert.equal(bpb.getUint16(24, true), sectors);
        assert.equal(bpb.getUint16(26, true), 2);
        const fatStart = 512;
        const secondFat = fatStart + fat * 512;
        const rootStart = secondFat + fat * 512;
        assert.deepEqual(image.slice(fatStart, secondFat), image.slice(secondFat, rootStart));
        assert.deepEqual([...image.slice(fatStart, fatStart + 3)], [media, 0xff, 0xff]);
        assert.ok(image.subarray(fatStart + 3, secondFat).every(byte => byte === 0));
        assert.ok(image.subarray(rootStart).every(byte => byte === 0));
        assert.equal(Math.floor((image.length - rootStart - root * 32) / (512 * cluster)), freeClusters);
    });
}

test('blank floppy rejects unknown sizes and never shares mutable image bytes', () => {
    for (const invalid of [720, '1440', NaN]) assert.throws(() => createI80386BlankFloppy(invalid), /Blank floppy size/);
    assert.equal(getI80386FloppyGeometry(720 * 1024), undefined);
    const first = createI80386BlankFloppy(360);
    first[512] = 0xff;
    assert.equal(createI80386BlankFloppy(360)[512], 0xfd);
});

const fromFiles = (size, files) => createI80386FloppyFromFiles(size, files, async file => file);

test('file import writes DOS short names, empty files, and both FAT12 cluster-chain copies', async () => {
    const program = Uint8Array.from({length: 2301}, (_, index) => index % 251);
    const image = await fromFiles(360, [
        {name: 'readme', bytes: new Uint8Array(0)},
        {name: 'demo.bas', bytes: program},
        {name: 'after.bin', bytes: Uint8Array.of(0x5a)}
    ]);
    const view = new DataView(image.buffer);
    const decoder = new TextDecoder();
    const root = 5 * 512;
    assert.equal(decoder.decode(image.subarray(root, root + 11)), 'README     ');
    assert.equal(view.getUint16(root + 26, true), 0);
    assert.equal(view.getUint32(root + 28, true), 0);
    assert.equal(decoder.decode(image.subarray(root + 32, root + 43)), 'DEMO    BAS');
    assert.equal(view.getUint16(root + 58, true), 2);
    assert.equal(view.getUint32(root + 60, true), program.length);
    assert.equal(view.getUint16(root + 90, true), 5);
    assert.equal(view.getUint32(root + 92, true), 1);
    assert.equal(image[root + 96], 0);
    for (const fat of [512, 1536]) {
        // Cluster entries 2–5 encode 3, 4, end of chain, end of chain.
        assert.deepEqual([...image.subarray(fat + 3, fat + 9)], [0x03, 0x40, 0, 0xff, 0xff, 0xff]);
    }
    const data = 12 * 512;
    assert.deepEqual(image.slice(data, data + program.length), program);
    assert.ok(image.subarray(data + program.length, data + 3072).every(byte => byte === 0));
    assert.equal(image[data + 3072], 0x5a);
});

test('file import rejects naming collisions, reserved devices, and exhausted root or data areas', async () => {
    const empty = name => ({name, bytes: new Uint8Array(0)});
    await assert.rejects(fromFiles(360, [empty('hello.bas'), empty('HELLO.BAS')]), /Duplicate DOS filename/);
    await assert.rejects(fromFiles(360, [empty('too-long-name.bas')]), /DOS 8.3 filename/);
    await assert.rejects(fromFiles(360, [empty('sub/foo.bas')]), /DOS 8.3 filename/);
    await assert.rejects(fromFiles(360, [empty('NUL.TXT')]), /reserved DOS device/);
    await assert.rejects(fromFiles(360, Array.from({length: 113}, (_, index) => empty(`F${index}`))), /only 112 files/);
    const full = {name: 'FULL.BIN', bytes: new Uint8Array(354 * 1024)};
    const one = {name: 'LAST.BIN', bytes: Uint8Array.of(1)};
    await assert.rejects(fromFiles(360, [full, one]), /does not fit on the floppy/);
    const limits = [];
    const images = await createI80386FloppyFromFiles(360, [one, empty('EMPTY')], async (file, maximum) => {
        limits.push(maximum);
        return file;
    });
    assert.ok(images.length > 0);
    assert.deepEqual(limits, [354 * 1024, 353 * 1024], 'the next read accounts for the padded cluster');
});

test('reads fragmented FAT12 files and skips non-file directory entries', async () => {
    const source = Uint8Array.from({length: 2301}, (_, index) => index % 251);
    const image = await fromFiles(360, [
        {name: 'program.bas', bytes: source},
        {name: 'empty.txt', bytes: new Uint8Array(0)}
    ]);
    // Reorder allocations to 2 -> 4 -> 3; swap data clusters 3 and 4.
    for (const fat of [512, 1536]) image.set([0x04, 0xf0, 0xff, 0x03, 0x00, 0x00], fat + 3);
    const dataStart = 12 * 512;
    const third = image.slice(dataStart + 1024, dataStart + 2048);
    image.copyWithin(dataStart + 1024, dataStart + 2048, dataStart + 3072);
    image.set(third, dataStart + 2048);
    const root = 5 * 512;
    for (const [index, first, flags] of [[2, 0x41, 0x08], [3, 0x42, 0x10], [4, 0x43, 0x0f], [5, 0xe5, 0]]) {
        image[root + index * 32] = first;
        image[root + index * 32 + 11] = flags;
    }
    const files = readI80386FloppyFiles(image);
    assert.deepEqual(files, [
        {name: 'PROGRAM.BAS', bytes: source},
        {name: 'EMPTY.TXT', bytes: new Uint8Array(0)}
    ]);
    files[0].bytes[0] = 0xfe;
    assert.equal(image[dataStart], source[0], 'extraction never mutates the image');
    assert.deepEqual(readI80386FloppyFiles(createI80386BlankFloppy(1440)), []);
});

test('rejects invalid FAT12 layout, loops, shared chains, and unsafe short names', async () => {
    const original = await fromFiles(360, [
        {name: 'one.txt', bytes: new Uint8Array(1025)},
        {name: 'two.txt', bytes: Uint8Array.of(42)}
    ]);
    const root = 5 * 512;
    for (const [mutate, error] of [
        [image => { image[12] = 4; }, /valid FAT12 layout/],
        [image => { image[515] = 2; }, /invalid or shared FAT12 cluster chain/],
        [image => { image[root + 58] = 2; }, /invalid or shared FAT12 cluster chain/],
        [image => { image[root + 2] = 0x2f; }, /DOS 8.3 filename/],
        [image => { image[root + 29] = 0xff; }, /invalid FAT12 size|cluster chain/]
    ]) {
        const image = original.slice();
        mutate(image);
        assert.throws(() => readI80386FloppyFiles(image), error);
    }
});
