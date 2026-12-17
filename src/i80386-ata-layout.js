// SPDX-License-Identifier: MIT

/** Convert a raw image size and an explicit heads × sectors layout to CHS. */
export function parseAtaLayout(value, byteLength) {
    const match = /^(\d{1,2})[x×](\d{1,3})$/i.exec(value.trim());
    const heads = Number(match?.[1]);
    const sectors = Number(match?.[2]);
    if (!match || heads < 1 || heads > 16 || sectors < 1 || sectors > 63) {
        throw new Error('ATA layout must be HEADSxSECTORS, with 1–16 heads and 1–63 sectors');
    }
    const cylinders = byteLength / (heads * sectors * 512);
    if (!Number.isInteger(cylinders) || cylinders < 1 || cylinders > 65535) {
        throw new Error(`ATA image size does not match the ${heads}x${sectors} layout`);
    }
    return {cylinders, heads, sectors};
}

/** Use a manual layout first, or recover the layout from a player export name. */
export function resolveAtaLayout(value, byteLength, filename) {
    const namedLayout = /^386-hard-disk-(\d{1,2}x\d{1,2})(?: \(\d+\))?\.img$/i.exec(filename)?.[1];
    const layout = value.trim() || namedLayout;
    return layout ? parseAtaLayout(layout, byteLength) : undefined;
}
