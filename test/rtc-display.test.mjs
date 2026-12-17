// DS3231 + MAX7219 goldens. The RTC harness is the same open-drain I2C
// master as the AT24C02 test; the matrix harness is LedControl's exact
// packet discipline (16 bits, latch on LOAD rising).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BoardImpl } from '../src/board.js';
import { registerRtcDisplay } from '../src/devices/rtc-display.js';

registerRtcDisplay();

const V = { id: 'VCC', kind: 'vcc', params: {}, terminals: ['vcc'] };
const G = { id: 'GND', kind: 'gnd', params: {}, terminals: ['gnd'] };
const net = (id, ...ts) => ({ id, terminals: ts.map(([part, terminal]) => ({ part, terminal })) });

describe('DS3231', () => {
    function rig(params = {}) {
        const board = new BoardImpl(5.0);
        board.setNetlist([V, G,
            { id: 'R1', kind: 'resistor', params: { ohms: 4700 }, terminals: ['a', 'b'] },
            { id: 'R2', kind: 'resistor', params: { ohms: 4700 }, terminals: ['a', 'b'] },
            { id: 'U1', kind: 'ds3231', params, terminals: ['vcc', 'gnd', 'sda', 'scl'] },
            { id: 'MCU', kind: 'mcu', params: {}, terminals: ['P1.0', 'P1.1'] },
        ], [
            net('nv', ['VCC', 'vcc'], ['R1', 'a'], ['R2', 'a'], ['U1', 'vcc']),
            net('ng', ['GND', 'gnd'], ['U1', 'gnd']),
            net('nscl', ['MCU', 'P1.0'], ['R1', 'b'], ['U1', 'scl']),
            net('nsda', ['MCU', 'P1.1'], ['R2', 'b'], ['U1', 'sda']),
        ]);
        let t = 0n;
        const tick = () => { t += 5_000n; board.advanceTo(t); };
        const scl = (h) => { board.setPin('P1.0', 'opendrain', h); tick(); };
        const sda = (h) => { board.setPin('P1.1', 'opendrain', h); tick(); };
        const sdaRead = () => board.readAnalog('P1.1') > 2.5;
        const start = () => { sda(true); scl(true); sda(false); scl(false); };
        const stop = () => { sda(false); scl(true); sda(true); };
        const wByte = (b) => {
            for (let i = 7; i >= 0; i--) { sda(!!((b >> i) & 1)); scl(true); scl(false); }
            sda(true); scl(true); const ack = !sdaRead(); scl(false);
            return ack;
        };
        const rByte = (ack) => {
            sda(true);
            let v = 0;
            for (let i = 7; i >= 0; i--) { scl(true); if (sdaRead()) v |= 1 << i; scl(false); }
            sda(!ack); scl(true); scl(false); sda(true);
            return v;
        };
        const readRegs = (reg, n) => {
            start(); wByte(0xd0); wByte(reg);
            start(); wByte(0xd1);
            const out = [];
            for (let i = 0; i < n; i++) out.push(rByte(i < n - 1));
            stop();
            return out;
        };
        const writeRegs = (reg, bytes) => {
            start(); wByte(0xd0); wByte(reg);
            for (const b of bytes) wByte(b);
            stop();
        };
        const advance = (ms) => { t += BigInt(ms) * 1_000_000n; board.advanceTo(t); };
        return { readRegs, writeRegs, advance };
    }

    it('keeps BCD time from power-on; register pointer wraps', () => {
        const r = rig();
        r.writeRegs(0x00, [0x30, 0x59, 0x23]);   // 23:59:30, 24h mode
        r.advance(31_000);
        const [sec, min, hour, , date] = r.readRegs(0x00, 5);
        assert.equal(sec, 0x01);
        assert.equal(min, 0x00);
        assert.equal(hour, 0x00, 'midnight rolled');
        assert.equal(date, 0x02, 'date advanced');
    });

    it('OSF powers up set and clears only when written zero — the lostPower dance', () => {
        const r = rig();
        assert.equal(r.readRegs(0x0f, 1)[0] & 0x80, 0x80, 'OSF set at power-on');
        r.writeRegs(0x0f, [0x00]);
        assert.equal(r.readRegs(0x0f, 1)[0] & 0x80, 0x00, 'cleared by writing zero');
    });

    it('temperature registers encode quarter degrees', () => {
        const r = rig({ temperature: 26.75 });
        const [msb, lsb] = r.readRegs(0x11, 2);
        assert.equal(msb, 26);
        assert.equal(lsb >> 6, 3, '0.75 °C = three quarters');
    });
});

describe('MAX7219', () => {
    function rig(chips = ['U1']) {
        const board = new BoardImpl(5.0);
        const cascaded = chips.includes('U2');
        board.setNetlist([V, G,
            ...chips.map(id => ({ id, kind: 'max7219', params: {}, terminals: ['vcc', 'gnd', 'din', 'clk', 'cs', 'dout'] })),
            { id: 'MCU', kind: 'mcu', params: {}, terminals: ['P1.0', 'P1.1', 'P1.2', 'P1.3'] },
        ], [
            net('nv', ['VCC', 'vcc'], ...chips.map(id => [id, 'vcc'])),
            net('ng', ['GND', 'gnd'], ...chips.map(id => [id, 'gnd'])),
            net('nd', ['MCU', 'P1.0'], ['U1', 'din']),
            net('nk', ['MCU', 'P1.1'], ...chips.map(id => [id, 'clk'])),
            net('nc', ['MCU', 'P1.2'], ...chips.map(id => [id, 'cs'])),
            net('cascade', ['U1', 'dout'], cascaded ? ['U2', 'din'] : ['MCU', 'P1.3']),
        ]);
        board.setPower(true);
        let t = 0n;
        const tick = () => { t += 2_000n; board.advanceTo(t); };
        const pin = (p, h) => { board.setPin(p, 'pushpull', h); tick(); };
        // Hold LOAD low for all words, with the farthest destination first.
        const packet = (...words) => {
            pin('P1.2', false);
            for (const word of words) {
                for (let i = 15; i >= 0; i--) {
                    pin('P1.1', false);
                    pin('P1.0', !!((word >> i) & 1));
                    pin('P1.1', true);
                }
            }
            pin('P1.1', false);
            pin('P1.2', true);
        };
        return { board, pin, packet, st: (id = 'U1') => board.getDeviceState(id) };
    }

    it('digit packets land in the framebuffer; shutdown gates the display', () => {
        const m = rig();
        assert.equal(m.st().shutdown, true, 'datasheet power-on state');
        m.packet(0x0c01);                         // leave shutdown
        m.packet(0x0b07);                         // scan all
        m.packet(0x01aa);                         // row 0
        m.packet(0x0855);                         // row 7
        const s = m.st();
        assert.equal(s.shutdown, false);
        assert.equal(s.digits[0], 0xaa);
        assert.equal(s.digits[7], 0x55);
        m.packet(0x00ff);                         // the no-op filler
        assert.equal(m.st().digits[0], 0xaa, 'no-op writes nothing');
    });

    it('DOUT presents DIN from clock 1 on falling edge 16, even with LOAD high', () => {
        const m = rig();
        const dout = () => m.board.nodeVoltage('cascade') > 2.5;
        m.pin('P1.2', true);
        for (let clock = 1; clock <= 17; clock++) {
            m.pin('P1.0', clock === 1);
            m.pin('P1.1', true);
            assert.equal(dout(), clock === 17, `DOUT during rising edge ${clock}`);
            m.pin('P1.1', false);
            assert.equal(dout(), clock === 16, `DOUT after falling edge ${clock}`);
        }
    });

    for (const chips of [['U1', 'U2'], ['U2', 'U1']]) {
        it(`latches both words on a shared LOAD with model order ${chips.join(', ')}`, () => {
            const m = rig(chips);
            m.packet(0x0c01, 0x0c01);
            assert.equal(m.st('U1').shutdown, false);
            assert.equal(m.st('U2').shutdown, false);
            m.packet(0x0155, 0x01aa);
            assert.equal(m.st('U1').digits[0], 0xaa);
            assert.equal(m.st('U2').digits[0], 0x55);
            m.packet(0x08a3, 0x00ff);
            m.packet(0x00ff, 0x080f);
            assert.equal(m.st('U1').digits[7], 0x0f);
            assert.equal(m.st('U2').digits[7], 0xa3);
        });
    }
});
