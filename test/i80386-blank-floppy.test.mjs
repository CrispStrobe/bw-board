// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import test from 'node:test';
import {createI80386BlankFloppy, getI80386FloppyGeometry} from '../src/i80386-blank-floppy.js';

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
