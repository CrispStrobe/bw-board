// SPDX-License-Identifier: MIT

const make = new Map([
    ['Escape', 0x01], ['Minus', 0x0c], ['Equal', 0x0d], ['Backspace', 0x0e], ['Tab', 0x0f],
    ['BracketLeft', 0x1a], ['BracketRight', 0x1b], ['Enter', 0x1c], ['ControlLeft', 0x1d],
    ['Semicolon', 0x27], ['Quote', 0x28], ['Backquote', 0x29], ['ShiftLeft', 0x2a], ['Backslash', 0x2b],
    ['Comma', 0x33], ['Period', 0x34], ['Slash', 0x35], ['ShiftRight', 0x36],
    ['AltLeft', 0x38], ['Space', 0x39], ['CapsLock', 0x3a], ['F11', 0x57], ['F12', 0x58],
    ['NumLock', 0x45], ['ScrollLock', 0x46], ['NumpadMultiply', 0x37],
    ['Numpad7', 0x47], ['Numpad8', 0x48], ['Numpad9', 0x49], ['NumpadSubtract', 0x4a],
    ['Numpad4', 0x4b], ['Numpad5', 0x4c], ['Numpad6', 0x4d], ['NumpadAdd', 0x4e],
    ['Numpad1', 0x4f], ['Numpad2', 0x50], ['Numpad3', 0x51],
    ['Numpad0', 0x52], ['NumpadDecimal', 0x53]
]);

for (const [first, row] of [[0x10, 'QWERTYUIOP'], [0x1e, 'ASDFGHJKL'], [0x2c, 'ZXCVBNM']]) {
    [...row].forEach((letter, index) => make.set(`Key${letter}`, first + index));
}
for (const [index, digit] of [...'1234567890'].entries()) make.set(`Digit${digit}`, 0x02 + index);
for (let key = 1; key <= 10; key++) make.set(`F${key}`, 0x3a + key);

const extended = new Map([
    ['ControlRight', 0x1d], ['AltRight', 0x38], ['NumpadEnter', 0x1c], ['NumpadDivide', 0x35],
    ['Home', 0x47], ['ArrowUp', 0x48], ['PageUp', 0x49], ['ArrowLeft', 0x4b],
    ['ArrowRight', 0x4d], ['End', 0x4f], ['ArrowDown', 0x50], ['PageDown', 0x51],
    ['Insert', 0x52], ['Delete', 0x53]
]);

export function pcKeyBytes(code, released = false) {
    const mask = released ? 0x80 : 0;
    if (extended.has(code)) return [0xe0, extended.get(code) | mask];
    return make.has(code) ? [make.get(code) | mask] : null;
}

// A shifted character uses four bytes. Leave room for an optional Enter
// in the session's 256-byte queue so a line is always admitted as a unit.
export const maxPcTextLength = 63;

const printable = new Map([
    [' ', {code: 'Space', shift: false}]
]);

function mapPrintable(code, unshifted, shifted) {
    printable.set(unshifted, {code, shift: false});
    printable.set(shifted, {code, shift: true});
}

for (const letter of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    mapPrintable(`Key${letter}`, letter.toLowerCase(), letter);
}
const shiftedDigits = '!@#$%^&*()';
for (const [index, digit] of [...'1234567890'].entries()) {
    mapPrintable(`Digit${digit}`, digit, shiftedDigits[index]);
}
for (const [code, unshifted, shifted] of [
    ['Backquote', '`', '~'], ['Minus', '-', '_'], ['Equal', '=', '+'],
    ['BracketLeft', '[', '{'], ['BracketRight', ']', '}'], ['Backslash', '\\', '|'],
    ['Semicolon', ';', ':'], ['Quote', "'", '"'], ['Comma', ',', '<'],
    ['Period', '.', '>'], ['Slash', '/', '?']
]) mapPrintable(code, unshifted, shifted);

export function pcKeyTap(code) {
    const press = pcKeyBytes(code);
    return press && [...press, ...pcKeyBytes(code, true)];
}

export function pcTextBytes(text, enter = false) {
    if (text.length > maxPcTextLength) return null;
    const bytes = [];
    for (const char of text) {
        const key = printable.get(char);
        if (!key) return null;
        if (key.shift) bytes.push(...pcKeyBytes('ShiftLeft'));
        bytes.push(...pcKeyTap(key.code));
        if (key.shift) bytes.push(...pcKeyBytes('ShiftLeft', true));
    }
    if (enter) bytes.push(...pcKeyTap('Enter'));
    return bytes;
}
