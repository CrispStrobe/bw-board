// SPDX-License-Identifier: MIT
// Optional one-shot external observation. See docs/ELECTRON.md for the
// pinned checkout. No emulator or firmware is included in this project.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {runInThisContext} from 'node:vm';

const dir = process.argv[2];
if (!dir) throw new Error('Usage: node scripts/electron-reference.mjs PATH_TO_ELKJS');
const read = name => readFileSync(join(dir, name));
const hash = data => createHash('sha256').update(data).digest('hex');
const engine = ['elkjs', 'processor', 'display', 'tape', 'keyboard', 'sheila', 'memory',
  'sound', 'js-unzip', 'uef_file'].map(name => read(name + '.js'));
const os = read('os.rom'), basic = read('basic.rom');
assert.equal(hash(Buffer.concat(engine)), '31160f93e4d4bb5a4a0ea4fbfa362cec5e6a8069da1d963048b43d1a2217f107');
assert.equal(hash(os), 'b63f851d79498f598999d923b7c9f62e2525c34f0b9cd2d4b328b89d622dcda4');
assert.equal(hash(basic), '45bd55dc0f6f0f8f1fe9e2481de7def206565eec8f600ba3068b849ca4132079');

// Drive an unmodified ElkJS instance without a browser. Observe only the
// rendered canvas and selected bus writes from these probes.
let timer, rgba, bus;
const video = {
  createImageData: (w, h) => ({data: new Uint8ClampedArray(4 * w * h)}),
  putImageData: image => { rgba = image.data; }
};
globalThis.document = {getElementById: () => ({getContext: () => video})};
globalThis.window = globalThis;
globalThis.setTimeout = fn => { timer = fn; };
globalThis.XMLHttpRequest = class {
  open(_, path) {
    assert.ok(path === './os.rom' || path === './basic.rom');
    this.response = path === './os.rom' ? os : basic;
  }
  send() { this.onload(); }
};
for (const bytes of engine) runInThisContext(bytes.toString());
const makeBus = ElkJs.Memory;
const observed = new Map();
ElkJs.Memory = options => {
  bus = makeBus(options);
  const write = bus.writemem;
  bus.writemem = function (addr, data) {
    if ((addr >= 8192 && addr <= 8195) || [0x3000, 0xfe02, 0xfe03, 0xfe06, 0xfe07].includes(addr))
      observed.set(addr, data & 255);
    return write.apply(this, arguments);
  };
  return bus;
};
function wait(count) { for (let i = 0; i < count; i++) timer(); }
function press(codes, count = 4) {
  for (const keyCode of codes) document.onkeydown({keyCode});
  wait(count);
  for (const keyCode of codes) document.onkeyup({keyCode});
  wait(4);
}
const shortcuts = {
  ':': [222], ',': [188], '-': [189], '?': [16, 191], '=': [16, 189], '%': [16, 53],
  '(': [16, 56], ')': [16, 57], ';': [186], '&': [16, 54], '#': [16, 51],
  '[': [16, 36], ']': [17, 36]
};
function type(line) {
  for (const ch of line) press(shortcuts[ch] || [ch.charCodeAt(0)]);
  observed.clear();
  press([13]);
  wait(20);
}
function pixel(x, y) {
  const i = (2 * y * 640 + x) * 4;
  return (rgba[i] ? 1 : 0) | (rgba[i + 1] ? 2 : 0) | (rgba[i + 2] ? 4 : 0);
}
const machine = ElkJs('screen');
machine.setAutoLoad(false);
wait(100);
press([17, 123], 5);
wait(100);

const tones = [], scans = [], screens = [], stores = [];
for (const pitch of [0, 52, 88, 100, 136]) {
  type('SOUND 1,-15,' + pitch + ',4');
  assert.ok(observed.has(0xfe06));
  tones.push([pitch, observed.get(0xfe06)]);
}
type('REPEAT:?8192=INKEY(-66):?8193=INKEY(-99):?8194=INKEY(-1):?8195=INKEY(-98):UNTIL FALSE');
for (const keys of [[], [65], [32], [65, 32], [65, 16, 90], [16, 32, 90]]) {
  for (const keyCode of keys) document.onkeydown({keyCode});
  wait(8);
  observed.clear();
  wait(4);
  const reply = [8192, 8193, 8194, 8195].map(addr => observed.get(addr));
  assert.ok(reply.every(value => value === 0 || value === 255));
  scans.push({keys, reply});
  for (const keyCode of keys) document.onkeyup({keyCode});
  wait(5);
}

for (let mode = 0; mode <= 6; mode++) {
  press([27]);
  wait(10);
  // Disable the cursor. Make all sixteen mode 2 colours steady.
  const steady = mode === 2 ? 'FOR I%=8 TO 15:VDU19,I%,I%-8,0,0,0:NEXT:' : '';
  type('MODE ' + mode + ':VDU23,1,0;0;0;0;:' + steady + 'REPEAT:UNTIL FALSE');
  assert.equal((observed.get(0xfe07) >> 3) & 7, mode);
  const base = (observed.get(0xfe03) << 9) | (observed.get(0xfe02) << 1);
  assert.ok(base >= 0x3000 && base <= 0x6000);
  let state = 17;
  for (let a = base; a <= 0x7fff; a++) {
    state = (state * 25173 + 13849) & 65535;
    bus.writemem(a, state >> 8);
  }
  wait(4);
  assert.equal(rgba.length, 640 * 512 * 4);
  const width = [640, 320, 160, 640, 320, 160, 320][mode];
  const text = mode === 3 || mode === 6;
  const active = new Uint8Array(width * (text ? 200 : 256));
  for (let i = 0; i < active.length; i++) {
    const y = Math.floor(i / width);
    // This ElkJS build starts text rows nine scan lines apart.
    active[i] = pixel((i % width) * (640 / width), text ? y + Math.floor(y / 8) : y);
  }
  screens.push({mode, base, count: active.length, sha256: hash(active)});
}
press([27]);
wait(10);
type('10 MODE0:VDU23,1,0;0;0;0;');
type('20 DIM M% 15:P%=M%');
type('40 CALL M%:REPEAT:UNTIL FALSE');
for (const value of [255, 129]) {
  type('30 [OPT 2:LDA #' + value + ':STA &3000:RTS:]');
  type('RUN');
  assert.equal(observed.get(0x3000), value);
  const lit = Array.from({length: 16}, (_, x) => pixel(x, 0)).filter(Boolean).length;
  stores.push({value, lit});
  press([27]);
  wait(10);
}
console.log(JSON.stringify({tones, scans, screens, stores}, null, 2));
