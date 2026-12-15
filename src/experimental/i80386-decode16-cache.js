const CACHE_MASK = 2047;

// A fixed-size direct-mapped cache with optional short 16-bit decode blocks.
// The board attests that the signature comes from side-effect-free RAM or ROM.
export function createI80386Decode16Cache(peek, blocks = false) {
    const entries = new Array(CACHE_MASK + 1);
    let active = null, cursor = 0;
    return address => {
        const next = active?.[cursor];
        const fromBlock = next?.address === address;
        let word;
        if (fromBlock) {
            word = peek(address);
            if (next.word === word) {
                cursor++;
                return next.instruction;
            }
        }
        active = null;
        const slot = (address ^ (address >>> 11)) & CACHE_MASK;
        const old = entries[slot];
        // An unsupported site can stay on the ordinary decoder until evicted.
        // If it is rewritten, the ordinary decoder still sees the new bytes.
        if (blocks && old?.address === address && old.instruction === null) return null;
        if (!fromBlock) word = peek(address);
        if (word === undefined) return null;
        if (old?.address === address && old.word === word) {
            if (blocks && old.block === undefined)
                old.block = buildBlock(peek, address, word, old.instruction);
            active = old.block;
            cursor = 1;
            return old.instruction;
        }
        const instruction = decode(word, blocks);
        entries[slot] = {address, word, instruction, block: undefined};
        return instruction;
    };
}

function buildBlock(peek, address, word, instruction) {
    if (!instruction || instruction.kind === 'branch') return null;
    const block = [{address, word, instruction}];
    let after = address + instruction.length;
    while (block.length < 4 && (after >>> 12) === (address >>> 12)) {
        const signature = peek(after);
        if (signature === undefined) break;
        const decoded = decode(signature, true);
        if (!decoded) break;
        block.push({address: after, word: signature, instruction: decoded});
        after += decoded.length;
        if (decoded.kind === 'branch') break;
    }
    return block.length > 1 ? block : null;
}

function decode(word, blocks) {
    const op = word & 255, imm = word >>> 8 & 0xffff;
    if (blocks) {
        if (op >= 0xa0 && op <= 0xa3)
            return {kind: 'memory', length: 3, op, offset: imm, faultable: true};
        if (isString(op))
            return {kind: 'string', length: 1, op, repeat: null, faultable: true};
        if ((op === 0xf2 || op === 0xf3) && isString(imm & 255))
            return {kind: 'string', length: 2, op: imm & 255, repeat: op, faultable: true};
    }
    if (op === 0x90) return {kind: 'nop', length: 1};
    if (op >= 0x40 && op <= 0x4f)
        return {kind: 'incdec', length: 1, reg: op & 7, subtract: !!(op & 8)};
    if (op >= 0xb0 && op <= 0xbf)
        return {kind: 'movImm', length: op < 0xb8 ? 2 : 3, reg: op & 7, imm};
    if (op === 0xeb || (op >= 0x70 && op <= 0x7f))
        return {kind: 'branch', length: 2, condition: op === 0xeb ? -1 : op & 15, offset: (imm << 24) >> 24};
    if ((op === 0xa8 || op === 0xa9) || (op === 0x3c || op === 0x3d))
        return {kind: op >= 0xa8 ? 'test' : 'cmp', length: op & 1 ? 3 : 2, imm};
    if ((imm & 0xc0) === 0xc0 && ((op >= 0x88 && op <= 0x8b) || op === 0x31 || op === 0x33)) {
        const reg = (imm >>> 3) & 7, rm = imm & 7;
        return {kind: op < 0x88 ? 'xor' : 'movReg', length: 2, byte: !(op & 1),
            src: op & 2 ? rm : reg, dst: op & 2 ? reg : rm};
    }
    return null;
}

function isString(op) {
    return op >= 0xa4 && op <= 0xaf && op !== 0xa8 && op !== 0xa9;
}
