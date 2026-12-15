#!/bin/sh
# SPDX-License-Identifier: MIT
set -eu

if [ "$#" -ne 2 ]; then
    printf 'Usage: %s <deno-target> <output-directory>\n' "$0" >&2
    exit 2
fi

target=$1
output_dir=$2
case "$target" in
    *-windows-*) suffix=.exe ;;
    *) suffix= ;;
esac

mkdir -p "$output_dir"
for cpu in 6502 z80; do
    deno compile --no-config --target "$target" \
        --output "$output_dir/probe-$cpu$suffix" "scripts/probe-portable-$cpu.mjs"
done
