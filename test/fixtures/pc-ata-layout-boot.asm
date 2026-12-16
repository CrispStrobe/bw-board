; SPDX-License-Identifier: MIT
; Report '+' on COM1 when BIOS INT 13h reports the requested CHS and reads
; the marker from cylinder 0, head 1, sector 1. Report '!' otherwise.
%ifndef HEADS
%define HEADS 8
%endif
%ifndef SECTORS
%define SECTORS 32
%endif
bits 16
org 0x7c00
cli
xor ax, ax
mov ds, ax
mov es, ax
mov ss, ax
mov sp, 0x7c00
sti
mov dl, 0x80
mov ah, 8
int 0x13
jc fail
and cl, 63
cmp cl, SECTORS
jne fail
cmp dh, HEADS - 1
jne fail
xor ax, ax
mov es, ax
mov bx, 0x600
mov ax, 0x201
mov cx, 1
mov dx, 0x0180
int 0x13
jc fail
cmp byte [es:0x600], 0x5a
jne fail
mov al, '+'
jmp report
fail:
mov al, '!'
report:
mov dx, 0x3f8
out dx, al
cli
hlt
times 510-($-$$) db 0
dw 0xaa55
