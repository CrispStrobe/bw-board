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
        mov al,ah
        mov [053eh],al
        mov al,cl
        cmp al,1
        jae check_start
        jmp bad_sector
    check_start:
        cmp al,63
        jbe check_track
        jmp bad_sector
    check_track:
        mov [0530h],al
        mov al,[0538h]
        add al,cl
        dec al
        cmp al,63
        jbe check_buffer
        jmp bad_sector
    check_buffer:
        mov [053ah],al
        mov ax,es
        cmp ax,0fffh
        jbe check_offset
        jmp bad_buffer
    check_offset:
        shl ax,4
        add ax,bx
        jnc check_low
        jmp bad_buffer
    check_low:
        cmp ax,8000h
        jae check_end
        jmp bad_buffer
    check_end:
        mov [0544h],ax
        mov al,[0538h]
        xor ah,ah
        shl ax,9
        dec ax
        mov [053ch],ax
        add ax,[0544h]
        jnc seek_cylinder
        jmp bad_buffer

    seek_cylinder:
        mov dx,03f5h
        mov al,0fh
        out dx,al
        mov al,[0539h]
        shl al,2
        out dx,al
        mov al,[053eh]
        out dx,al
        sti
        hlt
        cli
        mov al,8
        out dx,al
        in al,dx
        mov [0542h],al
        cmp al,80h
        jne read_pcn
        jmp bad_seek
    read_pcn:
        in al,dx
        mov [0543h],al
        cmp al,[053eh]
        je check_seek_status
        jmp bad_seek
    check_seek_status:
        mov al,[0542h]
        and al,0fbh
        cmp al,20h
        je read_sector
        jmp bad_seek

    read_sector:
        mov al,0
        out 81h,al
        out 0ch,al
        mov ax,[0544h]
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
        mov al,[053eh]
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
        jmp fail
    bad_seek:
        mov ax,4000h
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

export function assembleInt13BootSector({count = 1, cylinder = 0, head = 0, segment = 0, offset = 0x8000} = {}) {
    return assembleRaw(`
        mov al,0b7h
        out 80h,al
        ${segment ? `mov ax,${segment}
        mov es,ax` : ''}
        mov ax,${0x200 | count}
        mov bx,${offset}
        mov cx,${(cylinder << 8) | 2}
        mov dx,${head << 8}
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
