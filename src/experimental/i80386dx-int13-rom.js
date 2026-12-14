import {assembleRaw} from '../i8086-asm.js';

export const WIRED_INT13_ENTRY = 0x280;

// The bootstrap has already initialized drive A, the DMA cascade and IRQ6.
export function assembleWiredInt13() {
    return assembleRaw(`
        mov [0534h],dx
        mov [0536h],bp
        cmp ax,0201h
        jae check_count
        jmp bad_function
    check_count:
        cmp ax,023fh
        jbe check_drive
        jmp bad_function
    check_drive:
        mov [0538h],al
        mov ax,dx
        cmp ax,0
        jz check_sector
        cmp ax,0100h
        jz check_sector
        jmp bad_sector
    check_sector:
        mov al,ah
        mov [0539h],al
        mov ax,cx
        cmp ax,1
        jae check_start
        jmp bad_sector
    check_start:
        cmp ax,63
        jbe check_track
        jmp bad_sector
    check_track:
        mov [0530h],al
        mov al,[0538h]
        add al,cl
        dec ax
        cmp al,63
        jbe check_buffer
        jmp bad_sector
    check_buffer:
        mov [053ah],al
        mov ax,es
        cmp ax,0
        jz check_offset
        jmp bad_buffer
    check_offset:
        mov ax,bx
        cmp ax,8000h
        jae check_end
        jmp bad_buffer
    check_end:
        mov al,[0538h]
        xor ah,ah
        shl ax,9
        dec ax
        mov [053ch],ax
        add ax,bx
        jnc read_sector
        jmp bad_buffer
    read_sector:
        mov al,0
        out 81h,al
        out 0ch,al
        mov ax,bx
        out 04h,al
        mov al,ah
        out 04h,al
        mov ax,[053ch]
        out 05h,al
        mov al,ah
        out 05h,al
        mov al,46h
        out 0bh,al
        mov al,2
        out 0ah,al

        mov dx,03f5h
        mov al,46h
        out dx,al
        mov al,[0539h]
        shl al,2
        out dx,al
        mov al,0
        out dx,al
        mov al,[0539h]
        out dx,al
        mov al,[0530h]
        out dx,al
        mov al,2
        out dx,al
        mov al,[053ah]
        out dx,al
        mov al,1bh
        out dx,al
        mov al,0ffh
        out dx,al
        sti
        hlt
        cli

        in al,dx
        mov [0520h],al
        in al,dx
        mov [0521h],al
        in al,dx
        mov [0522h],al
        in al,dx
        mov [0523h],al
        in al,dx
        mov [0524h],al
        in al,dx
        mov [0525h],al
        in al,dx
        mov [0526h],al
        mov al,[0520h]
        test al,0c0h
        jnz bad_sector
        in al,08h
        test al,4
        jz bad_buffer
        mov bp,sp
        mov ax,[bp+4]
        and al,0feh
        mov [bp+4],ax
        mov al,[0538h]
        xor ah,ah
        jmp done

    bad_function:
        mov ax,0100h
        jmp fail
    bad_sector:
        mov ax,0400h
        jmp fail
    bad_buffer:
        mov ax,0900h
    fail:
        mov [0532h],ax
        mov bp,sp
        mov ax,[bp+4]
        or al,1
        mov [bp+4],ax
        mov ax,[0532h]
    done:
        mov dx,[0534h]
        mov bp,[0536h]
        iret
    `, WIRED_INT13_ENTRY);
}

export function assembleInt13BootSector({count = 1} = {}) {
    return assembleRaw(`
        mov al,0b7h
        out 80h,al
        mov ax,${0x200 | count}
        mov bx,8000h
        mov cx,2
        mov dx,0
        stc
        int 13h
        jnc check_signature
        mov al,ah
        out 80h,al
        hlt
    check_signature:
        mov ax,[81feh]
        cmp ax,0aa55h
        jne bad_signature
        mov dx,0
        jmp far 0000h:8000h
    bad_signature:
        mov al,0e1h
        out 80h,al
        hlt
    `, 0x7c00);
}
