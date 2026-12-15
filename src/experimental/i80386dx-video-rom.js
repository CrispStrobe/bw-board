import {assembleRaw} from '../i8086-asm.js';

export const WIRED_VIDEO_ENTRY = 0xd00;
export const TEXT_ROWS = 25;
export const TEXT_COLUMNS = 80;

export function assembleWiredVideo(com1Base) {
    return assembleRaw(`
        cmp ah,0eh
        jne control
        call serial_byte
        iret

    control:
        push ax
        push cx
        push dx
        cmp ah,2
        jne clear_window
        mov cx,dx
        call cursor
        jmp done

    clear_window:
        cmp dh,${TEXT_ROWS - 1}
        jbe clip_column
        mov dh,${TEXT_ROWS - 1}
    clip_column:
        cmp dl,${TEXT_COLUMNS - 1}
        jbe window_clipped
        mov dl,${TEXT_COLUMNS - 1}
    window_clipped:
        cmp cx,0
        jne clear_rows
        cmp dx,${((TEXT_ROWS - 1) << 8) | (TEXT_COLUMNS - 1)}
        jne clear_rows
        call csi
        mov al,'2'
        call serial_byte
        mov al,'J'
        call serial_byte
        jmp done

    clear_rows:
        mov al,27
        call serial_byte
        mov al,'7'
        call serial_byte
    next_row:
        call cursor
        call csi
        mov al,dl
        sub al,cl
        inc al
        call decimal
        mov al,'X'
        call serial_byte
        cmp ch,dh
        je restore_cursor
        inc ch
        jmp next_row

    restore_cursor:
        mov al,27
        call serial_byte
        mov al,'8'
        call serial_byte
    done:
        pop dx
        pop cx
        pop ax
        iret

    cursor:
        call csi
        mov al,ch
        inc al
        call decimal
        mov al,';'
        call serial_byte
        mov al,cl
        inc al
        call decimal
        mov al,'H'
        jmp serial_byte

    csi:
        mov al,27
        call serial_byte
        mov al,'['
        jmp serial_byte

    decimal:
        db 0d4h,10           ; AAM splits the value into tens and units.
        add ax,3030h
        push ax
        mov al,ah
        call serial_byte
        pop ax
        jmp serial_byte

    serial_byte:
        push dx
        push ax
        mov dx,${com1Base + 5}
    wait_tx:
        in al,dx
        test al,20h
        jz wait_tx
        pop ax
        mov dx,${com1Base}
        out dx,al
        pop dx
        ret
    `, WIRED_VIDEO_ENTRY);
}
