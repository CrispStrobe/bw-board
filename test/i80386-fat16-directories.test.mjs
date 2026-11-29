import assert from 'node:assert/strict';
import test from 'node:test';
import {buildFat16} from '../src/experimental/i80386-fat16.js';

const geometry = {cylinders: 306, heads: 4, sectors: 17};
const contents = Uint8Array.from({length: 1650}, (_, index) => index & 255);

test('FAT16 directories carry parent links and exact file bytes across clusters', () => {
    const files = [{name: 'HELP    TXT', bytes: contents},
        {name: 'ICON    BMP', directory: ['SHARE      ', 'SKINS      '], bytes: contents},
        {name: 'EMPTY   TXT', directory: ['SHARE      '], bytes: new Uint8Array()}];
    const {image, info} = buildFat16({geometry, files});
    const view = new DataView(image.buffer);
    const fat = (info.startLba + 1) * 512;
    const root = (info.firstData - info.rootSectors) * 512;
    const readName = at => new TextDecoder().decode(image.subarray(at, at + 11));
    const dataOffset = cluster => (info.firstData + (cluster - 2) * info.spc) * 512;
    const first = at => view.getUint16(at + 26, true);
    const share = dataOffset(first(root + 32));
    const skins = dataOffset(first(share + 64));
    const icon = dataOffset(first(skins + 64));
    assert.equal(readName(root), 'HELP    TXT');
    assert.equal(readName(root + 32), 'SHARE      ');
    assert.equal(image[root + 43], 0x10);
    assert.equal(first(share), first(root + 32));
    assert.equal(first(share + 32), 0);
    assert.equal(first(skins + 32), first(root + 32));
    assert.equal(readName(skins + 64), 'ICON    BMP');
    assert.deepEqual(image.slice(icon, icon + contents.length), contents);
    assert.equal(view.getUint16(fat + 2 * first(skins + 64), true), first(skins + 64) + 1);
    assert.equal(first(share + 96), 0);
    assert.deepEqual(image.subarray(fat, fat + info.fatSectors * 512),
        image.subarray(fat + info.fatSectors * 512, fat + 2 * info.fatSectors * 512));
});

test('FAT16 rejects duplicate entries and directory conflicts', () => {
    const file = {name: 'SHARE      ', bytes: contents};
    assert.throws(() => buildFat16({geometry, files: [file, file]}), /duplicate/);
    const child = {name: 'ICON    BMP', directory: [file.name], bytes: contents};
    assert.throws(() => buildFat16({geometry, files: [file, child]}), /conflicts/);
    assert.throws(() => buildFat16({geometry, files: [child, file]}), /duplicate/);
});
