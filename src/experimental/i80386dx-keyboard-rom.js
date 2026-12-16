import {assembleRaw} from '../i8086-asm.js';

export const WIRED_KEYBOARD_ENTRY = 0xa00;
export const WIRED_KEYBOARD_PENDING = 0x550;
const KEYBOARD_BYTE = WIRED_KEYBOARD_PENDING + 1;

// COM1 supplies characters. Basic and extended reads share one pending byte
// so a status check does not consume what a following read returns.
export function assembleWiredKeyboard() {
    return assembleRaw(`
        cmp ah,02h
        je shift_flags
        cmp ah,12h
        je shift_flags
        push bp
        mov bp,sp
        push dx
        push ds
        push ax
        mov ax,0
        mov ds,ax
        pop ax
        and ah,1
        mov al,[${WIRED_KEYBOARD_PENDING}]
        cmp al,0
        jne buffered
        mov dx,03fdh
        cmp ah,0
        jne wait_rx
        ; Keep servicing hardware IRQs while a caller with IF set waits.
        test byte ptr [bp+7],2
        jz wait_rx
        sti
    wait_rx:
        in al,dx
        test al,1
        jnz receive
        cmp ah,0
        je wait_rx
        mov ax,[bp+6]
        or al,40h
        mov [bp+6],ax
        mov ax,0
        jmp done
    receive:
        mov dx,03f8h
        in al,dx
        mov [${KEYBOARD_BYTE}],al
    buffered:
        cmp ah,0
        je consume
        mov al,1
        mov [${WIRED_KEYBOARD_PENDING}],al
        mov ax,[bp+6]
        and al,0bfh
        mov [bp+6],ax
        jmp return_byte
    consume:
        mov al,0
        mov [${WIRED_KEYBOARD_PENDING}],al
    return_byte:
        mov al,[${KEYBOARD_BYTE}]
        xor ah,ah
    done:
        pop ds
        pop dx
        pop bp
        iret
    shift_flags:
        xor ax,ax
        iret
    `, WIRED_KEYBOARD_ENTRY);
}
