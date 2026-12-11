// SPDX-License-Identifier: MIT
/**
 * Offline two-pass Z80 assembly. The instruction codec itself accepts opaque
 * expressions for use in a language frontend with its own evaluation rules.
 */
import {AsmZ80Error, parseZ80Instruction, encodeZ80, isZ80Reserved} from './z80-asm.js';

function literal(text, loc) {
    const value = /^[$&]/.test(text) ? parseInt(text.slice(1), 16) :
        text.startsWith('%') ? parseInt(text.slice(1), 2) : Number(text);
    if (!Number.isSafeInteger(value)) throw new AsmZ80Error('ASM_RANGE', 'integer outside exact numeric range', loc);
    return value;
}

function evaluate(expression, symbols, loc) {
    const match = /^([+-]?)\s*([a-z_]\w*|[$&][\da-f]+|%[01]+|\d+)(?:\s*([+-])\s*([$&][\da-f]+|%[01]+|\d+))?$/i.exec(expression);
    if (!match) throw new AsmZ80Error('ASM_OPERAND', `invalid expression "${expression}"`, loc);
    const [, sign, token, op, amount] = match;
    const symbolic = /^[a-z_]/i.test(token);
    if (symbolic && !symbols.has(token)) throw new AsmZ80Error('ASM_UNDEFINED', 'undefined label ' + token, loc);
    const base = symbolic ? symbols.get(token) : literal(token, loc);
    const offset = op ? (op === '-' ? -1 : 1) * literal(amount, loc) : 0;
    return (sign === '-' ? -base : base) + offset;
}

/**
 * Labels are case sensitive. Mnemonics, register names and conditions are
 * case insensitive. No image or label may cross the end of the address space.
 * @returns {{entry:number, bytes:Uint8Array, symbols:Map<string,number>,
 *            listing:Array<{line:number,column:number,address:number,bytes:Uint8Array,mode:string}>}}
 */
export function assembleZ80(source, {origin = 0x2000} = {}) {
    if (!Number.isInteger(origin) || origin < 0 || origin > 65535) {
        throw new AsmZ80Error('ASM_PC', 'origin outside 64 KiB address space');
    }
    let pc = origin;
    const symbols = new Map();
    const plan = [];
    for (const [i, line] of source.split(/\r\n?|\n/).entries()) {
        const text = line.split(';', 1)[0].trimEnd();
        let statement = text.trimStart();
        const label = /^(?:([a-z_]\w*)\s*:|\.([a-z_]\w*)(?=\s|$))/i.exec(statement);
        if (label) {
            const loc = {line: i + 1, column: text.length - statement.length + 1};
            const name = label[1] ?? label[2];
            if (isZ80Reserved(name)) throw new AsmZ80Error('ASM_OPERAND', 'reserved label ' + name, loc);
            if (symbols.has(name)) throw new AsmZ80Error('ASM_DUPLICATE', 'duplicate label ' + name, loc);
            if (pc > 65535) throw new AsmZ80Error('ASM_PC', 'label outside 64 KiB address space', loc);
            symbols.set(name, pc);
            statement = statement.slice(label[0].length).trimStart();
        }
        if (!statement) continue;
        const instruction = parseZ80Instruction(statement, {line: i + 1, column: text.length - statement.length + 1});
        if (pc + instruction.size > 0x10000) {
            throw new AsmZ80Error('ASM_PC', 'instruction outside 64 KiB address space', instruction);
        }
        plan.push({...instruction, pc});
        pc += instruction.size;
    }
    const bytes = new Uint8Array(pc - origin);
    const listing = plan.map(instruction => {
        const {pc: address, mode, line, column, expressions} = instruction;
        const values = expressions.map(expr => evaluate(expr, symbols, instruction));
        const encoded = encodeZ80({...instruction, values});
        bytes.set(encoded, address - origin);
        return {line, column, address, mode, bytes: encoded};
    });
    return {entry: origin, bytes, symbols, listing};
}
