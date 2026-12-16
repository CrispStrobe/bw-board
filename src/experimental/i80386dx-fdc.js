import {DOR, imageSize} from '../upd765.js';
import {CircuitFault} from './digital-circuit.js';
import {PinTransferFDC} from './pin-transfer-fdc.js';

/** Diskette adapter for the wired 386DX board. */
export class Wired386DXFloppy extends PinTransferFDC {
    constructor(image, geometry, writable) {
        super();
        if (image !== undefined) {
            if (!(image instanceof Uint8Array)) throw new TypeError('floppy image must be a Uint8Array');
            const resolved = this.insert(0, image.slice(), geometry);
            if (imageSize(resolved) !== image.length) {
                throw new RangeError('floppy image size must match its geometry');
            }
            this.setWriteProtect(0, !writable);
        }
    }

    get geometry() {
        return this.drives[0].geom;
    }

    get requesting() {
        return this.phase === 'exec' && Boolean(this.dor & DOR.DMAEN);
    }

    get toMemory() {
        return this.phase === 'exec' && this.exec.toHost;
    }

    get dmaByte() {
        if (!this.requesting || !this.toMemory) throw new CircuitFault('FDC_DMA_PHASE', 'no floppy byte available for DMA');
        return this.exec.buf[this.exec.idx];
    }

    peek(register) {
        if (register === 4) return this._msr();
        if (this.phase !== 'result') throw new CircuitFault('FDC_FIFO_DIRECTION', 'no floppy result to read');
        return this.resultBuf[this.resultIdx];
    }

    validate(register, write, value) {
        if (!write) {
            if (register === 2) throw new CircuitFault('FDC_WRITE_ONLY', 'digital output register');
            return;
        }
        if (register === 4) throw new CircuitFault('FDC_READ_ONLY', 'main status register');
        if (register !== 5) return;
        if (!(this.dor & DOR.NRESET)) throw new CircuitFault('FDC_HELD_RESET', 'floppy FIFO write');
        if (this.phase !== 'command') throw new CircuitFault('FDC_FIFO_DIRECTION', 'drain floppy results before writing a command');
        if (this.cmdBuf.length) return;
        if ([5, 6, 0x0d].includes(value & 0x1f)) {
            if (this.nonDma) throw new CircuitFault('UNSUPPORTED_FDC_PIO', 'floppy sector transfers use wired DMA');
        } else if (![3, 4, 7, 8, 15].includes(value)) {
            throw new CircuitFault('UNSUPPORTED_FDC_COMMAND', 'wired floppy supports READ DATA, WRITE DATA, FORMAT TRACK and controller setup');
        }
    }

    exportImage() {
        return this.drives[0].image?.slice() ?? null;
    }

    inspect() {
        return {
            dor: this.dor, irq6: Number(this.irq), phase: this.phase, requesting: this.requesting,
            diskInserted: this.drives[0].image !== null, writeProtected: this.drives[0].writeProtect,
            resultRemaining: this.resultBuf.length - this.resultIdx
        };
    }
}
