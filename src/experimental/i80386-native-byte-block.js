// Opt-in first integration of real 386 bytes with the bounded WASM spike.
// Deliberately narrow: cached flat 32-bit RAM code and prevalidated RAM
// windows, with no instruction that can alter interrupt/debug/segment/paging state.
import {createI80386BlockSpike} from './i80386-block-spike.js';
import {prevalidateI80386ReadWindow, isI80386ReadWindowValid} from
  './i80386-read-window.js';
import {prevalidateI80386WriteWindow, isI80386WriteWindowValid} from
  './i80386-write-window.js';

const REG = ['eax','ecx','edx','ebx','esp','ebp','esi','edi'];
const REGISTER_PRESERVING_OPS = new Set([0, 2, 3, 10, 18, 22]); // NOP, CMP and TEST.
// MOV, LEA, register ALU and shifts write only their explicit destination.
const REGISTER_DESTINATION_OPS = new Set([1, 8, 9, 11, 12, 13, 14, 15, 16, 19]);

function registerAtEntry(instructions, register) {
  if (register === 8) return {register, constant: 0};
  for (let at = instructions.length - 1; at >= 0; at--) {
    const {op, dst, src, width} = instructions[at];
    if (REGISTER_PRESERVING_OPS.has(op)) continue;
    if (!REGISTER_DESTINATION_OPS.has(op)) return null;
    if (dst !== register) continue;
    if (width !== 32) return null;
    if (op === 11) return {register: 8, constant: src}; // MOV reg,imm32.
    if (op !== 1) return null;
    register = src; // MOV reg,reg. Follow the source before the copy.
  }
  return {register, constant: 0};
}

function operandAtEntry(instructions, ea) {
  if (!instructions.length || (ea.base === 8 && ea.index === 8)) return ea;
  const base = registerAtEntry(instructions, ea.base);
  const index = registerAtEntry(instructions, ea.index);
  if (!base || !index) return null;
  return {base: base.register, index: index.register, scale: ea.scale,
    disp: (ea.disp + base.constant + (index.constant << ea.scale)) >>> 0};
}

function operandOffset(cpu, {base, index, scale, disp}) {
  return ((base < 8 ? cpu[REG[base]] : 0) +
    (index < 8 ? (cpu[REG[index]] << scale) : 0) + disp) >>> 0;
}

function offsetFromRegisters(registers, {base, index, scale, disp}) {
  const baseValue = registers[base];
  const indexValue = registers[index];
  if (baseValue === undefined || indexValue === undefined) return undefined;
  return (baseValue + (indexValue << scale) + disp) >>> 0;
}

function immediateResult(op, value, immediate) {
  if (value === undefined) return undefined;
  switch (op) {
    case 12: return (value + immediate) >>> 0; // ADD.
    case 13: return (value | immediate) >>> 0; // OR.
    case 14: return (value & immediate) >>> 0; // AND.
    case 15: return (value << immediate) >>> 0; // SHL. JS and x86 both mask to five bits.
    case 16: return value >>> immediate; // SHR.
    default: return undefined;
  }
}

function offsetAfterPrefix(cpu, instructions, ea) {
  // Project register values only. A load or an unmodelled write leaves its
  // destination unknown, and no guest memory or flags are touched here.
  const registers = REG.map(name => cpu[name]);
  registers.push(0); // Address operand 8 means no register.
  for (const instruction of instructions) {
    const {op, src, dst, width} = instruction;
    if (REGISTER_PRESERVING_OPS.has(op)) continue;
    if (!REGISTER_DESTINATION_OPS.has(op)) return undefined;
    if (width !== 32) registers[dst] = undefined;
    else if (op === 1) registers[dst] = registers[src]; // MOV reg,reg.
    else if (op === 11) registers[dst] = src; // MOV reg,imm32.
    else if (op === 9) registers[dst] = offsetFromRegisters(registers, instruction); // LEA.
    else registers[dst] = immediateResult(op, registers[dst], src);
  }
  return offsetFromRegisters(registers, ea);
}

function watchReadAdmission(machine, cpu, readOffset, segment, offset) {
  let page = offset >>> 12;
  let translation = cpu._translations?.[page & 511];
  let cache = cpu.segmentCaches[segment];
  return () => {
    const currentOffset = readOffset(cpu);
    if (currentOffset === undefined) return false;
    const currentPage = currentOffset >>> 12;
    const currentTranslation = cpu._translations?.[currentPage & 511];
    const currentCache = cpu.segmentCaches[segment];
    if (currentPage === page && currentTranslation === translation && currentCache === cache)
      return false;
    page = currentPage;
    translation = currentTranslation;
    cache = currentCache;
    return prevalidateI80386ReadWindow(machine, currentOffset, segment) !== null;
  };
}

export function decodeI80386NativeByteBlock(machine, maxInstructions = 8, miss) {
  const cpu = machine?.cpu;
  if (machine?.variant !== '80386' || !cpu ||
      !Number.isInteger(maxInstructions) || maxInstructions < 1 || maxInstructions > 64 ||
      !cpu.segmentCaches[1]?.default32) return null;
  const startEip = cpu.eip >>> 0;
  const codeWindow = prevalidateI80386ReadWindow(machine, startEip, 1);
  if (!codeWindow) return null;
  const pageEnd = codeWindow.linearPage + 4096;
  const startPhysical = codeWindow.physicalPage + (startEip - codeWindow.linearPage);
  const mem = machine.mem;
  const instructions = [], readWindows = [], writeWindows = [];
  const starts = new Map();
  let eip = startEip, requiredCodeLimit = startEip;
  for (let n = 0; n < maxInstructions && eip < pageEnd; n++) {
    const at = codeWindow.physicalPage + (eip - codeWindow.linearPage);
    let p = at;
    const take = () => {
      if (p >= codeWindow.physicalPage + 4096) throw new RangeError('code page end');
      return mem[p++];
    };
    let ir;
    try {
      const op = take();
      if (op === 0xf3) {
        const stringOp=take();
        if (n !== 0 || (stringOp !== 0xaa && stringOp !== 0xab && stringOp !== 0xa5) || !cpu.protectedMode ||
            cpu.virtual8086 || cpu._repeatContext?.cs !== cpu.cs ||
            cpu._repeatContext?.eip !== startEip || !cpu.ecx) break;
        const destination=prevalidateI80386WriteWindow(machine,cpu.edi >>> 0);
        if (!destination) break;
        writeWindows.push(destination);
        if (stringOp === 0xaa || stringOp === 0xab) {
          ir={op:stringOp === 0xaa ? 21 : 17,
            width:stringOp === 0xaa ? 8 : 32,base:destination.linearPage,
            disp:destination.delta,lo:destination.lo,hi:destination.hi};
        } else {
          const source=prevalidateI80386ReadWindow(machine,cpu.esi >>> 0,3);
          if (!source) break;
          readWindows.push(source);
          // REP MOVSD reuses the IR's register/EA slots for its second window.
          ir={op:20,width:32,base:destination.linearPage,
            disp:destination.delta,lo:destination.lo,hi:destination.hi,
            dst:source.linearPage,src:source.delta,
            index:source.lo,scale:source.hi};
        }
      } else if (op === 0x90) ir = {op:0,width:32};
      else if (op === 0xa8) ir = {op:18,dst:0,src:take(),width:8};
      else if (op >= 0xb8 && op <= 0xbf) {
        let immediate=0;
        for(let i=0;i<4;i++) immediate=(immediate | (take() << (8*i)))>>>0;
        ir={op:11,dst:op-0xb8,src:immediate,width:32};
      } else if (op === 0x81 || op === 0x83) {
        const modrm=take();
        const extension=(modrm >>> 3) & 7;
        if ((modrm >>> 6) !== 3 || ![0,1,4,7].includes(extension)) break;
        let immediate=0;
        if (op === 0x83) immediate=(take()<<24)>>24;
        else for(let i=0;i<4;i++) immediate=(immediate | (take() << (8*i)))>>>0;
        ir={op:({0:12,1:13,4:14,7:10})[extension],
          dst:modrm & 7,src:immediate>>>0,width:32};
      } else if (op === 0x25) {
        let immediate=0;
        for(let i=0;i<4;i++) immediate=(immediate | (take() << (8*i)))>>>0;
        ir={op:14,dst:0,src:immediate,width:32};
      } else if (op === 0xc1) {
        const modrm=take(), extension=(modrm >>> 3) & 7;
        if ((modrm >>> 6) !== 3 || (extension !== 4 && extension !== 5)) break;
        ir={op:extension === 4 ? 15 : 16,
          dst:modrm & 7,src:take(),width:32};
      } else if (op === 0x74 || op === 0x75 || op === 0x0f) {
        const near = op === 0x0f;
        const condition = near ? take() : op;
        if (near && condition !== 0x84 && condition !== 0x85) break;
        let displacement = 0;
        if (near) {
          for (let i = 0; i < 4; i++) displacement |= take() << (8 * i);
        } else displacement = (take() << 24) >> 24;
        const target = (eip + (near ? 6 : 2) + displacement) >>> 0;
        // The interpreter checks CS bounds before committing a taken branch.
        // Refuse conservatively even if its current condition is not taken.
        if (target > codeWindow.cache.limit) break;
        requiredCodeLimit = Math.max(requiredCodeLimit, target);
        const targetIndex = starts.get(target);
        // An unlinked target exits this block after the branch. The next
        // dispatch validates and decodes its own code window at the target.
        ir = {op:condition === 0x74 || condition === 0x84 ? 4 : 5,
          dst:targetIndex ?? instructions.length + 1,src:target,width:32};
      } else if ([0x89,0x39,0x85,0x8b,0x8d,0x0b,0xf6].includes(op)) {
        const modrm = take(), mod = modrm >>> 6,
          reg = (modrm >>> 3) & 7, rm = modrm & 7;
        if (op === 0xf6 && (reg !== 0 || mod === 3)) break;
        if (mod === 3) {
          if (op === 0x8d || op === 0x0b) break;
          ir = op === 0x8b ? {op:1,dst:reg,src:rm,width:32} :
            {op:op === 0x89 ? 1 : op === 0x39 ? 2 : 3,
              dst:rm,src:reg,width:32};
        } else {
          if (op !== 0x8b && op !== 0x8d && op !== 0x0b && op !== 0xf6) break;
          let base=rm,index=8,scale=0,disp=0,segment=3;
          if (rm === 4) {
            const sib=take();scale=sib>>>6;index=(sib>>>3)&7;base=sib&7;
            if (index === 4) index=8;
          }
          const noBase=mod === 0 && base === 5;
          if (noBase) base=8;
          else if (base === 4 || base === 5) segment=2;
          if (noBase || mod === 2) {
            for(let i=0;i<4;i++) disp=(disp | (take() << (8*i)))>>>0;
          } else if (mod === 1) disp=(take()<<24)>>24;
          const ea={base,index,scale,disp:disp>>>0};
          if (op === 0x8d) ir={op:9,dst:reg,width:32,...ea};
          else {
            const immediate = op === 0xf6 ? take() : 0;
            // Select a RAM window using values known at block entry. The
            // packed instruction retains the original address and checks it
            // against that window after the preceding instructions execute.
            const admission = operandAtEntry(instructions, ea);
            const projected = admission ? operandOffset(cpu, admission) :
              offsetAfterPrefix(cpu, instructions, ea);
            const offset = projected ?? operandOffset(cpu, ea);
            // An admitted window covers the entire linear page for its
            // segment. Keep a single validation guard for those reads.
            const linearPage = (offset & ~0xfff) >>> 0;
            const cachedWindow = readWindows.find(guard =>
              guard.segment === segment && guard.linearPage === linearPage);
            const window = cachedWindow ?? prevalidateI80386ReadWindow(machine, offset, segment);
            if (!window) {
              if (miss && projected !== undefined) {
                const readOffset = admission ? current => operandOffset(current, admission) :
                  current => offsetAfterPrefix(current, instructions, ea);
                miss.retryRead = watchReadAdmission(machine, cpu, readOffset, segment, offset);
              }
              break;
            }
            if (!cachedWindow) readWindows.push(window);
            ir={op:op === 0xf6 ? 22 : op === 0x0b ? 19 : 8,
              dst:reg,src:immediate,width:op === 0xf6 ? 8 : 32,...ea,
              disp:(disp+window.delta)>>>0,lo:window.lo,hi:window.hi};
          }
        }
      } else break;
    } catch (error) {
      if (error instanceof RangeError) break;
      throw error;
    }
    const length=p-at;
    if (length < 1 || length > 15 || eip + length > pageEnd) break;
    ir.length=length;
    starts.set(eip,instructions.length);
    instructions.push(ir);
    eip += length;
    if (ir.op >= 4 && ir.op <= 6 || ir.op === 17 || ir.op === 20 || ir.op === 21) break;
  }
  if (!instructions.length) return null;
  const bytes=mem.slice(startPhysical,startPhysical+(eip-startEip));
  return {machine,cpu,startEip,codeWindow,readWindows,writeWindows,instructions,
    physicalStart:startPhysical,bytes,requiredCodeLimit};
}

export function isI80386NativeByteBlockValid(block) {
  if (!block || block.machine?.cpu !== block.cpu ||
      block.cpu.eip !== block.startEip ||
      !isI80386ReadWindowValid(block.codeWindow) ||
      !(block.codeWindow.cache.limit >= block.requiredCodeLimit) ||
      !block.readWindows.every(isI80386ReadWindowValid) ||
      !block.writeWindows.every(isI80386WriteWindowValid)) return false;
  const mem=block.machine.mem;
  for(let i=0;i<block.bytes.length;i++)
    if (mem[block.physicalStart+i] !== block.bytes[i]) return false;
  return true;
}

export async function createI80386NativeByteRunner(machine, ramBridge) {
  if (machine?.mem?.buffer !== ramBridge?.memory?.buffer)
    throw new TypeError('native byte runner needs the AT board attached to shared RAM');
  const native=await createI80386BlockSpike({ramBridge});
  return {
    decode(maxInstructions=8, miss) {
      const block=decodeI80386NativeByteBlock(machine,maxInstructions,miss);
      if (block) block.preparedProgram=native.prepareProgram(block.instructions);
      return block;
    },
    run(block, maxInstructions=8) {
      const cpu=machine.cpu;
      if (!Number.isInteger(maxInstructions) || maxInstructions < 1 || maxInstructions > 64)
        throw new RangeError('native byte block budget must be 1 through 64');
      const repeatString=block?.instructions?.[0]?.op === 17 ||
        block?.instructions?.[0]?.op === 20 ||
        block?.instructions?.[0]?.op === 21;
      if (block?.machine !== machine || !isI80386NativeByteBlockValid(block) || cpu.halted || cpu.shutdown ||
          machine._cycleEst !== null ||
          cpu.eflags & (0x100 | 0x10000) || cpu._interruptShadow || cpu._nmiShadow ||
          cpu._debugShadow || (repeatString
            ? (!cpu.protectedMode || cpu.virtual8086 ||
              cpu._repeatContext?.cs !== cpu.cs ||
              cpu._repeatContext?.eip !== block.startEip || !cpu.ecx)
            : cpu._repeatContext) || cpu.busTrace ||
          machine._cpuResetPending || cpu.cycles > Number.MAX_SAFE_INTEGER - maxInstructions)
        return {instructions:0,cycles:0,reason:'fallback'};
      if (machine._chipDebt >= machine._chipDeadline)
        return {instructions:0,cycles:0,reason:'chip-event'};
      const apicMode=machine._xv6Mp && machine._mpReady && (cpu.cr0 & 1);
      let apicIrqReady=false;
      if (machine._xv6Mp && machine._apicIrqMask && (cpu.eflags & 0x200)) {
        for(let irq=0;irq<machine._apicIrq.length;irq++) {
          if (!(machine._apicIrqMask & (1 << irq))) continue;
          const low=machine._ioapic[0x10 + irq * 2] ?? 0;
          if (!(low & 0x10000)) {apicIrqReady=true;break;}
        }
      }
      if (machine._nmiPending ||
          (machine._xv6Mp && machine._lapicTimerPending && (cpu.eflags & 0x200)) ||
          apicIrqReady ||
          (!apicMode && (cpu.eflags & 0x200) && machine._pic?.intActive) ||
          (machine._lapicTimerInterval && machine.cycles >= machine._lapicTimerNext))
        return {instructions:0,cycles:0,reason:'fallback'};
      const charge=machine.functionalInstructionCycles;
      const budget=Math.min(maxInstructions,
        Math.ceil((machine._chipDeadline-machine._chipDebt)/charge),
        machine._lapicTimerInterval
          ? Math.ceil((machine._lapicTimerNext-machine.cycles)/charge) : 64);
      if (budget < 1) return {instructions:0,cycles:0,reason:'chip-event'};
      // Each completed instruction or REP iteration counts once. Keep the
      // cumulative counter in JS so the ABI's uint32 word can wrap freely.
      native.setCpuState(cpu, false);
      native.loadPreparedProgram(block.preparedProgram ??=
        native.prepareProgram(block.instructions));
      const result=native.run(0,block.instructions.length,budget);
      native.copyStateToCpu(cpu, false);
      cpu.cycles += result.completed;
      if (repeatString && result.completed && !cpu.ecx) cpu._repeatContext=null;
      if (result.completed && block.writeWindows.length && machine._nativeRamWriteObservers) {
        for (const window of block.writeWindows)
          for (const observe of machine._nativeRamWriteObservers) observe(window.physicalPage >>> 12);
      }
      const cycles=result.completed*charge;
      machine.cycles+=cycles;machine._chipDebt+=cycles;
      return {instructions:result.completed,cycles,reason:result.reason};
    },
  };
}
