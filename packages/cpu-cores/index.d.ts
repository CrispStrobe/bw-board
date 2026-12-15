// SPDX-License-Identifier: MIT

/** Addresses are 16-bit. Values passed across the bus are bytes. */
export interface MemoryBus {
    read(address: number): number;
    write(address: number, value: number): void;
}

export interface NMOS6502Bus extends MemoryBus {
    /** Observe a dummy read. The core uses read() when this callback is absent. */
    dummyRead?(address: number): void;
}

export interface Z80Bus extends MemoryBus {
    /** Read a 16-bit I/O port. Unconnected ports read as 255. */
    in?(port: number): number;
    /** Write a byte to a 16-bit I/O port. */
    out?(port: number, value: number): void;
}

export class W65C02 {
    constructor(bus: MemoryBus);
    a: number;
    x: number;
    y: number;
    s: number;
    p: number;
    pc: number;
    cycles: number;
    waiting: boolean;
    stopped: boolean;

    /** Load the reset vector and charge the reset cycles. */
    reset(): void;
    /** Raise a maskable interrupt and return whether the CPU took it. */
    irq(): boolean;
    nmi(): void;
    /** Execute one instruction and return the cycles charged by that step. */
    step(): number;
}

export class NMOS6502 extends W65C02 {
    constructor(bus: NMOS6502Bus);
}

export class Z80 {
    constructor(bus: Z80Bus);
    a: number;
    f: number;
    b: number;
    c: number;
    d: number;
    e: number;
    h: number;
    l: number;
    af: number;
    bc: number;
    de: number;
    hl: number;
    af_: number;
    bc_: number;
    de_: number;
    hl_: number;
    ix: number;
    iy: number;
    pc: number;
    sp: number;
    i: number;
    r: number;
    wz: number;
    iff1: number;
    iff2: number;
    im: number;
    eiLatch: number;
    cycles: number;
    halted?: boolean;

    /** Execute one instruction and return the cycles charged by that step. */
    step(): number;
}
