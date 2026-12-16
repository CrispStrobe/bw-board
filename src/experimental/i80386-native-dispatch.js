// Opt-in dispatcher for the bounded native byte runner. The machine remains
// responsible for chip events, interrupts, faults, and unsupported opcodes.
import {createI80386RamBridge} from './i80386-ram-bridge.js';
import {createI80386NativeByteRunner, isI80386NativeByteBlockValid} from
  './i80386-native-byte-block.js';
import {prevalidateI80386ReadWindow} from './i80386-read-window.js';

const REP_STOSD = 17;
const REP_MOVSD = 20;
const REP_STOSB = 21;
const isRepeatBlock = block =>
  block?.instructions?.[0]?.op === REP_STOSD ||
  block?.instructions?.[0]?.op === REP_MOVSD ||
  block?.instructions?.[0]?.op === REP_STOSB;

const ramBridgeInitializations = new WeakMap();

function sharedRamBridge(machine) {
  if (machine._experimentalRamBridge) return machine._experimentalRamBridge;
  let pending = ramBridgeInitializations.get(machine);
  if (!pending) {
    // All dispatchers for the board must use the same mounted WASM RAM.
    pending = createI80386RamBridge().then(bridge => {
      bridge.attach(machine);
      machine._experimentalRamBridge = bridge;
      return bridge;
    }).finally(() => ramBridgeInitializations.delete(machine));
    ramBridgeInitializations.set(machine, pending);
  }
  return pending;
}

export async function createI80386NativeDispatcher(machine, {
  memoryBytes = machine?.memoryBytes,
  maxCachedBlocks = 4096,
  decodeInstructions = 8,
  // Amortize code/window validation and JS/WASM state transfers across the
  // existing 64-instruction ceiling. The runner still caps every batch at
  // the caller's budget and the next chip or LAPIC event.
  blockInstructions = 64,
  successorObserver = null,
} = {}) {
  if (machine?.variant !== '80386' || !machine.cpu ||
      !Number.isInteger(memoryBytes) || memoryBytes !== machine.memoryBytes)
    throw new TypeError('native dispatcher needs a 386 machine and its memory size');
  if (!Number.isInteger(maxCachedBlocks) || maxCachedBlocks < 1 ||
      !Number.isInteger(decodeInstructions) || decodeInstructions < 1 ||
      decodeInstructions > 64 || !Number.isInteger(blockInstructions) ||
      blockInstructions < 1 || blockInstructions > 64)
    throw new RangeError('invalid native dispatcher cache or block budget');
  if (successorObserver !== null &&
      typeof successorObserver?.observe !== 'function')
    throw new TypeError('native successor observer needs observe(record)');

  const ramBridge = await sharedRamBridge(machine);
  const runner = await createI80386NativeByteRunner(machine, ramBridge);
  const blocks = new Map();
  // A small direct-mapped front cache avoids hot Map lookups. Entries remain
  // owned by blocks: replacement, eviction and fallback keep both coherent.
  const front = new Array(256).fill(null);
  const frontIndex = key => (key ^ (key >>> 12)) & 255;
  const missesByPage = new Map();
  function evictMisses(page, misses) {
    for (const entry of misses) {
      blocks.delete(entry.key);
      const slot = frontIndex(entry.key);
      if (front[slot] === entry) front[slot] = undefined;
    }
    missesByPage.delete(page);
  }

  // Writes can replace code while leaving its translation intact. Evict
  // misses on the changed page; positive blocks already validate their bytes.
  (machine._nativeRamWriteObservers ??= new Set()).add(page => {
    const misses = missesByPage.get(page);
    if (misses) evictMisses(page, misses);
  });
  // An old physical page no longer identifies the guest code after a TLB
  // invalidation. Cold misses already follow a translation's first fill.
  (machine.cpu._nativeTranslationObservers ??= new Set()).add(() => {
    for (const [page, misses] of missesByPage) evictMisses(page, misses);
  });

  function untrackMiss(entry) {
    const misses = missesByPage.get(entry?.missPage);
    if (!misses) return;
    misses.delete(entry);
    if (!misses.size) missesByPage.delete(entry.missPage);
  }
  const stats = {attempts: 0, decoded: 0, blockCalls: 0, instructions: 0,
    ineligibleModeSteps: 0, repStosDecoded: 0, repStosBlockCalls: 0,
    repStosIterations: 0, repMovDecoded: 0, repMovBlockCalls: 0,
    repMovIterations: 0, repStosbDecoded: 0, repStosbBlockCalls: 0,
    repStosbIterations: 0};
  const registerOnly = block => !!block && !block.readWindows.length &&
    !block.writeWindows.length && block.instructions.every(ins =>
      ins.op <= 6 || ins.op === 9 || ins.op >= 10 && ins.op <= 16 ||
      ins.op === 18);

  function observeCompletedCall(block, before, result, limits) {
    const cpu = machine.cpu;
    const nextEip = cpu.eip >>> 0;
    const successor = blocks.get(nextEip);
    let successorStatus;
    if (!successor) successorStatus = 'cold';
    else if (successor.cs !== cpu.cs || successor.cr3 !== cpu.cr3 ||
        successor.cr4 !== cpu.cr4) successorStatus = 'cached-identity-stale';
    else if (!successor.block) successorStatus = 'cached-negative';
    else if (!isI80386NativeByteBlockValid(successor.block))
      successorStatus = 'cached-code-or-window-unsafe';
    else successorStatus = registerOnly(successor.block)
      ? 'cached-valid-register-only' : 'cached-valid-memory-or-repeat';
    const linkedEdgePresent = block.instructions.some((ins, index) =>
      ins.op >= 4 && ins.op <= 6 && ins.dst < index);
    const repeat = isRepeatBlock(block);
    successorObserver.observe({
      beforeCs: before.cs, beforeEip: before.eip,
      afterCs: cpu.cs, afterEip: nextEip,
      resultReason: result.reason, retired: result.instructions,
      sourceInstructions: block.instructions.length,
      sourceRegisterOnly: registerOnly(block),
      linkedInside: !linkedEdgePresent ? 'none' :
        !repeat && result.instructions > block.instructions.length
          ? 'taken-proven' : 'present-taken-unknown',
      successorStatus,
      postChipDue:machine._chipDebt >= machine._chipDeadline,
      postLapicDue:!!machine._lapicTimerInterval &&
        machine.cycles >= machine._lapicTimerNext,
      limits,
    });
  }

  function decodeEntry(cpu, key, slot, entry) {
    const miss = {};
    let block = runner.decode(decodeInstructions, miss);
    const codeWindow = block?.codeWindow ?? prevalidateI80386ReadWindow(machine, key, 1);
    if (block && (block.instructions.length >= 2 || isRepeatBlock(block))) {
      stats.decoded++;
      if (block.instructions[0]?.op === REP_STOSD) stats.repStosDecoded++;
      if (block.instructions[0]?.op === REP_MOVSD) stats.repMovDecoded++;
      if (block.instructions[0]?.op === REP_STOSB) stats.repStosbDecoded++;
    } else block = null;
    untrackMiss(entry);
    if (blocks.size >= maxCachedBlocks && !blocks.has(key)) {
      const oldest = blocks.keys().next().value;
      untrackMiss(blocks.get(oldest));
      const oldestSlot = frontIndex(oldest);
      if (front[oldestSlot]?.key === oldest) front[oldestSlot] = undefined;
      blocks.delete(oldest);
    }
    const retryAdmission = cpu._translationCacheEnabled && (!codeWindow || Boolean(miss.retryRead));
    const missPage = !block && codeWindow ? codeWindow.physicalPage >>> 12 : undefined;
    const next = {key, cs: cpu.cs, cr3: cpu.cr3, cr4: cpu.cr4, block, missPage,
      retryRead: miss.retryRead, retryAdmission,
      codeTranslation: retryAdmission ? cpu._translations[(key >>> 12) & 511] : null,
      translationGeneration: cpu._translationGeneration,
      codeSegment: cpu.segmentCaches[1]};
    blocks.set(key, next);
    front[slot] = next;
    if (missPage !== undefined) {
      let misses = missesByPage.get(missPage);
      if (!misses) missesByPage.set(missPage, misses = new Set());
      misses.add(next);
    }
    return next;
  }

  function run(maxInstructions = 64) {
    if (!Number.isInteger(maxInstructions) || maxInstructions < 1 || maxInstructions > 64)
      throw new RangeError('native dispatcher budget must be 1 through 64 instructions');
    // The decoder refuses 16-bit code outright. Most DOS/Windows boot steps
    // use it, so do not pay a cache lookup or window admission per instruction.
    if (!machine.cpu.segmentCaches[1]?.default32) {
      stats.ineligibleModeSteps++;
      machine.step();
      return 1;
    }
    stats.attempts++;
    const cpu = machine.cpu;
    const key = cpu.eip >>> 0;
    const slot = frontIndex(key);
    let entry = front[slot];
    if (!entry || entry.key !== key) {
      entry = blocks.get(key);
      if (entry) front[slot] = entry;
    }
    if (!entry || entry.cs !== cpu.cs || entry.cr3 !== cpu.cr3 ||
        entry.cr4 !== cpu.cr4 || (entry.retryAdmission &&
          (!cpu._translationCacheEnabled ||
           entry.codeTranslation !== cpu._translations?.[(key >>> 12) & 511] ||
           entry.translationGeneration !== cpu._translationGeneration ||
           entry.codeSegment !== cpu.segmentCaches[1] ||
           entry.retryRead?.())) || (!entry.block &&
          cpu._repeatContext?.cs === cpu.cs && cpu._repeatContext?.eip === key)) {
      entry = decodeEntry(cpu, key, slot, entry);
    }
    if (entry.block) {
      const before = successorObserver ? {cs:cpu.cs,eip:cpu.eip>>>0} : null;
      const limits = successorObserver ? {
        caller:Math.min(blockInstructions,maxInstructions),
        chip:Math.ceil((machine._chipDeadline-machine._chipDebt)/
          machine.functionalInstructionCycles),
        lapic:machine._lapicTimerInterval
          ? Math.ceil((machine._lapicTimerNext-machine.cycles)/
            machine.functionalInstructionCycles) : Infinity,
      } : null;
      const result = runner.run(entry.block,
        Math.min(blockInstructions, maxInstructions));
      if (result.instructions > 0) {
        stats.blockCalls++;
        stats.instructions += result.instructions;
        if (entry.block.instructions[0]?.op === REP_STOSD) {
          stats.repStosBlockCalls++;
          stats.repStosIterations += result.instructions;
        }
        if (entry.block.instructions[0]?.op === REP_MOVSD) {
          stats.repMovBlockCalls++;
          stats.repMovIterations += result.instructions;
        }
        if (entry.block.instructions[0]?.op === REP_STOSB) {
          stats.repStosbBlockCalls++;
          stats.repStosbIterations += result.instructions;
        }
        if (successorObserver)
          observeCompletedCall(entry.block, before, result, limits);
        return result.instructions;
      }
      if (result.reason === 'fallback' || result.reason === 'fault-boundary') {
        blocks.delete(key);
        if (front[slot]?.key === key) front[slot] = undefined;
      }
    }
    machine.step();
    return 1;
  }

  function advanceToMs(targetMs) {
    const target = Math.round(targetMs * machine.clockHz / 1000);
    let steps = 0;
    while (machine.cycles < target) {
      // One interpreted instruction may cross the target by its cycle charge;
      // ceil gives the same bound to a native batch.
      const remaining = Math.ceil((target - machine.cycles) /
        machine.functionalInstructionCycles);
      steps += run(Math.min(64, remaining));
    }
    return steps;
  }

  // Every block and device fallback completes on the caller's stack. No
  // execution can keep mutating devices after the debugger pauses.
  return {synchronous: true, run, advanceToMs, stats, ramBridge};
}
