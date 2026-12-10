// SPDX-License-Identifier: MIT
/**
 * Locate the private CrispStrobe/cpu-test-corpus checkout.
 *
 * The third-party test programs (ZEXDOC/ZEXALL, z80test, Dormann, Lorenz) and
 * the fetched SingleStepTests vector sets are NOT in this repository: several
 * are GPL or carry no clear licence, and the vector sets are gigabytes. They
 * live in that private repo (programs/ committed, vectors/ fetched by
 * tools/fetch_vectors.py at pinned commits). Every consumer here skips cleanly
 * when the corpus is absent.
 *
 *   CPU_TEST_CORPUS=/path/to/cpu-test-corpus   (required to run anything)
 *   CPU_TEST_VECTORS=/path/to/vectors          (default $CPU_TEST_CORPUS/vectors)
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

export const corpusRoot = () => {
    const root = process.env.CPU_TEST_CORPUS;
    return root && existsSync(join(root, 'manifest.json')) ? root : null;
};

/** Absolute path of a committed program, or null when the corpus is absent. */
export const corpusProgram = (rel) => {
    const root = corpusRoot();
    if (!root) return null;
    const p = join(root, 'programs', rel);
    return existsSync(p) ? p : null;
};

/** Directory holding a fetched vector set, e.g. vectorDir('z80', 'v1'). */
export const vectorDir = (...parts) => {
    const root = corpusRoot();
    const base = process.env.CPU_TEST_VECTORS || (root && join(root, 'vectors'));
    if (!base) return null;
    const p = join(base, ...parts);
    return existsSync(p) ? p : null;
};

/** Read a .json or a .json.gz vector file. */
export const readJsonVectors = (path) => {
    const raw = readFileSync(path);
    return JSON.parse((path.endsWith('.gz') ? gunzipSync(raw) : raw).toString('utf8'));
};
