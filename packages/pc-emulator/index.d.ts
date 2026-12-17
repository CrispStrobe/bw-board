// SPDX-License-Identifier: MIT

export interface PcOptions {
    /** Omit for the default AT/CGA profile. */
    profile?: 'freedos-vga';
    /** VGA profile only. Defaults to trying the floppy before the ATA disk. */
    bootOrder?: 'floppy-first' | 'disk-first';
    /** Guest RTC seed in whole Unix seconds, from 1970 through 2099. */
    rtcUnixSeconds?: number;
    media: {bios: Uint8Array; 'vga-rom'?: Uint8Array; floppy?: Uint8Array; hdd?: Uint8Array};
    /** Geometry for the hdd media slot. Defaults to 4 heads and 17 sectors. */
    ataGeometry?: {cylinders: number; heads: number; sectors: number};
    /** Mount the initial floppy with the drive's write-protect sensor set. */
    floppyWriteProtected?: boolean;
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
    /** Backend and WASM work since boot or the last Worker reset. Steps include batched REP iterations. */
    execution: {backend: 'interpreter' | 'wasm'; wasmSteps: number; wasmBatches: number};
    /** Committed sector writes to the current drive A: image since mounting it. */
    floppyWriteRevision?: number;
    /** A write or format command on drive A: is still transferring data. */
    floppyWritePending?: boolean;
    /** Committed sector writes to the currently attached ATA master image. */
    ataMasterWriteRevision?: number;
    /** An ATA data-out command is awaiting words or the next sector. */
    ataWritePending?: boolean;
    haltReason: {cause: string; bp?: number} | null;
    registers?: PcRegisters;
    serial?: Uint8Array;
    droppedSerialBytes?: number;
    /** Absent when unchanged or not requested, null when no frame is available. */
    frame?: PcFrame | null;
}

export type PcAtaSnapshot = {refused: {code: string; reason: string}} | {
    schema: 'bw.i80386-master-hdd-copy.v1';
    drive: 'master';
    bytes: Uint8Array;
    byteLength: number;
    geometry: {cylinders: number; heads: number; sectors: number};
    boundary: {cpuCycles: number; machineCycles: number};
    sha256: string;
};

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
    /** True means a report was queued or the sample was saved for polling. */
    mouseIn(event: PcMouseInput, options?: {reportBusy?: false}): Promise<boolean>;
    /** With reportBusy, retry 'busy' after advancing the guest. False means the mouse cannot accept the input. */
    mouseIn(event: PcMouseInput, options: {reportBusy: boolean}): Promise<boolean | 'busy'>;
    readMemory(address: number, length: number): Promise<Uint8Array | Unsupported>;
    /** Requires an idle ATA drive, a paused guest, and WebCrypto. */
    snapshotAtaMaster(): Promise<PcAtaSnapshot>;
    /** Mount in drive A: while the guest is paused and the floppy controller is idle. */
    replaceFloppy(bytes: Uint8Array, options?: {writeProtected?: boolean}): Promise<void>;
    /** Eject drive A: while the guest is paused and the floppy controller is idle. */
    ejectFloppy(): Promise<void>;
    captureFloppy(): Promise<Uint8Array>;
    setBreakpoint(spec: {kind: 'code'; addr: number} | {kind: 'write'; addr: number; len?: number}):
        Promise<number | Unsupported>;
    clearBreakpoint(id: number): Promise<void>;
    close(): void;
}

/** Start the same-origin browser module Worker. */
export function createI80386Worker(options: PcOptions, host?: {signal?: AbortSignal}): Promise<PcWorker>;
