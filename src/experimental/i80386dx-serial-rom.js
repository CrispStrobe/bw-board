import {assembleRaw} from '../i8086-asm.js';

export const WIRED_SERIAL_INIT_ENTRY = 0xb00;

// 115200 Hz divisor base. The 110-baud entry rounds to the nearest divisor.
const BAUD_DIVISORS = [1047, 768, 384, 192, 96, 48, 24, 12];

export function assembleWiredSerialInit(com1Base) {
    return assembleRaw(`
        push bx
        push cx
        push dx
        push ds
        cmp dx,0
        jne absent

        push ax
        mov cl,5
        shr al,cl
        xor ah,ah
        shl ax,1
        db 89h,0c3h              ; MOV BX,AX
        push cs
        pop ds
        db 8bh,87h              ; MOV AX,[BX+divisors]
        dw divisors
        db 89h,0c3h              ; MOV BX,AX
        pop ax
        and al,1fh
        mov cl,al
        or al,80h
        mov dx,${com1Base + 3}
        out dx,al
        mov dx,${com1Base}
        mov al,bl
        out dx,al
        inc dx
        mov al,bh
        out dx,al
        mov dx,${com1Base + 3}
        mov al,cl
        out dx,al
        mov dx,${com1Base + 1}
        xor al,al
        out dx,al
        mov dx,${com1Base + 4}
        mov al,3
        out dx,al
        inc dx
        in al,dx
        mov ah,al
        inc dx
        in al,dx
        jmp finish
    absent:
        mov ax,8000h
    finish:
        pop ds
        pop dx
        pop cx
        pop bx
        iret
    divisors:
        dw ${BAUD_DIVISORS.join(', ')}
    `, WIRED_SERIAL_INIT_ENTRY);
}
