import assert from 'node:assert/strict';
import {stdin, stdout} from 'node:process';
import {
    createI80386DXCOM1EchoROM, createI80386DXCOM1InterruptROM, createI80386DXMemoryBoard, createI80386DXNMIROM,
    createI80386DXTimerInterruptROM, createI80386DXTimerPollROM
} from '../src/experimental/i80386dx-memory-board.js';

async function runCOM1(netBackend, cpuPackage, interrupts) {
    const rom = interrupts ? createI80386DXCOM1InterruptROM() : createI80386DXCOM1EchoROM();
    const board = createI80386DXMemoryBoard({
        enabled: true, netBackend, cpuPackage, com1: true, pic: interrupts, interrupts, rom
    });
    board.stepPhase({reset: true});
    if (interrupts) {
        const {cpu} = board.runPhases(512);
        assert.equal(cpu.status, 'halted', 'COM1 IRQ ROM did not reach its receive wait');
        assert.ok(cpu.eflags & 0x200, 'COM1 IRQ ROM did not enable interrupts');
    }
    for await (const input of stdin) {
        for (let offset = 0; offset < input.length; offset += 16) {
            const slice = input.subarray(offset, offset + 16);
            const output = Buffer.alloc(slice.length);
            for (const [index, byte] of slice.entries()) {
                board.serialIn(byte);
                let echoed = false;
                let returned = !interrupts;
                const previousInterrupts = interrupts ? board.snapshot().cpu.interruptCount : 0;
                for (let phase = 0; phase < 512; phase++) {
                    const transfer = board.stepPhase();
                    if (transfer?.kind === 'io-write' && transfer.address === 0x3f8) {
                        const bytes = board.drainSerial();
                        if (!bytes.length) continue; // Boot firmware may be programming the divisor.
                        assert.equal(bytes.length, 1);
                        output[index] = bytes[0];
                        echoed = true;
                    }
                    if (echoed && interrupts) {
                        const {cpu, pic} = board.snapshot();
                        returned = cpu.status === 'halted' && cpu.interruptCount === previousInterrupts + 1 && pic.isr === 0;
                    }
                    if (echoed && returned) break;
                }
                assert.ok(echoed, 'COM1 ROM did not transmit within 512 bus phases');
                assert.ok(returned, 'COM1 IRQ handler did not return within 512 bus phases');
                assert.equal(output[index], byte, 'COM1 ROM did not echo the input byte');
            }
            await new Promise((resolve, reject) => {
                stdout.write(output, error => error ? reject(error) : resolve());
            });
        }
    }
}

if (!process.argv.includes('--experimental')) {
    console.error('Pass --experimental to run the wired 386DX reset ROM.');
    process.exitCode = 1;
} else {
    const netBackend = process.argv.includes('--compiled') ? 'compiled' : 'reference';
    const cpuPackage = process.argv.includes('--pga') ? 'pga132' : 'signals';
    const com1 = process.argv.includes('--com1');
    const pic = process.argv.includes('--pic');
    const irq = process.argv.includes('--irq');
    const com1IRQ = process.argv.includes('--com1-irq');
    const nmi = process.argv.includes('--nmi');
    if ([com1, com1IRQ, pic, irq, nmi].filter(Boolean).length > 1) {
        console.error('Choose one of --com1, --com1-irq, --pic, --irq or --nmi.');
        process.exitCode = 1;
    } else if (com1 || com1IRQ) await runCOM1(netBackend, cpuPackage, com1IRQ);
    else if (pic || irq) runTimer(netBackend, cpuPackage, irq);
    else if (nmi) runNMI(netBackend, cpuPackage);
    else runPOST(netBackend, cpuPackage);
}

function runPOST(netBackend, cpuPackage) {
    const board = createI80386DXMemoryBoard({enabled: true, netBackend, cpuPackage});
    board.stepPhase({reset: true});
    const result = board.runPhases(512);
    assert.equal(result.cpu.status, 'halted');
    assert.equal(result.cpu.eax, 0x1796c35a);
    assert.equal(result.postByte, 0x5a);
    assert.equal(result.postWrites, 1);
    const bytes = [0x503, 0x504, 0x505, 0x506].map(address =>
        board.inspectMemory(`ram${address & 3}`).bytes[address >>> 2]);
    assert.deepEqual(bytes, [0x5a, 0xc3, 0x96, 0x17]);
    console.log(JSON.stringify({netBackend, cpuPackage, bytes, ...result}, null, 2));
}

function runTimer(netBackend, cpuPackage, interrupts) {
    const rom = interrupts ? createI80386DXTimerInterruptROM() : createI80386DXTimerPollROM();
    const board = createI80386DXMemoryBoard({
        enabled: true, netBackend, cpuPackage, pit: true, pic: true, interrupts, rom
    });
    board.stepPhase({reset: true});
    const result = board.runPhases(512);
    assert.equal(result.cpu.status, 'halted');
    assert.equal(result.postByte, interrupts ? 0x86 : 0x80);
    if (interrupts) {
        assert.equal(result.cpu.interruptCount, 1);
        assert.equal(result.cpu.lastVector, 8);
        assert.equal(result.cpu.sp, 0x8000);
    }
    assert.equal(result.postWrites, 1);
    assert.equal(result.pic.isr, 0);
    console.log(JSON.stringify({netBackend, cpuPackage, ...result}, null, 2));
}

function runNMI(netBackend, cpuPackage) {
    const board = createI80386DXMemoryBoard({
        enabled: true, netBackend, cpuPackage, nmi: true, rom: createI80386DXNMIROM()
    });
    board.stepPhase({reset: true});
    assert.equal(board.runPhases(240).cpu.status, 'halted');
    board.stepPhase({nmiLevel: true});
    const result = board.runPhases(240);
    assert.equal(result.cpu.status, 'halted');
    assert.equal(result.cpu.lastVector, 2);
    assert.equal(result.cpu.sp, 0x8000);
    assert.equal(result.postWrites, 1);
    console.log(JSON.stringify({netBackend, cpuPackage, ...result}, null, 2));
}
