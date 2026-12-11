// SPDX-License-Identifier: MIT
/**
 * Offline, two-pass assembly of a contiguous NMOS 6502 or W65C02 listing.
 * For another expression language or runtime assembly use m6502-asm directly.
 */
import {
    Asm6502Error, parse6502Instruction, resolve6502Mode, encode6502,
    parseW65C02Instruction, resolveW65C02Mode, encodeW65C02
} from './m6502-asm.js';

function operand(expression, loc) {
    if (!expression) return {};
    // A label with an optional constant addend, or a literal. There is no
    // implicit evaluation of arbitrary host expressions.
    const match = /^([a-z_]\w*|[$&][\da-f]+|%[01]+|\d+)(?:\s*([+-])\s*([$&][\da-f]+|%[01]+|\d+))?$/i.exec(expression);
    if (!match) throw new Asm6502Error('ASM_OPERAND', `invalid expression "${expression}"`, loc);
    const number = s => /^[$&]/.test(s) ? parseInt(s.slice(1), 16) :
        s.startsWith('%') ? parseInt(s.slice(1), 2) : Number(s);
    const offset = match[2] ? (match[2] === '+' ? 1 : -1) * number(match[3]) : 0;
    const name = /^[a-z_]/i.test(match[1]) ? match[1] : undefined;
    const base = name ? 0 : number(match[1]);
    const value = name ? undefined : base + offset;
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(base) || (!name && !Number.isSafeInteger(value))) {
        throw new Asm6502Error('ASM_RANGE', 'integer outside exact numeric range', loc);
    }
    return {name, value, offset};
}

/**
 * Labels are case sensitive. The origin defaults to $2000. Symbolic direct
 * addresses always select the widest legal form, even for backward references,
 * to keep both passes the same size. Literal addresses use the shortest form.
 *
 * @returns {{entry:number, bytes:Uint8Array, symbols:Map<string,number>,
 *            listing:Array<{line:number,column:number,address:number,bytes:Uint8Array,mode:string}>}}
 */
export function assemble6502(source, options) {
    return assemble(source, options, parse6502Instruction, resolve6502Mode, encode6502);
}

export function assembleW65C02(source, options) {
    return assemble(source, options, parseW65C02Instruction, resolveW65C02Mode, encodeW65C02);
}

function assemble(source, {origin = 0x2000} = {}, parse, resolve, encode) {
    if (!Number.isInteger(origin) || origin < 0 || origin > 65535) {
        throw new Asm6502Error('ASM_PC', 'origin outside 64 KiB address space');
    }
    const symbols = new Map();
    const planned = [];
    let pc = origin;
    for (const [i, line] of source.split(/\r\n?|\n/).entries()) {
        const text = line.split(';', 1)[0].trimEnd();
        let statement = text.trimStart();
        const label = /^(?:([a-z_]\w*)\s*:|\.([a-z_]\w*)(?=\s|$))/i.exec(statement);
        if (label) {
            const loc = {line: i + 1, column: text.length - statement.length + 1};
            const name = label[1] ?? label[2];
            if (symbols.has(name)) throw new Asm6502Error('ASM_DUPLICATE', `duplicate label ${name}`, loc);
            if (pc > 65535) throw new Asm6502Error('ASM_PC', 'label outside 64 KiB address space', loc);
            symbols.set(name, pc);
            statement = statement.slice(label[0].length).trimStart();
        }
        if (!statement) continue;
        const loc = {line: i + 1, column: text.length - statement.length + 1};
        if (parse === parse6502Instruction && /^(?:inc|dec)\s+a$/i.test(statement)) {
            throw new Asm6502Error('ASM_MODE', 'accumulator increment and decrement require a CMOS CPU', loc);
        }
        const instruction = parse(statement, loc);
        const arg = operand(instruction.expression, loc);
        const destination = operand(instruction.targetExpression, loc);
        const mode = resolve({...instruction, value: arg.value});
        // Use a valid provisional destination for unresolved branches. All
        // other unresolved symbols use zero in the already fixed width.
        const value = arg.name ? (mode === 'rel' ? pc : 0) : arg.value;
        const placed = {...instruction, mode, pc};
        const target = destination.name ? pc : destination.value;
        pc += encode({...placed, value, target}).length;
        planned.push({placed, arg, destination});
    }

    const bytes = new Uint8Array(pc - origin);
    function evaluate(arg, placed) {
        if (arg.name && !symbols.has(arg.name)) {
            throw new Asm6502Error('ASM_UNDEFINED', `undefined label ${arg.name}`, placed);
        }
        return arg.name ? symbols.get(arg.name) + arg.offset : arg.value;
    }
    const listing = planned.map(({placed, arg, destination}) => {
        const {line, column, pc: address, mode} = placed;
        const encoded = encode({...placed, value: evaluate(arg, placed), target: evaluate(destination, placed)});
        bytes.set(encoded, address - origin);
        return {line, column, address, mode, bytes: encoded};
    });
    return {entry: origin, bytes, listing, symbols};
}
