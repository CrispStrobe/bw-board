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

function floppyLayout(sizeKiB) {
    const format = formats.get(sizeKiB);
    if (!format) throw new RangeError('Blank floppy size must be 360, 1200 or 1440 KiB');
    const {geometry, sectorsPerCluster, rootEntries, fatSectors} = format;
    const {bytesPerSector} = geometry;
    const fatStart = bytesPerSector;
    const secondFat = fatStart + fatSectors * bytesPerSector;
    const rootStart = secondFat + fatSectors * bytesPerSector;
    const dataStart = rootStart + rootEntries * 32;
    const clusterBytes = sectorsPerCluster * bytesPerSector;
    const maxClusters = Math.floor((imageSize(geometry) - dataStart) / clusterBytes);
    return {...format, fatStart, secondFat, rootStart, dataStart, clusterBytes, maxClusters};
}

function shortName(name) {
    const match = /^([A-Z0-9!#$%&'()@^_{}~-]{1,8})(?:\.([A-Z0-9!#$%&'()@^_{}~-]{1,3}))?$/i.exec(name);
    if (!match) throw new Error(`${name} needs a DOS 8.3 filename, such as HELLO.BAS`);
    const [, base, extension = ''] = match;
    if (/^(CON|PRN|AUX|NUL|CLOCK\$|COM[1-9]|LPT[1-9])$/i.test(base)) {
        throw new Error(`${name} is a reserved DOS device name`);
    }
    return base.toUpperCase().padEnd(8) + extension.toUpperCase().padEnd(3);
}

function setFatEntry(fat, cluster, next) {
    const offset = cluster + (cluster >> 1);
    const previous = fat.getUint16(offset, true);
    const value = cluster & 1 ? (previous & 0x000f) | (next << 4) : (previous & 0xf000) | next;
    fat.setUint16(offset, value, true);
}

function formatFloppy(layout, files) {
    const {geometry, sectorsPerCluster, rootEntries, fatSectors, media,
        fatStart, secondFat, rootStart, dataStart, clusterBytes, maxClusters} = layout;
    if (files.length > rootEntries) throw new Error(`The floppy has room for only ${rootEntries} files`);
    const {bytesPerSector, sectors, heads} = geometry;
    const bytes = new Uint8Array(imageSize(geometry));
    const view = new DataView(bytes.buffer);
    const encoder = new TextEncoder();
    bytes.set([0xeb, 0x3c, 0x90]); // Short jump past the extended BPB.
    bytes.set(encoder.encode('BRICKWRT'), 3);
    view.setUint16(11, bytesPerSector, true);
    view.setUint8(13, sectorsPerCluster);
    view.setUint16(14, 1, true); // One reserved sector, the boot record.
    view.setUint8(16, 2); // Two copies of the file allocation table.
    view.setUint16(17, rootEntries, true);
    view.setUint16(19, bytes.length / bytesPerSector, true);
    view.setUint8(21, media);
    view.setUint16(22, fatSectors, true);
    view.setUint16(24, sectors, true);
    view.setUint16(26, heads, true);
    view.setUint8(38, 0x29); // Extended FAT12/16 BPB signature.
    const [volumeId] = crypto.getRandomValues(new Uint32Array(1));
    view.setUint32(39, volumeId, true);
    bytes.set(encoder.encode('NO NAME    FAT12   '), 43);
    bytes.set([0xcd, 0x18, 0xfa, 0xf4, 0xeb, 0xfd], 62); // Ask BIOS to try the next boot device.
    bytes.set([0x55, 0xaa], 510);
    bytes.set([media, 0xff, 0xff], fatStart);
    const fat = new DataView(bytes.buffer, fatStart, secondFat - fatStart);
    const names = new Set();
    let usedClusters = 0;
    for (const [index, file] of files.entries()) {
        const name = shortName(file.name);
        if (names.has(name)) throw new Error(`Duplicate DOS filename: ${file.name}`);
        names.add(name);

        const clusters = Math.ceil(file.bytes.length / clusterBytes);
        if (usedClusters + clusters > maxClusters) throw new Error(`${file.name} does not fit on the floppy`);
        const firstCluster = usedClusters + 2;
        const entry = rootStart + index * 32;
        bytes.set(encoder.encode(name), entry);
        view.setUint8(entry + 11, 0x20); // Archive attribute.
        view.setUint16(entry + 24, 0x21, true); // Minimum DOS date, 1980-01-01.
        view.setUint16(entry + 26, clusters ? firstCluster : 0, true);
        view.setUint32(entry + 28, file.bytes.length, true);
        bytes.set(file.bytes, dataStart + usedClusters * clusterBytes);

        const endCluster = firstCluster + clusters;
        for (let cluster = firstCluster; cluster < endCluster; cluster++) {
            setFatEntry(fat, cluster, cluster + 1 === endCluster ? 0xfff : cluster + 1);
        }
        usedClusters += clusters;
    }
    bytes.set(bytes.subarray(fatStart, secondFat), secondFat);
    return bytes;
}

export function createI80386BlankFloppy(sizeKiB) {
    return formatFloppy(floppyLayout(sizeKiB), []);
}

/** Read one file at a time, keeping source reads within the selected disk's capacity. */
export async function createI80386FloppyFromFiles(sizeKiB, sources, readFile) {
    const layout = floppyLayout(sizeKiB);
    if (sources.length > layout.rootEntries) throw new Error(`The floppy has room for only ${layout.rootEntries} files`);
    const files = [];
    let remaining = layout.maxClusters * layout.clusterBytes;
    for (const source of sources) {
        const file = await readFile(source, remaining);
        remaining -= Math.ceil(file.bytes.length / layout.clusterBytes) * layout.clusterBytes;
        files.push(file);
    }
    return formatFloppy(layout, files);
}
