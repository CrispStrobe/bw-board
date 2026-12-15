// SPDX-License-Identifier: MIT

export type CpuModel = 'w65c02' | 'nmos6502' | 'z80';

interface RequestBase {
    id: number;
    peek?: readonly number[];
}

export type CpuWorkerRequest =
    | (RequestBase & { command: 'load'; cpu: CpuModel; rom: Uint8Array; loadAddress?: number; startAddress?: number })
    | (RequestBase & { command: 'run'; steps: number })
    | (RequestBase & { command: 'snapshot' | 'reset' });

export interface CpuWorkerResult {
    cpu: CpuModel;
    reason: 'ready' | 'halted' | 'waiting' | 'step-limit' | 'faulted';
    /** Instructions executed for this request. */
    steps: number;
    /** Total cycles since the most recent load or reset. */
    cycles: number;
    loadAddress: number;
    startAddress: number;
    romBytes: number;
    registers: Readonly<Record<string, number>>;
    memory: ReadonlyArray<{address: number; value: number}>;
}

export type CpuWorkerResponse =
    | { id: number; ok: true; result: CpuWorkerResult }
    | { id: number; ok: false; error: string };
