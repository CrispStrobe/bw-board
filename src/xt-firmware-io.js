/** IBM 5160 equipment switches, keyboard latch and DRAM refresh wiring. */
export class XTFirmwareIO {
    constructor({ppi, pit, dma, clockHz, setIRQ1, readByte}) {
        this.ppi = ppi;
        this.pit = pit;
        this.dma = dma;
        this.setIRQ1 = setIRQ1;
        this.readByte = readByte;
        this.resetCycles = Math.ceil(clockHz / 50);
        this.replyCycles = Math.ceil(clockHz / 1000);
        this.control = 0x40;
        this.clockLowCycles = 0;
        this.batCycles = null;
        ppi.setInputPort('a', 0);
        this.updateSwitches();
    }

    updateSwitches() {
        // Four banks populated, no coprocessor, one floppy, 80-column CGA.
        // PC6 and PC7 are inactive channel-check and parity-check inputs.
        const switches = this.control & 8 ? 0x02 : 0x0d;
        this.ppi.setInputPort('c', switches | (this.pit.counters[2].out << 5));
    }

    writeControl(value) {
        const previous = this.control;
        this.control = value;
        if (!(value & 0x40)) {
            if (previous & 0x40) this.clockLowCycles = 0;
            this.batCycles = null;
        } else if (!(previous & 0x40) && this.clockLowCycles >= this.resetCycles) {
            this.batCycles = this.replyCycles;
        }
        if (value & 0x80) {
            this.ppi.setInputPort('a', 0);
            this.setIRQ1(false);
        }
        this.pit.counters[2].setGate(value & 1);
        this.updateSwitches();
        this.deliverBAT();
    }

    keyIn(byte) {
        if ((this.control & 0xc0) !== 0x40) return false;
        this.ppi.setInputPort('a', byte & 0xff);
        this.setIRQ1(true);
        return true;
    }

    deliverBAT() {
        if (this.batCycles === 0 && this.keyIn(0xaa)) this.batCycles = null;
    }

    nextWake() {
        return this.batCycles || Infinity;
    }

    advance(cycles) {
        if (!(this.control & 0x40)) {
            this.clockLowCycles = Math.min(this.resetCycles, this.clockLowCycles + cycles);
        }
        if (this.batCycles !== null && this.batCycles > 0) {
            this.batCycles = Math.max(0, this.batCycles - cycles);
            this.deliverBAT();
        }
    }

    timerOutput(channel, level) {
        if (channel === 2) this.updateSwitches();
        if (channel !== 1 || level) return;
        // A refresh pulse requests one dummy read. Preserve the DMA
        // controller's masking, priority, count and auto-initialization.
        this.dma.dreq(0, true);
        if (this.dma.pendingChannel()?.n === 0) this.dma.transfer(this.readByte, null, 1);
        this.dma.dreq(0, false);
    }

    getState() {
        const {control, clockLowCycles, batCycles} = this;
        return {control, clockLowCycles, batCycles};
    }

    setState({control, clockLowCycles, batCycles}) {
        this.control = control;
        this.clockLowCycles = clockLowCycles;
        this.batCycles = batCycles;
    }
}
