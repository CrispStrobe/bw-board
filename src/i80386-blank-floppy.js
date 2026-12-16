// SPDX-License-Identifier: MIT
import {GEOMETRIES, imageSize} from './upd765.js';

const formats = new Map([
    [360, {geometry: GEOMETRIES['360k'], sectorsPerCluster: 2, rootEntries: 112, fatSectors: 2, media: 0xfd}],
    [1200, {geometry: GEOMETRIES['1.2m'], sectorsPerCluster: 1, rootEntries: 224, fatSectors: 7, media: 0xf9}],
    [1440, {geometry: GEOMETRIES['1.44m'], sectorsPerCluster: 1, rootEntries: 224, fatSectors: 9, media: 0xf0}]
]);

export function getI80386FloppyGeometry(byteLength) {
    const geometry = formats.get(byteLength / 1024)?.geometry;
    return geometry && {...geometry};
}

export function createI80386BlankFloppy(sizeKiB) {
    const format = formats.get(sizeKiB);
    if (!format) throw new RangeError('Blank floppy size must be 360, 1200 or 1440 KiB');

    const {geometry, sectorsPerCluster, rootEntries, fatSectors, media} = format;
    const {bytesPerSector, sectors, heads} = geometry;
    const bytes = new Uint8Array(imageSize(geometry));
    const bpb = new DataView(bytes.buffer);
    const encoder = new TextEncoder();
    bytes.set([0xeb, 0x3c, 0x90]); // Short jump past the extended BPB.
    bytes.set(encoder.encode('BRICKWRT'), 3);
    bpb.setUint16(11, bytesPerSector, true);
    bpb.setUint8(13, sectorsPerCluster);
    bpb.setUint16(14, 1, true); // One reserved sector, the boot record.
    bpb.setUint8(16, 2); // Two copies of the file allocation table.
    bpb.setUint16(17, rootEntries, true);
    bpb.setUint16(19, bytes.length / bytesPerSector, true);
    bpb.setUint8(21, media);
    bpb.setUint16(22, fatSectors, true);
    bpb.setUint16(24, sectors, true);
    bpb.setUint16(26, heads, true);
    bpb.setUint8(38, 0x29); // Extended FAT12/16 BPB signature.
    const [volumeId] = crypto.getRandomValues(new Uint32Array(1));
    bpb.setUint32(39, volumeId, true);
    bytes.set(encoder.encode('NO NAME    FAT12   '), 43);
    bytes.set([0xcd, 0x18, 0xfa, 0xf4, 0xeb, 0xfd], 62); // Ask BIOS to try the next boot device.
    bytes.set([0x55, 0xaa], 510);
    bytes.set([media, 0xff, 0xff], bytesPerSector);
    bytes.set([media, 0xff, 0xff], bytesPerSector * (1 + fatSectors));
    return bytes;
}
