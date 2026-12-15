/**
 * nRF24L01+ — the air's third kind: ADDRESSED PACKETS. Clean-room from
 * the Nordic datasheet; the part every two-robot 2.4 GHz tutorial
 * wires, and the RF24 library's target.
 *
 * SPI is FULL-DUPLEX and CSN-framed, and the chip's signature move is
 * modeled exactly: while the command byte shifts in on MOSI, STATUS
 * shifts out on MISO — every transaction's first returned byte is the
 * status, which is how RF24 reads it for free. Commands: R/W_REGISTER,
 * R_RX_PAYLOAD, W_TX_PAYLOAD, FLUSH_TX/RX, NOP. Registers modeled:
 * CONFIG (PWR_UP, PRIM_RX, mask bits), EN_AA, EN_RXADDR, SETUP_AW,
 * RF_CH, RF_SETUP, STATUS (write-1-to-clear), RX_ADDR_P0..P5 (P0/P1
 * full width, P2-5 sharing P1's prefix per datasheet), TX_ADDR,
 * RX_PW_P0..5, FIFO_STATUS.
 *
 * The radio rides the air engine: space `nrf24:${RF_CH}` (channel is
 * the band — different channels never meet), packets broadcast with
 * the TX address and matched against each receiver's ENABLED pipes in
 * the kind layer, exactly per the air contract. A CE pulse in TX mode
 * sends the FIFO head; a PRIM_RX receiver with CE high and a matching
 * pipe gets the payload, RX_DR, RX_P_NO, and its IRQ pin LOW (active
 * low, honoring the mask bits).
 *
 * The ideal air path supports empty ACKs and scheduled SETUP_RETR retries.
 * Delivery is instantaneous within each attempt. Dynamic payload width
 * follows FEATURE and DYNPD. ACK payloads, range and interference are
 * outside this model.
 *
 * @module
 */

import { registerDevice } from '../devices.js';
import { joinAir, leaveAir, airSend } from '../air.js';

const R_OUT = 50;
const R_OFF = 1e9;
// Input pins draw nothing here, on purpose. These models used to declare
// `ctx.conductance(pin, null, 1 / R_INPUT)` with R_INPUT = 1e6 — a call that
// names no second terminal, which stampTwoTerminal's air-leg guard declines,
// so it never stamped. 1 MOhm is not a CMOS input either (a 74HC draws 1 uA
// max). The ideal high-Z input IS the model, and GMIN keeps every pin a real
// node. See spec-updates/ideal-high-z-inputs.md.

const REG = {
    CONFIG: 0x00, EN_AA: 0x01, EN_RXADDR: 0x02, SETUP_AW: 0x03,
    SETUP_RETR: 0x04, RF_CH: 0x05, RF_SETUP: 0x06, STATUS: 0x07, OBSERVE_TX: 0x08,
    RX_ADDR_P0: 0x0a, TX_ADDR: 0x10, RX_PW_P0: 0x11, FIFO_STATUS: 0x17,
    DYNPD: 0x1c, FEATURE: 0x1d,
};
const ACK_WAIT_NS = 250_000n;
const receivedPayloads = new WeakMap();

export function registerNrf24() {

    registerDevice('nrf24l01', {
        terminals: ['vcc', 'gnd', 'ce', 'csn', 'sck', 'mosi', 'miso', 'irq'],

        init() {
            const state = {
                drives: {
                    miso: { vTh: 0, rTh: R_OFF },
                    irq: { vTh: 5, rTh: R_OUT },       // active low, idle high
                },
                regs: powerOnRegs(),
                addrs: {
                    p0: [0xe7, 0xe7, 0xe7, 0xe7, 0xe7],
                    p1: [0xc2, 0xc2, 0xc2, 0xc2, 0xc2],
                    p2: 0xc3, p3: 0xc4, p4: 0xc5, p5: 0xc6,
                    tx: [0xe7, 0xe7, 0xe7, 0xe7, 0xe7],
                },
                txFifo: [], rxFifo: [],                 // [{pipe, bytes}]
                _csn: true, _sck: false, _ce: false,
                _cmd: null, _byteIdx: 0, _inByte: 0, _bit: 0,
                _outByte: 0, _multi: [],
                _ch: null, _member: null,
                _wakeNs: null, _retry: null, _retries: 0, _lost: 0,
            };
            joinChannel(state);
            return state;
        },

        reset(_part, state) {
            cancelRetry(state);
        },

        update(_part, state, read, tNs) {
            const vcc = read('vcc') || 5.0;
            const th = vcc * 0.5;
            const csn = read('csn') > th;
            const sck = read('sck') > th;
            const ce = read('ce') > th;
            let changed = false;

            // Channel follows RF_CH live: retunes move the member.
            if (state._ch !== state.regs[REG.RF_CH]) joinChannel(state);

            if (csn && !state._csn) {                   // transaction end
                if (state._cmd === 0xa0 && state._multi.length && state.txFifo.length < 3) {
                    state.txFifo.push({bytes: state._multi});
                }
                state._cmd = null;
                state.drives.miso = { vTh: 0, rTh: R_OFF };
                changed = true;
            }
            if (!csn && state._csn) {                   // transaction start
                state._cmd = null; state._byteIdx = 0; state._bit = 0; state._inByte = 0;
                state._outByte = status(state);         // STATUS rides out first
                state.drives.miso = { vTh: (state._outByte & 0x80) ? vcc : 0, rTh: R_OUT };
                changed = true;
            }

            if (!csn) {
                if (sck && !state._sck) {               // rising: sample MOSI
                    state._inByte = ((state._inByte << 1) | (read('mosi') > th ? 1 : 0)) & 0xff;
                    state._bit++;
                    if (state._bit === 8) {
                        state._bit = 0;
                        this._byte(state, state._inByte);
                        state._inByte = 0;
                    }
                }
                if (!sck && state._sck) {               // falling: next MISO bit
                    const bit = 7 - state._bit;
                    const level = (state._outByte >> bit) & 1;
                    const want = { vTh: level ? vcc : 0, rTh: R_OUT };
                    if (state.drives.miso.vTh !== want.vTh) { state.drives.miso = want; changed = true; }
                }
            }
            state._csn = csn; state._sck = sck;

            // CE rising in TX mode transmits the FIFO head.
            if (state._retry && tNs >= state._wakeNs) {
                if (state._retries === state._retry.limit) {
                    state._lost = Math.min(15, state._lost + 1);
                    state._stFlags = (state._stFlags || 0) | 0x10;
                    cancelRetry(state);
                } else {
                    state._retries++;
                    transmit(state, tNs);
                }
                changed = true;
            }
            if (ce && !state._ce && !state._retry && !(status(state) & 0x10)) {
                const cfg = state.regs[REG.CONFIG];
                if ((cfg & 0x03) === 0x02 && state.txFifo.length) {
                    const setup = state.regs[REG.SETUP_RETR];
                    state._retries = 0;
                    state._retry = {limit: setup & 15, delayNs: BigInt((setup >> 4) + 1) * ACK_WAIT_NS};
                    transmit(state, tNs);
                    changed = true;
                }
            }
            state._ce = ce;

            // IRQ: active low while any unmasked flag is set.
            const st = status(state);
            const cfg = state.regs[REG.CONFIG];
            const irqActive = ((st & 0x40) && !(cfg & 0x40))
                || ((st & 0x20) && !(cfg & 0x20))
                || ((st & 0x10) && !(cfg & 0x10));
            const irqLevel = irqActive ? 0 : vcc;
            if (state.drives.irq.vTh !== irqLevel) {
                state.drives.irq = { vTh: irqLevel, rTh: R_OUT };
                changed = true;
            }
            return changed;
        },

        _byte(state, b) {
            if (state._cmd === null) {                  // command byte
                state._cmd = b; state._byteIdx = 0; state._multi = [];
                if ((b & 0xe0) === 0x00) {              // R_REGISTER
                    state._outByte = readReg(state, b & 0x1f, 0);
                } else if (b === 0x60) {                // R_RX_PL_WID
                    state._outByte = state.rxFifo[0]?.bytes.length ?? 0;
                } else if (b === 0x61) {                // R_RX_PAYLOAD
                    const pkt = state.rxFifo[0];
                    state._outByte = pkt ? (pkt.bytes[0] ?? 0) : 0;
                } else if (b === 0xe1) { state.txFifo = []; cancelRetry(state); state._outByte = 0; }
                else if (b === 0xe2) { state.rxFifo = []; state._outByte = 0; }
                else state._outByte = 0;
                return;
            }
            const cmd = state._cmd;
            state._byteIdx++;
            if ((cmd & 0xe0) === 0x20) {                // W_REGISTER
                writeReg(state, cmd & 0x1f, state._byteIdx - 1, b);
                state._outByte = 0;
            } else if ((cmd & 0xe0) === 0x00) {         // R_REGISTER continues
                state._outByte = readReg(state, cmd & 0x1f, state._byteIdx);
            } else if (cmd === 0xa0) {                  // W_TX_PAYLOAD
                if (state._multi.length < 32) state._multi.push(b);
                state._outByte = 0;
            } else if (cmd === 0x61) {                  // R_RX_PAYLOAD continues
                const pkt = state.rxFifo[0];
                state._outByte = pkt ? (pkt.bytes[state._byteIdx] ?? 0) : 0;
                // Datasheet: payload is removed once fully read; model:
                // remove when the last expected byte has shifted out.
                if (pkt && state._byteIdx >= pkt.bytes.length) {
                    // RX_DR remains until written clear. Further clocks in
                    // this frame cannot consume the next FIFO entry.
                    state.rxFifo.shift();
                    state._cmd = 0xff;
                }
            }
        },
    });
}

function powerOnRegs() {
    const r = new Array(REG.FEATURE + 1).fill(0);
    r[REG.CONFIG] = 0x08;
    r[REG.EN_AA] = 0x3f;
    r[REG.EN_RXADDR] = 0x03;
    r[REG.SETUP_AW] = 0x03;
    r[REG.SETUP_RETR] = 0x03;
    r[REG.RF_CH] = 0x02;
    r[REG.RF_SETUP] = 0x0e;
    r[REG.FIFO_STATUS] = 0x11;
    return r;
}

function status(state) {
    // Flags (RX_DR/TX_DS/MAX_RT) live in _stFlags; the pipe number
    // reflects the RX FIFO head; TX_FULL when three payloads queue.
    const pipe = state.rxFifo.length ? (state.rxFifo[0].pipe & 0x07) : 0x07;
    return (state._stFlags || 0) | (pipe << 1) | (state.txFifo.length >= 3 ? 1 : 0);
}

function readReg(state, reg, idx) {
    if (reg === REG.STATUS) return status(state);
    if (reg === REG.OBSERVE_TX) return (state._lost << 4) | state._retries;
    if (reg === REG.RX_ADDR_P0) return state.addrs.p0[idx] ?? 0;
    if (reg === REG.RX_ADDR_P0 + 1) return state.addrs.p1[idx] ?? 0;
    if (reg >= REG.RX_ADDR_P0 + 2 && reg <= REG.RX_ADDR_P0 + 5) {
        return state.addrs[`p${reg - REG.RX_ADDR_P0}`];
    }
    if (reg === REG.TX_ADDR) return state.addrs.tx[idx] ?? 0;
    if (reg === REG.FIFO_STATUS) {
        return (state.rxFifo.length ? 0 : 0x01) | (state.rxFifo.length >= 3 ? 0x02 : 0)
            | (state.txFifo.length ? 0 : 0x10) | (state.txFifo.length >= 3 ? 0x20 : 0);
    }
    return state.regs[reg] ?? 0;
}

function writeReg(state, reg, idx, b) {
    if (reg === REG.STATUS) {                           // write 1 to clear
        state._stFlags = (state._stFlags || 0) & ~(b & 0x70);
        return;
    }
    if (reg === REG.RX_ADDR_P0) { if (idx < 5) state.addrs.p0[idx] = b; return; }
    if (reg === REG.RX_ADDR_P0 + 1) { if (idx < 5) state.addrs.p1[idx] = b; return; }
    if (reg >= REG.RX_ADDR_P0 + 2 && reg <= REG.RX_ADDR_P0 + 5) {
        state.addrs[`p${reg - REG.RX_ADDR_P0}`] = b; return;
    }
    if (reg === REG.TX_ADDR) { if (idx < 5) state.addrs.tx[idx] = b; return; }
    if (idx !== 0 || reg === REG.OBSERVE_TX ||
        (reg > REG.FIFO_STATUS && reg !== REG.DYNPD && reg !== REG.FEATURE)) return;
    if (reg === REG.DYNPD) b &= 0x3f;
    if (reg === REG.FEATURE) b &= 0x04; // EN_DPL
    if (reg === REG.RF_CH) {
        state._lost = 0;
        if (state.regs[reg] !== b) cancelRetry(state);
    }
    if (reg === REG.CONFIG && (b & 0x03) !== 0x02) cancelRetry(state);
    state.regs[reg] = b;
}

function joinChannel(state) {
    if (state._member) leaveAir(state._member);
    state._ch = state.regs[REG.RF_CH];
    state._member = joinAir(`nrf24:${state._ch}`, {
        state,
        addr: () => state.addrs.tx.map((x) => x.toString(16)).join(''),
        deliver: (pkt) => receive(state, pkt),
    });
}

function pipeAddr(state, pipe) {
    if (pipe === 0) return state.addrs.p0;
    if (pipe === 1) return state.addrs.p1;
    return [...state.addrs.p1.slice(0, 4), state.addrs[`p${pipe}`]];
}

function dynamicPayload(state, pipe) {
    const mask = 1 << pipe;
    return Boolean((state.regs[REG.FEATURE] & 0x04) &&
        (state.regs[REG.DYNPD] & mask) && (state.regs[REG.EN_AA] & mask));
}

function receive(state, pkt) {
    const cfg = state.regs[REG.CONFIG];
    if (!(cfg & 0x02) || !(cfg & 0x01) || !state._ce) return;   // not listening
    const en = state.regs[REG.EN_RXADDR];
    for (let pipe = 0; pipe < 6; pipe++) {
        if (!(en & (1 << pipe))) continue;
        const a = pipeAddr(state, pipe);
        if (a.join(',') !== pkt.to.join(',')) continue;
        const dynamic = dynamicPayload(state, pipe);
        if (pkt.dynamic !== dynamic || (!dynamic && state.regs[REG.RX_PW_P0 + pipe] !== pkt.bytes.length)) return;
        if (!pkt.received.has(state) && state.rxFifo.length < 3) {
            state.rxFifo.push({ pipe, bytes: pkt.bytes });
            state._stFlags = (state._stFlags || 0) | 0x40;      // RX_DR
            pkt.received.add(state);
        }
        if (pkt.received.has(state) && (state.regs[REG.EN_AA] & (1 << pipe))) pkt.acknowledged = true;
        return;
    }
}

function cancelRetry(state) {
    state._retry = null;
    state._wakeNs = null;
}

function transmit(state, now) {
    const payload = state.txFifo[0];
    if (!receivedPayloads.has(payload)) receivedPayloads.set(payload, new WeakSet());
    const pkt = {
        to: state.addrs.tx, bytes: payload.bytes, dynamic: dynamicPayload(state, 0),
        received: receivedPayloads.get(payload), acknowledged: false,
    };
    airSend(state._member, pkt);
    const expectsAck = state.regs[REG.EN_AA] & 1;
    if (!expectsAck || (pkt.acknowledged && state.addrs.p0.join(',') === pkt.to.join(','))) {
        state.txFifo.shift();
        state._stFlags = (state._stFlags || 0) | 0x20;
        cancelRetry(state);
    } else {
        state._wakeNs = now + (state._retries < state._retry.limit ? state._retry.delayNs : ACK_WAIT_NS);
    }
}

export default registerNrf24;
