// SPDX-License-Identifier: MIT
import type {PcOptions, PcWorker} from './index.js';

/** Start the functional 386 in a Node worker thread. */
export function createNodePc(options: PcOptions, host?: {signal?: AbortSignal}): Promise<PcWorker>;
