const CACHE_MASK = 2047;

// A fixed-size direct-mapped cache for prefix-free, register-only 16-bit code.
// The board attests that the signature comes from side-effect-free RAM or ROM.
export function createI80386Decode16Cache(peek) {
    const entries = new Array(CACHE_MASK + 1);
    return address => {
        const word = peek(address);
        if (word === undefined) return null;
        const slot = (address ^ (address >>> 11)) & CACHE_MASK;
        const old = entries[slot];
        if (old?.address === address && old.word === word) return old.instruction;
        const instruction = decode(word);
        entries[slot] = {address, word, instruction};
        return instruction;
    };
}

function decode(word) {
    const op = word & 255, imm = word >>> 8 & 0xffff;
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
