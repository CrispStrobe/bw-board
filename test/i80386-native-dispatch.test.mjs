import test from 'node:test';
import assert from 'node:assert/strict';
import {ExperimentalI80386ATMachine,
  PCAT80386_EXPERIMENTAL_4M_HDD_XV6_SMP} from '../src/experimental/i80386-at-machine.js';
import {createI80386NativeDispatcher} from
  '../src/experimental/i80386-native-dispatch.js';

import {decodeI80386NativeByteBlock} from '../src/experimental/i80386-native-byte-block.js';
import {createI80386DebugTarget} from '../src/i80386-debug.js';
import {createI80386Adapter} from '../src/i80386-adapter.js';

const CODE = 0x80120000, PHYSICAL = 0x120000;

function fixture(machine = new ExperimentalI80386ATMachine(PCAT80386_EXPERIMENTAL_4M_HDD_XV6_SMP)) {
  const put32 = (address, value) => {
    for (let i = 0; i < 4; i++) machine._write386(address + i, value >>> (8 * i) & 255);
  };
  put32(0x1800, 0x4007);
  put32(0x4000 + 0x120 * 4, PHYSICAL | 7);
  // MOV EAX,1; CMP EAX,2; JNZ back to MOV.
  const code = [0xb8, 1, 0, 0, 0, 0x83, 0xf8, 2, 0x75, 0xf6];
  code.forEach((byte, i) => machine._write386(PHYSICAL + i, byte));
  const cpu = machine.cpu;
  cpu.segmentCaches[1] = {base: 0, limit: 0xffffffff, default32: true,
    present: true, code: true, readable: true, writable: false};
  cpu.segmentCaches[3] = {base: 0, limit: 0xffffffff, default32: true,
    present: true, code: false, readable: true, writable: true};
  cpu.cr0 = 0x80000001;
  cpu.cr3 = 0x1000;
  cpu.eip = CODE;
  cpu._translate(CODE);
  machine._chipDebt = 0;
  machine._chipDeadline = 1000;
  return machine;
}

function state(machine) {
  const cpu = machine.cpu;
  return {architecture: structuredClone(cpu._snapshotInstruction()),
    cr0: cpu.cr0, cr2: cpu.cr2, cr3: cpu.cr3, cr4: cpu.cr4,
    gdtr: {...cpu.gdtr}, idtr: {...cpu.idtr}, shutdown: cpu.shutdown,
    cpuCycles: cpu.cycles,
    cycles: machine.cycles, chipDebt: machine._chipDebt};
}

test('a timer horizon ends the batch before real LAPIC delivery and handler execution', async () => {
  const fast = fixture(), legacy = fixture(), slow = fixture();
  const events = new Map();
  const handler = CODE + 0x100;
  for (const machine of [fast, legacy, slow]) {
    const cpu = machine.cpu;
    const put = (offset, bytes) => bytes.forEach((byte, index) =>
      machine._write386(PHYSICAL + offset + index, byte));
    // Flat ring-zero GDT; vector 40h enters a real 32-bit interrupt gate.
    put(0x208, [0xff, 0xff, 0, 0, 0, 0x9a, 0xcf, 0]);
    put(0x210, [0xff, 0xff, 0, 0, 0, 0x92, 0xcf, 0]);
    put(0x500, [handler & 255, (handler >>> 8) & 255, 8, 0,
      0, 0x8e, (handler >>> 16) & 255, handler >>> 24]);
    put(0x100, [0xbb, 0x78, 0x56, 0x34, 0x12]); // MOV EBX,12345678h
    cpu.gdtr = {base: CODE + 0x200, limit: 0x17};
    cpu.idtr = {base: CODE + 0x300, limit: 0x207};
    cpu.cs = 8;
    cpu.ss = 0x10;
    cpu.segmentCaches[2] = {...cpu.segmentCaches[3]};
    cpu.esp = CODE + 0xf00;
    cpu.eflags |= 0x200;
    machine._mpReady = true;
    machine._lapic[0x320 >>> 2] = 0x40;
    machine._lapic[0xf0 >>> 2] = 0x100;
    machine._lapicTimerInterval = 1000;
    machine._lapicTimerNext = 29 * machine.functionalInstructionCycles;
    const seen = [];
    machine.hooks.onInterrupt = event => seen.push(event);
    events.set(machine, seen);
  }
  const dispatcher = await createI80386NativeDispatcher(fast);
  const legacyDispatcher = await createI80386NativeDispatcher(legacy, {blockInstructions: 16});
  assert.equal(dispatcher.run(64), 29);
  let legacyRetired = legacyDispatcher.run(64);
  assert.equal(legacyRetired, 16);
  while (legacyRetired < 29) legacyRetired += legacyDispatcher.run(64);
  assert.equal(legacyRetired, 29);
  for (let i = 0; i < 29; i++) slow.step();
  assert.deepEqual(state(fast), state(slow));
  assert.deepEqual(state(fast), state(legacy));
  assert.deepEqual(events.get(fast), []);
  assert.equal(fast.cpu.ebx, 0);
  // The next dispatch must use ordinary interrupt delivery, execute the
  // handler's first instruction and leave no native retirement past expiry.
  assert.equal(dispatcher.run(64), 1);
  assert.equal(legacyDispatcher.run(64), 1);
  slow.step();
  assert.deepEqual(events.get(fast), [{vector: 0x40, source: 'lapic-timer'}]);
  assert.deepEqual(events.get(fast), events.get(slow));
  assert.deepEqual(events.get(fast), events.get(legacy));
  assert.equal(fast.cpu.ebx, 0x12345678);
  assert.equal(fast.cpu.eip, handler + 5);
  assert.ok(!fast.cpu.lastFault);
  assert.equal(fast.cpu.shutdown, false);
  assert.deepEqual(state(fast), state(slow));
  assert.deepEqual(state(fast), state(legacy));
  assert.equal(dispatcher.stats.instructions, 29);
  assert.equal(fast._lapicTimerNext, slow._lapicTimerNext);
  assert.deepEqual(fast.mem.slice(PHYSICAL + 0xeec, PHYSICAL + 0xf00),
    slow.mem.slice(PHYSICAL + 0xeec, PHYSICAL + 0xf00));
});

test('dispatcher attaches shared RAM and counts native guest steps', async () => {
  const fast = fixture(), slow = fixture();
  const dispatcher = await createI80386NativeDispatcher(fast);
  assert.equal(fast.mem.buffer, dispatcher.ramBridge.memory.buffer);
  assert.equal(dispatcher.run(6), 6);
  for (let i = 0; i < 6; i++) slow.step();
  assert.deepEqual(state(fast), state(slow));
  assert.equal(dispatcher.stats.blockCalls, 1);
  assert.equal(dispatcher.stats.instructions, 6);
  assert.throws(() => dispatcher.run(0), RangeError);
});

test('concurrent native dispatchers share the RAM attached to the machine', async () => {
  const fast = fixture(), slow = fixture();
  const [first, second] = await Promise.all([
    createI80386NativeDispatcher(fast),
    createI80386NativeDispatcher(fast),
  ]);
  assert.equal(first.ramBridge, second.ramBridge);
  assert.equal(second.ramBridge.memory.buffer, fast.mem.buffer);
  for (const dispatcher of [first, second]) {
    assert.equal(dispatcher.run(6), 6);
    for (let step = 0; step < 6; step++) slow.step();
    assert.deepEqual(state(fast), state(slow));
  }
});

test('one adapter shares concurrent WASM startup and can retry a refused startup', async () => {
  const adapter = createI80386Adapter();
  const refused = await Promise.allSettled([
    adapter.enableNativeBlocks({blockInstructions: 0}),
    adapter.enableNativeBlocks(),
  ]);
  for (const result of refused) {
    assert.equal(result.status, 'rejected');
    assert.match(result.reason.message, /invalid native dispatcher cache or block budget/);
  }
  assert.equal(adapter.nativeDispatcher, null);
  const [first, second] = await Promise.all([
    adapter.enableNativeBlocks(),
    adapter.enableNativeBlocks(),
  ]);
  assert.equal(first, second);
  assert.equal(first, adapter.nativeDispatcher);
});

test('native debug slices spend the resume exemption before a breakpoint is installed', async () => {
  const fast = fixture(), slow = fixture();
  const nativeDispatcher = await createI80386NativeDispatcher(fast);
  const target = createI80386DebugTarget({
    machine: fast, nativeDispatcher, runNativeBlocks: nativeDispatcher.run
  });
  const reference = createI80386DebugTarget({machine: slow});
  const cycleNs = 1e9 / fast.clockHz;
  const loopNs = 3 * fast.functionalInstructionCycles * cycleNs;
  const haltReasons = [];
  target.onHalt(reason => haltReasons.push(reason));
  reference.halt();
  target.halt();
  reference.run();
  target.run();
  // Retire one full loop and return to the exact address we resumed at.
  assert.equal(reference.runFor(loopNs), 'budget');
  assert.equal(target.runFor(loopNs), 'budget');
  assert.equal(nativeDispatcher.stats.instructions, 3);
  assert.equal(fast.cpu.pc, CODE);
  assert.deepEqual(state(fast), state(slow));

  reference.setBreakpoint({kind: 'code', addr: CODE});
  const id = target.setBreakpoint({kind: 'code', addr: CODE});
  assert.equal(reference.runFor(loopNs), 'halted');
  assert.equal(target.runFor(loopNs), 'halted');
  assert.deepEqual(haltReasons.at(-1), {cause: 'breakpoint', bp: id});
  assert.deepEqual(state(fast), state(slow));

  reference.step('insn');
  target.step('insn');
  assert.equal(reference.runFor(loopNs), 'halted');
  assert.equal(target.runFor(loopNs), 'halted');
  assert.deepEqual(haltReasons.at(-1), {cause: 'step'});
  assert.equal(nativeDispatcher.stats.instructions, 3);
  assert.deepEqual(state(fast), state(slow));
});

test('an idle ATA export between native 386 batches owns its bytes and boundary', async () => {
  const geometry = {cylinders: 1, heads: 1, sectors: 2};
  const source = new Uint8Array(1024).fill(0xcc);
  const adapter = createI80386Adapter({
    config: PCAT80386_EXPERIMENTAL_4M_HDD_XV6_SMP,
    ataImage: source, ataGeometry: geometry
  });
  const machine = fixture(adapter.machine);
  const dispatcher = await adapter.enableNativeBlocks();
  const target = createI80386DebugTarget(adapter);
  const loopNs = 3 * machine.functionalInstructionCycles * 1e9 / machine.clockHz;

  target.run();
  assert.equal(target.runFor(loopNs), 'budget');
  assert.equal(dispatcher.stats.instructions, 3);
  assert.equal((await target.snapshotAtaMaster()).refused.code, 'snapshot-running');
  target.halt();

  const ata = machine.ata;
  ata.writeRegister(6, 0xa0);
  ata.writeRegister(2, 1);
  ata.writeRegister(3, 1);
  ata.writeRegister(4, 0);
  ata.writeRegister(5, 0);
  ata.writeRegister(7, 0x30);
  assert.equal((await target.snapshotAtaMaster()).refused.code, 'snapshot-ata-busy');
  for (let word = 0; word < 256; word++) ata.writeData16(0x5742);

  const snapshot = await target.snapshotAtaMaster();
  assert.equal(snapshot.refused, undefined);
  assert.deepEqual(snapshot.geometry, geometry);
  assert.deepEqual(snapshot.boundary, {cpuCycles: 3, machineCycles: machine.cycles});
  assert.equal(snapshot.bytes[0], 0x42);
  assert.equal(snapshot.bytes[511], 0x57);
  assert.equal(snapshot.bytes[512], 0xcc);
  assert.ok(source.every(byte => byte === 0xcc));
  snapshot.bytes[0] = 0;
  assert.equal((await target.snapshotAtaMaster()).bytes[0], 0x42);
  target.run();
  assert.equal(target.runFor(loopNs), 'budget');
  assert.equal(dispatcher.stats.instructions, 6);
});

test('dispatcher amortizes a full batch without crossing caller or device budgets', async () => {
  for (const [caller, chip, lapic, expected] of [
    [64, 1000, null, 64],
    [23, 1000, null, 23],
    [64, 19, null, 19],
    [64, 1000, 29, 29],
    [64, 19, 29, 19],
  ]) {
    const fast = fixture(), slow = fixture();
    for (const machine of [fast, slow]) {
      machine._chipDeadline = chip * machine.functionalInstructionCycles;
      if (lapic !== null) {
        machine._lapicTimerInterval = 1000;
        machine._lapicTimerNext = lapic * machine.functionalInstructionCycles;
      }
    }
    const dispatcher = await createI80386NativeDispatcher(fast);
    assert.equal(dispatcher.run(caller), expected);
    for (let i = 0; i < expected; i++) slow.step();
    assert.deepEqual(state(fast), state(slow));
    assert.equal(dispatcher.stats.blockCalls, 1);
    assert.equal(dispatcher.stats.instructions, expected);
  }
});

test('an explicit smaller native batch remains supported', async () => {
  const fast = fixture(), slow = fixture();
  const dispatcher = await createI80386NativeDispatcher(fast, {blockInstructions: 16});
  assert.equal(dispatcher.run(64), 16);
  for (let i = 0; i < 16; i++) slow.step();
  assert.deepEqual(state(fast), state(slow));
});

test('larger batches preserve device progress across repeated chip horizons', async () => {
  const fast = fixture(), slow = fixture();
  const dispatcher = await createI80386NativeDispatcher(fast);
  const total = 4099;
  let retired = 0;
  while (retired < total)
    retired += dispatcher.run(Math.min(64, total - retired));
  for (let i = 0; i < total; i++) slow.step();
  assert.deepEqual(state(fast), state(slow));
  const devices = machine => ({
    deadline: machine._chipDeadline,
    pitFraction: machine.chips.pit1._frac,
    pitCounters: machine.chips.pit1.counters.map(counter => ({...counter, hooks: undefined})),
    rtcPhase: machine.chips.rtc1.cyclePhase,
    rtcPeriodicPhase: machine.chips.rtc1.periodicPhase,
    cgaCycles: machine.chips.cga1.cycles,
  });
  assert.deepEqual(devices(fast), devices(slow));
  assert.ok(dispatcher.stats.instructions > 64);
});

test('a cached full batch yields to pending interrupts, timer expiry and debug traps', async () => {
  const triggers = [
    machine => { machine._nmiPending = true; },
    machine => {
      machine._mpReady = true;
      machine.cpu.eflags |= 0x200;
      machine._lapicTimerPending = true;
      machine._lapic[0x320 >>> 2] = 0x40;
    },
    machine => {
      machine._lapicTimerInterval = 1000;
      machine._lapicTimerNext = machine.cycles;
    },
    machine => { machine.cpu.eflags |= 0x100; },
  ];
  for (const trigger of triggers) {
    const fast = fixture(), slow = fixture();
    const dispatcher = await createI80386NativeDispatcher(fast);
    assert.equal(dispatcher.run(63), 63); // Return to the cached block start.
    for (let i = 0; i < 63; i++) slow.step();
    for (const machine of [fast, slow]) trigger(machine);
    const nativeBefore = dispatcher.stats.instructions;
    assert.equal(dispatcher.run(64), 1);
    slow.step();
    assert.equal(dispatcher.stats.instructions, nativeBefore);
    assert.deepEqual(state(fast), state(slow));
    assert.equal(fast.cpu.shutdown, slow.cpu.shutdown);
    assert.equal(fast.cpu.lastFault?.vector, slow.cpu.lastFault?.vector);
    assert.equal(fast._nmiPending, slow._nmiPending);
    assert.equal(fast._lapicTimerPending, slow._lapicTimerPending);
  }
});

test('dispatcher interprets unsupported and stale bytes', async () => {
  const fast = fixture(), slow = fixture();
  const dispatcher = await createI80386NativeDispatcher(fast);
  dispatcher.run(63);
  for (let i = 0; i < 63; i++) slow.step();
  for (const machine of [fast, slow]) machine._write386(PHYSICAL, 0x40); // INC EAX
  assert.equal(dispatcher.run(64), 1);
  slow.step();
  assert.deepEqual(state(fast), state(slow));
  assert.equal(dispatcher.stats.instructions, 63);
});

test('a cached full batch yields to a newly faulting code mapping', async () => {
  const fast = fixture(), slow = fixture();
  const dispatcher = await createI80386NativeDispatcher(fast);
  assert.equal(dispatcher.run(63), 63);
  for (let i = 0; i < 63; i++) slow.step();
  for (const machine of [fast, slow])
    machine._write386(0x4000 + 0x120 * 4, 0); // Revoke code-page presence.
  assert.equal(dispatcher.run(64), 1);
  slow.step();
  assert.equal(dispatcher.stats.instructions, 63);
  assert.deepEqual(state(fast), state(slow));
  assert.equal(fast.cpu.lastFault?.vector, slow.cpu.lastFault?.vector);
  assert.equal(fast.cpu.shutdown, slow.cpu.shutdown);
});

test('dispatcher skips native admission for 16-bit code', async () => {
  const fast = fixture(), slow = fixture();
  const dispatcher = await createI80386NativeDispatcher(fast);
  for (const machine of [fast, slow])
    machine.cpu.segmentCaches[1].default32 = false;
  assert.equal(dispatcher.run(16), 1);
  slow.step();
  assert.deepEqual(state(fast), state(slow));
  assert.equal(dispatcher.stats.ineligibleModeSteps, 1);
  assert.equal(dispatcher.stats.attempts, 0);
});

test('the 386 debug loop interprets 16-bit guest code without dispatch overhead', async () => {
  const fast = fixture(), slow = fixture();
  const nativeDispatcher = await createI80386NativeDispatcher(fast);
  const target = createI80386DebugTarget({
    machine: fast, nativeDispatcher, runNativeBlocks: nativeDispatcher.run
  });
  const reference = createI80386DebugTarget({machine: slow});
  for (const machine of [fast, slow])
    machine.cpu.segmentCaches[1].default32 = false;
  reference.run();
  target.run();
  assert.equal(reference.runFor(1), 'budget');
  assert.equal(target.runFor(1), 'budget');
  assert.equal(nativeDispatcher.stats.ineligibleModeSteps, 0);
  assert.equal(nativeDispatcher.stats.attempts, 0);
  assert.deepEqual(state(fast), state(slow));
});

test('a CPU without translation-cache storage keeps ordinary fallback', async () => {
  const fast = fixture(), slow = fixture();
  for (const machine of [fast, slow]) {
    machine.cpu._translationCacheEnabled = false;
    delete machine.cpu._translations;
  }
  const dispatcher = await createI80386NativeDispatcher(fast);
  for (let i = 0; i < 12; i++) {
    assert.equal(dispatcher.run(63), 1);
    slow.step();
    assert.deepEqual(state(fast), state(slow));
  }
  assert.equal(dispatcher.stats.instructions, 0);
  assert.equal(dispatcher.stats.decoded, 0);
});

test('a cold negative retries when ordinary execution fills its code translation', async () => {
  const fast = fixture(), slow = fixture();
  for (const machine of [fast, slow]) machine.cpu.invalidateTranslationCache();
  const generation = fast.cpu._translationGeneration;
  const dispatcher = await createI80386NativeDispatcher(fast);
  assert.equal(dispatcher.run(63), 1); // MOV primes the missing translation.
  slow.step();
  assert.equal(fast.cpu._translationGeneration, generation, 'TLB fill does not change generation');
  assert.equal(dispatcher.stats.decoded, 0);
  assert.deepEqual(state(fast), state(slow));
  assert.equal(dispatcher.run(63), 2); // CMP/JNZ returns to the cold-negative entry.
  slow.step(); slow.step();
  assert.equal(dispatcher.run(63), 63);
  for (let i = 0; i < 63; i++) slow.step();
  assert.deepEqual(state(fast), state(slow));
  assert.equal(dispatcher.stats.decoded, 2);
  assert.equal(dispatcher.stats.instructions, 65);
});

for (const [description, oldCode] of [
  ['unsupported opcode', [0x40, 0xeb, 0xfd]], // INC EAX; JMP back.
  ['single decoded instruction', [0xb8, 1, 0, 0, 0, 0xeb, 0xf9]], // MOV EAX,1; JMP back.
]) {
  test(`a cached ${description} becomes native after code is replaced in place`, async () => {
    const fast = fixture(), slow = fixture();
    const nativeCode = fast.mem.slice(PHYSICAL, PHYSICAL + 10);
    const replace = bytes => {
      for (const machine of [fast, slow])
        bytes.forEach((byte, i) => machine.cpu._writeLinear(CODE + i, 1, byte));
    };
    replace(oldCode);
    const dispatcher = await createI80386NativeDispatcher(fast);
    const advance = budget => {
      const retired = dispatcher.run(budget);
      for (let i = 0; i < retired; i++) slow.step();
      assert.deepEqual(state(fast), state(slow));
    };
    for (let i = 0; i < 16; i++) advance(3);
    assert.equal(dispatcher.stats.instructions, 0);
    assert.equal(fast.cpu.eip, CODE);
    const translation = fast.cpu._translations[(CODE >>> 12) & 511];
    replace(nativeCode);
    assert.equal(fast.cpu._translations[(CODE >>> 12) & 511], translation,
      'ordinary code writes keep the live code translation');

    advance(3);
    assert.ok(dispatcher.stats.instructions > 0, 'replacement code becomes native at the original address');
  });
}

for (const primeRemap of [false, true]) {
  test(`a warm decode miss retries a remap with ${primeRemap ? 'warm' : 'cold'} translation`, async () => {
    const fast = fixture(), slow = fixture();
    const replacement = fast.mem.slice(PHYSICAL, PHYSICAL + 10);
    for (const machine of [fast, slow]) {
      machine._write386(PHYSICAL, 0x40); // Unsupported INC EAX.
      machine.mem.set(replacement, 0x130000);
    }
    const dispatcher = await createI80386NativeDispatcher(fast);
    assert.equal(dispatcher.run(3), 1);
    slow.step();
    assert.equal(dispatcher.stats.instructions, 0);

    const generation = fast.cpu._translationGeneration;
    const directory = fast.cpu.cr3;
    for (const machine of [fast, slow]) {
      // The old physical code page stays untouched. Only its PTE changes.
      for (let i = 0; i < 4; i++) machine._write386(0x4480 + i, 0x130007 >>> (8 * i) & 255);
      machine.cpu.eip = CODE;
      if (primeRemap) machine.cpu._translate(CODE);
    }
    assert.equal(fast.cpu.cr3, directory);
    assert.ok(fast.cpu._translationGeneration > generation);
    assert.equal(fast.mem[PHYSICAL], 0x40);
    if (!primeRemap) {
      assert.equal(dispatcher.run(1), 1);
      slow.step();
      // The interpreter filled the replacement translation while retiring
      // MOV. Revisit the original loop head through its conditional branch.
      assert.equal(dispatcher.run(2), 2);
      slow.step();
      slow.step();
      assert.equal(fast.cpu.eip, CODE);
    }
    const nativeBefore = dispatcher.stats.instructions;
    assert.equal(dispatcher.run(6), 6);
    assert.equal(dispatcher.stats.instructions - nativeBefore, 6);
    for (let i = 0; i < 6; i++) slow.step();
    assert.deepEqual(state(fast), state(slow));
  });
}

test('CPU reset drops the previous boot’s cached native misses', async () => {
  const fast = fixture(), slow = fixture();
  for (const machine of [fast, slow]) {
    machine.mem.set(machine.mem.slice(PHYSICAL, PHYSICAL + 10), 0x130000);
    machine._write386(PHYSICAL, 0x40); // Unsupported INC EAX.
  }
  const dispatcher = await createI80386NativeDispatcher(fast);
  assert.equal(dispatcher.run(3), 1);
  slow.step();
  assert.equal(dispatcher.stats.instructions, 0);

  for (const machine of [fast, slow]) {
    const {cpu} = machine;
    const csCache = {...cpu.segmentCaches[1]};
    cpu.reset();
    // Model the next boot reusing the selector, CR3 and linear address
    // while mapping a new physical code page.
    for (let i = 0; i < 4; i++) machine._write386(0x4480 + i, 0x130007 >>> (8 * i) & 255);
    cpu.segmentCaches[1] = csCache;
    cpu.cr0 = 0x80000001;
    cpu.cr3 = 0x1000;
    cpu.eip = CODE;
    cpu._translate(CODE);
    machine._chipDebt = 0;
    machine._chipDeadline = 1000;
  }
  assert.equal(dispatcher.run(6), 6);
  assert.equal(dispatcher.stats.instructions, 6);
  for (let i = 0; i < 6; i++) slow.step();
  assert.deepEqual(state(fast), state(slow));
});

test('native REP MOVSD invalidates misses on the destination code page', async () => {
  const fast = fixture(), slow = fixture();
  const copy = CODE + 0x1000;
  const source = copy + 0x100;
  const nativeCode = fast.mem.slice(PHYSICAL, PHYSICAL + 12);
  for (const machine of [fast, slow]) {
    const put = (address, bytes) =>
      bytes.forEach((byte, i) => machine._write386(address + i, byte));
    put(0x4000 + 0x11f * 4, [7, 0xf0, 0x11, 0]); // Destination page before CODE.
    put(0x4000 + 0x121 * 4, [7, 0x10, 0x12, 0]); // Copy routine and source.
    put(PHYSICAL + 0x1000, [0xf3, 0xa5]); // REP MOVSD.
    put(PHYSICAL + 0x1104, nativeCode);
    put(PHYSICAL, [0x40, 0xeb, 0xfd]); // Cached unsupported loop.
    machine.cpu._translate(CODE, {write: true}); // Admit the dirty destination page.
    machine.cpu.segmentCaches[0] = {...machine.cpu.segmentCaches[3]};
  }

  const dispatcher = await createI80386NativeDispatcher(fast);
  assert.equal(dispatcher.run(3), 1);
  slow.step();
  assert.equal(dispatcher.stats.instructions, 0);

  for (const machine of [fast, slow]) {
    const {cpu} = machine;
    cpu.eip = copy;
    cpu.esi = source;
    cpu.edi = CODE - 4;
    cpu.ecx = 4;
    machine.step(); // Prime REP on the previous page, without writing CODE.
    assert.equal(cpu.edi, CODE);
  }
  assert.equal(dispatcher.run(3), 3);
  assert.equal(dispatcher.stats.repMovIterations, 3);
  for (let i = 0; i < 3; i++) slow.step();
  assert.deepEqual(state(fast), state(slow));
  assert.deepEqual(fast.mem.slice(PHYSICAL, PHYSICAL + 12), nativeCode);

  fast.cpu.eip = slow.cpu.eip = CODE;
  assert.equal(dispatcher.run(3), 3);
  for (let i = 0; i < 3; i++) slow.step();
  assert.deepEqual(state(fast), state(slow));
});

for (const moveToNativeRam of [false, true]) {
  const opening = moveToNativeRam ? 'a changed operand page' : 'a data TLB fill';
  test(opening + ' retries a native miss with a warm code translation', async () => {
    const fast = fixture(), slow = fixture();
    const data = CODE + 0x1000;
    for (const machine of [fast, slow]) {
      const put = (address, bytes) =>
        bytes.forEach((byte, i) => machine._write386(address + i, byte));
      put(PHYSICAL, [0x8b, 0x06, 0x83, 0xf8, 2, 0x75, 0xf9]); // MOV EAX,[ESI]; CMP; JNZ.
      put(0x4484, [7, 0x10, 0x12, 0]); // Native-capable extended RAM.
      put(0x4488, [7, 0x20, 0, 0]); // Conventional RAM, never admitted to WASM.
      put(PHYSICAL + 0x1000, [1, 0, 0, 0]);
      put(0x2000, [1, 0, 0, 0]);
      machine.cpu._translate(CODE);
      machine.cpu.esi = moveToNativeRam ? data + 0x1000 : data;
      if (moveToNativeRam) {
        machine.cpu._translate(data);
        machine.cpu._translate(data + 0x1000);
      }
    }
    const codeTranslation = fast.cpu._translations[(CODE >>> 12) & 511];
    const generation = fast.cpu._translationGeneration;
    const dispatcher = await createI80386NativeDispatcher(fast);
    assert.equal(dispatcher.run(6), 1); // The first load still uses the interpreter.
    slow.step();
    assert.equal(fast.cpu.eax, 1);
    assert.deepEqual(state(fast), state(slow));

    if (moveToNativeRam) fast.cpu.esi = slow.cpu.esi = data;
    assert.equal(dispatcher.run(2), 2);
    slow.step();
    slow.step();
    assert.equal(fast.cpu.eip, CODE);
    assert.equal(fast.cpu._translationGeneration, generation);
    assert.equal(fast.cpu._translations[(CODE >>> 12) & 511], codeTranslation);
    assert.equal(dispatcher.run(6), 6);
    for (let i = 0; i < 6; i++) slow.step();
    assert.equal(dispatcher.stats.instructions, 8);
    assert.deepEqual(state(fast), state(slow));
  });
}

for (const [prefix, operand] of [
  [[0xb9, 7, 0, 0, 0], [0x05, 0x00, 0x10, 0x12, 0x80]], // MOV ECX,7; MOV EAX,[absolute].
  [[0xb9, 7, 0, 0, 0, 0x90], [0x06]], // MOV ECX,7; NOP; MOV EAX,[ESI].
]) {
  const prefixSteps = prefix.length === 5 ? 1 : 2;
  test('a ' + prefixSteps + '-instruction prefix grows after its cold operand is read', async () => {
    const fast = fixture(), slow = fixture();
    const data = CODE + 0x1000;
    for (const machine of [fast, slow]) {
      const put = (address, bytes) =>
        bytes.forEach((byte, i) => machine._write386(address + i, byte));
      const code = [...prefix, 0x8b, ...operand, 0x83, 0xf8, 2, 0x75];
      code.push(-(code.length + 1) & 255); // JNZ back to the full block head.
      put(PHYSICAL, code);
      put(0x4484, [7, 0x10, 0x12, 0]);
      put(PHYSICAL + 0x1000, [1, 0, 0, 0]);
      machine.cpu._translate(CODE);
      machine.cpu.esi = data;
    }
    const dispatcher = await createI80386NativeDispatcher(fast);
    const advance = (budget, expected) => {
      assert.equal(dispatcher.run(budget), expected);
      for (let i = 0; i < expected; i++) slow.step();
      assert.deepEqual(state(fast), state(slow));
    };
    advance(6, prefixSteps);
    advance(1, 1); // The interpreter populates the operand page.
    advance(2, 2);
    assert.equal(fast.cpu.eip, CODE);
    const nativeBefore = dispatcher.stats.instructions;
    advance(prefixSteps + 3, prefixSteps + 3);
    assert.equal(dispatcher.stats.instructions - nativeBefore, prefixSteps + 3);
    assert.equal(fast.cpu.eip, CODE);
  });
}

test('growing a partial block at cache capacity keeps the unrelated entry', async () => {
  const machine = fixture();
  const data = CODE + 0x1000;
  [7, 0x10, 0x12, 0].forEach((byte, i) => machine._write386(0x4484 + i, byte));
  machine._write386(PHYSICAL + 0x1000, 1);
  // MOV ECX,7; NOP; MOV EAX,[ESI]; CMP EAX,2; JNZ back.
  [0xb9, 7, 0, 0, 0, 0x90, 0x8b, 0x06, 0x83, 0xf8, 2, 0x75, 0xf3]
    .forEach((byte, i) => machine._write386(PHYSICAL + 0x100 + i, byte));
  machine.cpu._translate(CODE);
  machine.cpu.esi = data;
  const dispatcher = await createI80386NativeDispatcher(machine, {maxCachedBlocks: 2});
  assert.equal(dispatcher.run(3), 3);
  assert.equal(dispatcher.stats.decoded, 1);
  machine.cpu.eip = CODE + 0x100;
  assert.equal(dispatcher.run(5), 2);
  assert.equal(dispatcher.stats.decoded, 2);

  machine.cpu._translate(data);
  machine.cpu.eip = CODE + 0x100;
  assert.equal(dispatcher.run(5), 5);
  assert.equal(dispatcher.stats.decoded, 3);

  machine.cpu.eip = CODE;
  assert.equal(dispatcher.run(3), 3);
  assert.equal(dispatcher.stats.decoded, 3);
});

for (const [description, prefix, prefixSteps, read, entryRegisters, cold] of [
  ['an immediate address on a cold page', [0xbe, 0x00, 0x10, 0x12, 0x80], 1, [0x06], {}, true],
  ['a register copy', [0x89, 0xfe], 1, [0x06], {edi: CODE + 0x1000}],
  ['chained register copies', [0x89, 0xd7, 0x89, 0xfe], 2, [0x06], {edx: CODE + 0x1000}],
  ['a scaled index with a constant base',
    [0xbe, 0, 0, 0x12, 0x80, 0xbf, 0, 8, 0, 0], 2, [0x04, 0x7e], {}],
  ['LEA with a scaled index',
    [0x8d, 0x74, 0x93, 0x10], 1, [0x06], {ebx: CODE + 0x1000 - 20, edx: 1}],
  ['LEA and negative ADD on a cold page',
    [0x8d, 0x74, 0x93, 0x10, 0x83, 0xc6, 0xf0], 2, [0x06], {ebx: CODE + 0x1000 - 4, edx: 1}, true],
  ['a masked page offset on a cold page',
    [0x89, 0xfe, 0x81, 0xe6, 0xff, 0x0f, 0, 0, 0x81, 0xce, 0, 0x10, 0x12, 0x80],
    3, [0x06], {edi: 0x23456000}, true],
  ['a left shift with a masked count',
    [0x89, 0xfe, 0xc1, 0xe6, 0x24], 2, [0x06], {edi: 0x08012100}],
  ['a logical right shift of an unsigned register',
    [0x89, 0xfe, 0xc1, 0xee, 0x1f], 2, [0x04, 0x33], {edi: 0x80000000, ebx: CODE + 0x0fff}],
  ['a zero effective shift count',
    [0x89, 0xfe, 0xc1, 0xee, 0x20], 2, [0x06], {edi: CODE + 0x1000}],
  ['an overflowing ADD',
    [0xbe, 0xf0, 0xff, 0xff, 0xff, 0x81, 0xc6, 0x10, 0x10, 0x12, 0x80], 2, [0x06], {}],
]) {
  test(description + ' admits the data page established by the register prefix', async () => {
    const fast = fixture(), slow = fixture();
    const data = CODE + 0x1000;
    for (const machine of [fast, slow]) {
      const put = (address, bytes) =>
        bytes.forEach((byte, i) => machine._write386(address + i, byte));
      const code = [...prefix, 0x8b, ...read, 0x83, 0xf8, 2, 0x75];
      code.push(-(code.length + 1) & 255);
      put(PHYSICAL, code);
      put(0x4484, [7, 0x10, 0x12, 0]);
      put(PHYSICAL + 0x1000, [1, 0, 0, 0]);
      machine.cpu._translate(CODE);
      if (!cold) machine.cpu._translate(data);
      Object.assign(machine.cpu, entryRegisters);
    }
    const dispatcher = await createI80386NativeDispatcher(fast);
    const advance = (budget, expected) => {
      assert.equal(dispatcher.run(budget), expected);
      for (let i = 0; i < expected; i++) slow.step();
      assert.deepEqual(state(fast), state(slow));
    };
    if (cold) {
      advance(6, prefixSteps);
      advance(1, 1);
      advance(2, 2);
      fast.cpu.esi = slow.cpu.esi = 0;
    }
    const nativeBefore = dispatcher.stats.instructions;
    advance(prefixSteps + 3, prefixSteps + 3);
    assert.equal(dispatcher.stats.instructions - nativeBefore, prefixSteps + 3);
    assert.equal(fast.cpu.eax, 1);
    assert.equal(fast.cpu.eip, CODE);
  });
}

test('two loads following different MOV addresses share one guarded block', async () => {
  const fast = fixture(), slow = fixture();
  for (const machine of [fast, slow]) {
    const put = (address, bytes) =>
      bytes.forEach((byte, i) => machine._write386(address + i, byte));
    put(PHYSICAL, [
      0xbe, 0x00, 0x10, 0x12, 0x80, 0x8b, 0x06, // MOV ESI,data1; MOV EAX,[ESI].
      0xbe, 0x00, 0x20, 0x12, 0x80, 0x8b, 0x1e, // MOV ESI,data2; MOV EBX,[ESI].
      0x83, 0xf8, 2, 0x75, 0xed, // CMP EAX,2; JNZ back.
    ]);
    put(0x4484, [7, 0x10, 0x12, 0]);
    put(0x4488, [7, 0x20, 0x12, 0]);
    put(PHYSICAL + 0x1000, [1]);
    put(PHYSICAL + 0x2000, [3]);
    for (const address of [CODE, CODE + 0x1000, CODE + 0x2000])
      machine.cpu._translate(address);
    machine.cpu.esi = CODE + 0x2000;
  }
  const dispatcher = await createI80386NativeDispatcher(fast);
  assert.equal(dispatcher.run(12), 12);
  for (let i = 0; i < 12; i++) slow.step();
  assert.equal(dispatcher.stats.blockCalls, 1);
  assert.equal(fast.cpu.eax, 1);
  assert.equal(fast.cpu.ebx, 3);
  assert.deepEqual(state(fast), state(slow));
});

test('LEA and a shift following a memory load leave the loaded address unknown at decode', () => {
  const machine = fixture();
  const code = [
    0x8b, 0x35, 0x00, 0x10, 0x12, 0x80, // MOV ESI,[data].
    0x8d, 0x76, 4, // LEA ESI,[ESI+4].
    0xc1, 0xe6, 2, // SHL ESI,2.
    0x8b, 0x06, // MOV EAX,[ESI].
  ];
  code.forEach((byte, i) => machine._write386(PHYSICAL + i, byte));
  [7, 0x10, 0x12, 0].forEach((byte, i) => machine._write386(0x4484 + i, byte));
  machine.cpu._translate(CODE);
  machine.cpu._translate(CODE + 0x1000);
  machine.cpu.esi = CODE + 0x2000;
  machine.cpu.read = () => { throw new Error('address projection must not read guest memory'); };
  const miss = {};
  const block = decodeI80386NativeByteBlock(machine, 8, miss);
  assert.equal(block.instructions.length, 3);
  assert.equal(block.readWindows.length, 1);
  assert.equal(miss.retryRead, undefined);
});

test('a deferred native operand leaves an absent data page to the interpreter', async () => {
  const fast = fixture(), slow = fixture();
  for (const machine of [fast, slow]) {
    machine._write386(PHYSICAL, 0x8b);
    machine._write386(PHYSICAL + 1, 0x06); // MOV EAX,[ESI].
    machine.cpu.esi = CODE + 0x1000;
    machine.cpu.deliverFaults = false;
  }
  const dispatcher = await createI80386NativeDispatcher(fast);
  const missingPage = {vector: 14, errorCode: 0};
  assert.throws(() => dispatcher.run(6), missingPage);
  assert.throws(() => slow.step(), missingPage);
  assert.equal(dispatcher.stats.instructions, 0);
  assert.equal(fast.cpu.cr2, CODE + 0x1000);
  assert.equal(fast.cpu.eip, CODE);
  assert.deepEqual(state(fast), state(slow));
});

test('cold-negative retry rechecks execute-only CS admission and pending NMI', async () => {
  for (const pendingNmi of [false, true]) {
    const fast = fixture(), slow = fixture();
    for (const machine of [fast, slow]) machine.cpu.invalidateTranslationCache();
    const dispatcher = await createI80386NativeDispatcher(fast);
    assert.equal(dispatcher.run(63), 1); slow.step();
    const fastEvents = [], slowEvents = [];
    fast.hooks.onInterrupt = event => fastEvents.push(event);
    slow.hooks.onInterrupt = event => slowEvents.push(event);
    for (const machine of [fast, slow]) {
      machine.cpu.eip = CODE;
      if (pendingNmi) machine._nmiPending = true;
      else machine.cpu.segmentCaches[1] = {...machine.cpu.segmentCaches[1], readable: false};
    }
    assert.equal(dispatcher.run(63), 1);
    slow.step();
    assert.equal(dispatcher.stats.instructions, 0);
    assert.deepEqual(state(fast), state(slow));
    assert.deepEqual(fastEvents, slowEvents);
    if (pendingNmi) assert.deepEqual(fastEvents, [{vector: 2, source: 'nmi'}]);
  }
});

test('cold-negative retry decodes the current remapped page', async () => {
  const fast = fixture(), slow = fixture();
  for (const machine of [fast, slow]) machine.cpu.invalidateTranslationCache();
  const dispatcher = await createI80386NativeDispatcher(fast);
  assert.equal(dispatcher.run(63), 1); slow.step();
  for (const machine of [fast, slow]) {
    machine.mem.set([0xb8, 2, 0, 0, 0, 0x83, 0xf8, 3, 0x75, 0xf6], 0x130000);
    for (let i = 0; i < 4; i++) machine._write386(0x4480 + i, 0x130007 >>> (8 * i) & 255);
    machine.cpu.eip = CODE;
    machine.cpu._translate(CODE);
  }
  assert.equal(dispatcher.run(63), 63);
  for (let i = 0; i < 63; i++) slow.step();
  assert.deepEqual(state(fast), state(slow));
  assert.equal(fast.cpu.eax, 2);
});

test('a changed CS cache retries a refused code window without a TLB change', async () => {
  const fast = fixture(), slow = fixture();
  for (const machine of [fast, slow]) machine.cpu.segmentCaches[1].readable = false;
  const translation = fast.cpu._translations[(CODE >>> 12) & 511];
  const generation = fast.cpu._translationGeneration;
  const dispatcher = await createI80386NativeDispatcher(fast);
  assert.equal(dispatcher.run(63), 1); slow.step();
  for (const machine of [fast, slow]) {
    machine.cpu.eip = CODE;
    machine.cpu.segmentCaches[1] = {...machine.cpu.segmentCaches[1], readable: true};
  }
  assert.equal(fast.cpu._translations[(CODE >>> 12) & 511], translation);
  assert.equal(fast.cpu._translationGeneration, generation);
  assert.equal(dispatcher.run(63), 63);
  for (let i = 0; i < 63; i++) slow.step();
  assert.deepEqual(state(fast), state(slow));
  assert.equal(dispatcher.stats.instructions, 63);
});

test('front-cache collisions and single-entry eviction retain Map ownership', async () => {
  for (const [maxCachedBlocks, offset] of [[1, 0x100], [4, 0x100], [1, 0x101], [4, 0x101]]) {
    for (const observed of [false, true]) {
      const fast = fixture(), slow = fixture(), events = [];
      // 100h offsets collide; 101h offsets keep separate direct-cache slots.
      for (const machine of [fast, slow]) {
        machine.mem.copyWithin(PHYSICAL + offset, PHYSICAL, PHYSICAL + 10);
        machine._chipDeadline = 10000;
      }
      const dispatcher = await createI80386NativeDispatcher(fast, {
        maxCachedBlocks,
        successorObserver: observed ? {observe: record => events.push(record)} : null,
      });
      for (const eip of [CODE, CODE + offset, CODE]) {
        fast.cpu.eip = slow.cpu.eip = eip;
        assert.equal(dispatcher.run(63), 63);
        for (let i = 0; i < 63; i++) slow.step();
        assert.deepEqual(state(fast), state(slow));
      }
      assert.equal(dispatcher.stats.decoded, maxCachedBlocks === 1 ? 3 : 2);
      assert.equal(events.length, observed ? 3 : 0);
      if (observed) {
        assert.ok(events.every(record => record.retired === 63));
        assert.equal(events.at(-1).successorStatus, 'cached-valid-register-only');
      }
    }
  }
});

test('observer reentry can evict the outer block without leaving a front-cache entry', async () => {
  const fast = fixture(), slow = fixture(), events = [];
  for (const machine of [fast, slow]) {
    machine.mem.copyWithin(PHYSICAL + 0x101, PHYSICAL, PHYSICAL + 10);
    machine._chipDeadline = 10000;
  }
  let reentered = false;
  const dispatcher = await createI80386NativeDispatcher(fast, {
    maxCachedBlocks: 1,
    successorObserver: {observe: record => {
      events.push(record);
      if (reentered) return;
      reentered = true;
      // A different front slot lets the nested dispatch evict the outer
      // Map entry while its observer is still on the stack.
      fast.cpu.eip = slow.cpu.eip = CODE + 0x101;
      assert.equal(dispatcher.run(63), 63);
      for (let i = 0; i < 63; i++) slow.step();
      assert.deepEqual(state(fast), state(slow));
      fast.cpu.eip = slow.cpu.eip = CODE;
    }},
  });
  for (let i = 0; i < 63; i++) slow.step();
  assert.equal(dispatcher.run(63), 63);
  assert.equal(reentered, true);
  assert.deepEqual(state(fast), state(slow));
  assert.equal(dispatcher.stats.decoded, 2);
  assert.equal(dispatcher.run(63), 63);
  for (let i = 0; i < 63; i++) slow.step();
  assert.deepEqual(state(fast), state(slow));
  assert.equal(dispatcher.stats.decoded, 3);
  assert.equal(dispatcher.stats.instructions, 189);
  assert.deepEqual(events.map(record => record.beforeEip), [CODE, CODE + 0x101, CODE]);
});

test('front-cache hits recheck CS, CR3 and CR4 identity', async () => {
  for (const field of ['cs', 'cr3', 'cr4']) {
    const fast = fixture(), slow = fixture();
    const dispatcher = await createI80386NativeDispatcher(fast);
    assert.equal(dispatcher.run(63), 63);
    for (let i = 0; i < 63; i++) slow.step();
    for (const machine of [fast, slow]) {
      if (field === 'cr3') {
        const put32 = (at, value) => {
          for (let i = 0; i < 4; i++) machine._write386(at + i, value >>> (8 * i) & 255);
        };
        put32(0x5800, 0x6007);
        put32(0x6000 + 0x120 * 4, 0x130007);
        machine.mem.copyWithin(0x130000, PHYSICAL, PHYSICAL + 10);
        machine.mem[0x130001] = 2; // New address space executes MOV EAX,2.
        machine.mem[0x130007] = 3; // CMP EAX,3 keeps the backward branch taken.
      }
      machine.cpu[field] = {cs: 8, cr3: 0x5000, cr4: 0x10}[field];
      machine.cpu.invalidateTranslationCache();
      machine.cpu._translate(CODE);
    }
    assert.equal(dispatcher.run(63), 63);
    for (let i = 0; i < 63; i++) slow.step();
    assert.deepEqual(state(fast), state(slow));
    assert.equal(dispatcher.stats.decoded, 2);
    if (field === 'cr3') assert.equal(fast.cpu.eax, 2);
  }
});

test('fallback deletion removes a front entry before later decoding', async () => {
  const machine = fixture();
  const dispatcher = await createI80386NativeDispatcher(machine);
  assert.equal(dispatcher.run(63), 63);
  machine._write386(PHYSICAL, 0x40); // Invalidates cached native bytes.
  assert.equal(dispatcher.run(64), 1);
  machine._write386(PHYSICAL, 0xb8);
  machine.cpu.eip = CODE;
  assert.equal(dispatcher.run(63), 63);
  assert.equal(dispatcher.stats.decoded, 2, 'fallback must remove both cache entries');
});

test('advanceToMs stops at the rounded cycle target and counts guest steps', async () => {
  const fast = fixture(), slow = fixture();
  const dispatcher = await createI80386NativeDispatcher(fast);
  const targetCycles = 13 * fast.functionalInstructionCycles;
  const targetMs = targetCycles * 1000 / fast.clockHz;
  assert.equal(dispatcher.advanceToMs(targetMs), 13);
  assert.equal(slow.advanceToMs(targetMs), 13);
  assert.deepEqual(state(fast), state(slow));
  assert.equal(dispatcher.advanceToMs(targetMs), 0);
});

for (const [description, initialCycles] of [
  ['across the 32-bit cycle boundary', 2 ** 32 - 2],
  ['well past the 32-bit cycle boundary', 2 ** 48 + 11],
]) {
  test('native cycle accounting stays exact ' + description, async () => {
    const fast = fixture(), slow = fixture();
    for (const machine of [fast, slow]) {
      machine.cpu.cycles = initialCycles;
      machine.cycles = initialCycles * machine.functionalInstructionCycles;
    }
    const dispatcher = await createI80386NativeDispatcher(fast);
    const targetCycles = fast.cycles + 13 * fast.functionalInstructionCycles;
    const targetMs = targetCycles * 1000 / fast.clockHz;
    assert.equal(dispatcher.advanceToMs(targetMs), 13);
    assert.equal(slow.advanceToMs(targetMs), 13);
    assert.equal(dispatcher.stats.instructions, 13);
    assert.equal(fast.cpu.cycles, initialCycles + 13);
    assert.equal(fast.cycles, targetCycles);
    assert.deepEqual(state(fast), state(slow));

    // A code edit forces one interpreter step. It inherits the full count,
    // and the next decoded block uses the count after that fallback.
    for (const machine of [fast, slow]) {
      machine._write386(PHYSICAL, 0x40); // INC EAX.
      machine.cpu.eip = CODE;
    }
    assert.equal(dispatcher.run(1), 1);
    slow.step();
    assert.equal(dispatcher.stats.instructions, 13);
    assert.equal(fast.cpu.cycles, initialCycles + 14);
    assert.deepEqual(state(fast), state(slow));
    for (const machine of [fast, slow]) {
      machine._write386(PHYSICAL, 0xb8);
      machine.cpu.eip = CODE;
    }
    assert.equal(dispatcher.run(6), 6);
    for (let i = 0; i < 6; i++) slow.step();
    assert.equal(dispatcher.stats.instructions, 19);
    assert.equal(fast.cpu.cycles, initialCycles + 20);
    assert.deepEqual(state(fast), state(slow));
  });
}

test('native dispatch defers a batch that would exceed the exact host cycle range', async () => {
  const machine = fixture();
  machine.cpu.cycles = Number.MAX_SAFE_INTEGER - 1;
  const dispatcher = await createI80386NativeDispatcher(machine);
  assert.equal(dispatcher.run(3), 1);
  assert.equal(dispatcher.stats.instructions, 0);
  assert.equal(machine.cpu.cycles, Number.MAX_SAFE_INTEGER);
});

test('dispatcher admits a primed REP STOSB and counts retired byte stores', async () => {
  const fast = fixture(), slow = fixture();
  const dispatcher = await createI80386NativeDispatcher(fast);
  for (const machine of [fast, slow]) {
    machine.cpu.cycles = 2 ** 32 - 2;
    for (let i = 0; i < 4; i++)
      machine._write386(0x4000 + 0x130 * 4 + i, (0x130007 >>> (8 * i)) & 255);
    machine._write386(PHYSICAL, 0xf3);
    machine._write386(PHYSICAL + 1, 0xaa);
    machine.cpu.segmentCaches[0] = {base: 0, limit: 0xffffffff,
      default32: true, present: true, code: false, readable: true, writable: true};
    machine.cpu.eax = 0x123456a7;
    machine.cpu.ecx = 6;
    machine.cpu.edi = 0x80130010;
    machine.step();
  }
  assert.equal(dispatcher.run(5), 5);
  for (let i = 0; i < 5; i++) slow.step();
  assert.deepEqual(state(fast), state(slow));
  assert.equal(fast.cpu.cycles, 2 ** 32 + 4);
  assert.equal(fast.cpu.ecx, slow.cpu.ecx);
  assert.equal(fast.cpu.edi, slow.cpu.edi);
  assert.deepEqual(Array.from(fast.mem.slice(0x130010, 0x130016)),
    Array.from(slow.mem.slice(0x130010, 0x130016)));
  assert.equal(dispatcher.stats.repStosbDecoded, 1);
  assert.equal(dispatcher.stats.repStosbBlockCalls, 1);
  assert.equal(dispatcher.stats.repStosbIterations, 5);
});
