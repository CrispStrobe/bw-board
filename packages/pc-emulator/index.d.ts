// SPDX-License-Identifier: MIT

export interface PcOptions {
    /** Omit for the default AT/CGA profile. */
    profile?: 'freedos-vga';
    media: {bios: Uint8Array; 'vga-rom'?: Uint8Array; floppy?: Uint8Array; hdd?: Uint8Array};
    nativeBlocks?: boolean;
}

export interface PcMouseInput {
    dx: number;
    dy: number;
    buttons: number;
}

export type PcInput = {kind: 'key'; byte: number} | (PcMouseInput & {kind: 'mouse'});

export interface PcRegisters {
    pc: number;
    eax: number;
    eip: number;
    cpuCycles: number;
    halted: boolean;
    [name: string]: number | boolean | string;
}

export type PcFrame = {
    width: number;
    height: number;
    rgba: Uint8ClampedArray;
} | {unsupported: string};

export interface PcState {
    status: 'running' | 'halted';
    timeNs: bigint;
    haltReason: {cause: string; bp?: number} | null;
    registers?: PcRegisters;
    serial?: Uint8Array;
    droppedSerialBytes?: number;
    /** Absent when unchanged or not requested, null when no frame is available. */
    frame?: PcFrame | null;
}

type Unsupported = {unsupported: string};

export interface PcWorker {
    readonly inputCapabilities: Readonly<{keyboard: boolean; mouse: boolean}>;
    resume(): Promise<PcState>;
    pause(): Promise<PcState>;
    reset(): Promise<PcState>;
    advance(budgetNs: number, options?: {video?: boolean; registers?: boolean; inputs?: PcInput[]}):
        Promise<PcState & {acceptedInputs: number}>;
    snapshot(options?: {video?: boolean}): Promise<PcState>;
    stepInstruction(options?: {video?: boolean}): Promise<PcState>;
    keyIn(byte: number): Promise<boolean>;
    /** Returns false if COM1 cannot accept the byte. Retry after the guest advances. */
    sendSerial(byte: number): Promise<boolean>;
    mouseIn(event: PcMouseInput): Promise<boolean>;
    readMemory(address: number, length: number): Promise<Uint8Array | Unsupported>;
    captureFloppy(): Promise<Uint8Array>;
    setBreakpoint(spec: {kind: 'code'; addr: number} | {kind: 'write'; addr: number; len?: number}):
        Promise<number | Unsupported>;
    clearBreakpoint(id: number): Promise<void>;
    close(): void;
}

/** Start the same-origin browser module Worker. */
export function createI80386Worker(options: PcOptions, host?: {signal?: AbortSignal}): Promise<PcWorker>;
