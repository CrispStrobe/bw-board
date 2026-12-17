import test from 'node:test';
import assert from 'node:assert/strict';
import {AT8042A20} from '../src/at-8042-a20.js';
import Machine,{PCAT80386_EXPERIMENTAL_4M_HDD_FREEDOS_VGA} from '../src/experimental/i80386-at-machine.js';

const send=(controller,command)=>{controller.writeCommand(0xd4);controller.writeData(command);};
const drain=controller=>{const bytes=[];while(controller.readStatus()&1)bytes.push(controller.readData());return bytes;};

test('mouse is absent by default and opt-in aux bytes carry status bit 5 and IRQ12 edges',()=>{
  const absent=new AT8042A20();
  send(absent,0xff);
  assert.equal(absent.readStatus()&1,0);
  assert.equal(absent.injectMouse({dx:1}),false);

  const irq=[];
  const controller=new AT8042A20({mouse:true,onAuxIRQ:active=>irq.push(active)});
  controller.writeCommand(0x60);controller.writeData(3);
  send(controller,0xff);
  assert.equal(controller.readStatus()&0x20,0x20);
  assert.deepEqual(drain(controller),[0xfa,0xaa,0x00]);
  assert.deepEqual(irq.slice(1),[true,false,true,false,true,false]);
  send(controller,0xf2);
  assert.deepEqual(drain(controller),[0xfa,0x00]);
  assert.equal(controller.injectMouse({dx:1}),true);
  assert.deepEqual(drain(controller),[]);
  send(controller,0xf4);
  assert.deepEqual(drain(controller),[0xfa]);
  assert.equal(controller.injectMouse({dx:5,dy:3,buttons:1}),true);
  assert.deepEqual(drain(controller),[0x29,5,0xfd]);
});

test('mouse queue pressure applies to automatic packets and preserves button state', () => {
  const controller = new AT8042A20({mouse: true, queueLimit: 3});
  const event = {dx: 2, dy: 3, buttons: 1};
  const options = {reportBusy: true};
  assert.equal(controller.injectMouse({...event, buttons: 0}, options), true);
  assert.deepEqual(drain(controller), []);
  send(controller, 0xf4);
  assert.equal(controller.injectMouse(event), false);
  assert.equal(controller.injectMouse(event, options), 'busy');
  assert.equal(controller.mouse.buttons, 0);
  assert.deepEqual(drain(controller), [0xfa]);
  assert.equal(controller.injectMouse(event, options), true);
  assert.deepEqual(drain(controller), [0x29, 2, 0xfd]);
  controller.writeCommand(0xa7);
  assert.equal(controller.injectMouse(event, options), false);

  const tiny = new AT8042A20({mouse: true, queueLimit: 2});
  send(tiny, 0xf4);
  drain(tiny);
  assert.equal(tiny.injectMouse(event, options), false);
});

test('mouse commands and checkpoint preserve reporting, parameters and pending aux data',()=>{
  const controller=new AT8042A20({mouse:true});
  controller.writeCommand(0x60);controller.writeData(3);
  send(controller,0xf3);send(controller,80);
  send(controller,0xe8);send(controller,1);
  send(controller,0xf4);
  drain(controller);
  assert.equal(controller.injectMouse({dx:-2,dy:-1,buttons:2}),true);
  const state=controller.getState();
  const restored=new AT8042A20({mouse:true});
  restored.setState(state);
  assert.deepEqual(drain(restored),[0x1a,0xfe,1]);
  send(restored,0xe9);
  assert.deepEqual(drain(restored),[0xfa,0x22,1,80]);
  send(restored,0xf5);drain(restored);
  assert.equal(restored.injectMouse({dx:1}),true);
  assert.deepEqual(drain(restored),[]);
  assert.throws(()=>new AT8042A20().setState(state),/state is invalid/);
  const corrupted=structuredClone(state);corrupted.mouse.buttons=8;
  assert.throws(()=>restored.setState(corrupted),/mouse state is invalid/);
  restored.writeCommand(0xa7);
  send(restored,0xf4);drain(restored);
  assert.equal(restored.injectMouse({dx:1}),false);
  restored.writeCommand(0xa8);
  send(restored,0xf0);drain(restored);
  assert.equal(restored.injectMouse({dx:1}),true);
  assert.deepEqual(drain(restored),[]);
  send(restored,0xea);drain(restored);
  send(restored,0xeb);
  assert.deepEqual(drain(restored),[0xfa,0x0a,0,0]);
  assert.equal(restored.injectMouse({dx:1}),true);
  drain(restored);
  restored.reset();
  assert.equal(restored.getState().v,8);
  assert.equal(restored.injectMouse({dx:1}),true);
  assert.deepEqual(drain(restored),[]);
});

test('stream mode applies the PS/2 2:1 scaling curve and reports axis overflow', () => {
  const controller = new AT8042A20({mouse: true});
  send(controller, 0xf4);
  send(controller, 0xe7);
  assert.deepEqual(drain(controller), [0xfa, 0xfa]);
  const scaledCounts = [0, 1, 1, 3, 6, 9, 12];
  for (const [count, scaled] of scaledCounts.entries()) {
    assert.equal(controller.injectMouse({dx: count, dy: count, buttons: 1}), true);
    assert.deepEqual(drain(controller), [0x09 | (scaled ? 0x20 : 0), scaled, (-scaled) & 255]);
  }
  assert.equal(controller.injectMouse({dx: -200, dy: -200}), true);
  assert.deepEqual(drain(controller), [0xd9, 1, 255]);
  send(controller, 0xe6);
  assert.deepEqual(drain(controller), [0xfa]);
  assert.equal(controller.injectMouse({dx: 4, dy: -5}), true);
  assert.deepEqual(drain(controller), [0x09, 4, 5]);
});

test('remote mode polls accumulated motion and current buttons without streaming', () => {
  const controller = new AT8042A20({mouse: true});
  send(controller, 0xf0);
  send(controller, 0xe7);
  assert.deepEqual(drain(controller), [0xfa, 0xfa]);
  assert.equal(controller.injectMouse({dx: 10, dy: -7, buttons: 1}), true);
  assert.equal(controller.injectMouse({dx: -2, dy: 4, buttons: 2}), true);
  assert.equal(controller.readStatus() & 1, 0);
  send(controller, 0xeb);
  assert.deepEqual(drain(controller), [0xfa, 0x0a, 8, 3]);
  send(controller, 0xeb);
  assert.deepEqual(drain(controller), [0xfa, 0x0a, 0, 0]);
});

test('disabled streaming keeps motion available for polling without emitting packets', () => {
  const controller = new AT8042A20({mouse: true, queueLimit: 4});
  send(controller, 0xf4);
  send(controller, 0xf5);
  assert.deepEqual(drain(controller), [0xfa, 0xfa]);
  assert.equal(controller.injectMouse({dx: 8, dy: -5, buttons: 1}), true);
  assert.equal(controller.injectMouse({dx: -2, dy: 1, buttons: 3}), true);
  assert.deepEqual(drain(controller), []);

  const restored = new AT8042A20({mouse: true, queueLimit: 4});
  restored.setState(controller.getState());
  restored.injectSet1(0x1e);
  assert.throws(() => send(restored, 0xeb), /aux output queue full/);
  assert.deepEqual(drain(restored), [0x1e]);
  send(restored, 0xeb);
  assert.deepEqual(drain(restored), [0xfa, 0x0b, 6, 4]);
  send(restored, 0xeb);
  assert.deepEqual(drain(restored), [0xfa, 0x0b, 0, 0]);

  assert.equal(restored.injectMouse({dx: 3}), true);
  send(restored, 0xf4);
  assert.deepEqual(drain(restored), [0xfa]);
  assert.equal(restored.injectMouse({dx: 1, buttons: 0}), true);
  assert.deepEqual(drain(restored), [0x08, 1, 0]);
  send(restored, 0xeb);
  assert.deepEqual(drain(restored), [0xfa, 0x08, 0, 0]);
});

test('a refused remote reply and checkpoint restore preserve motion until a poll succeeds', () => {
  const controller = new AT8042A20({mouse: true, queueLimit: 4});
  send(controller, 0xf0);
  drain(controller);
  controller.injectMouse({dx: 300, dy: -400, buttons: 1});
  controller.injectMouse({dx: -1, dy: 1, buttons: 3});
  const checkpoint = controller.getState();
  const restored = new AT8042A20({mouse: true, queueLimit: 4});
  restored.setState(checkpoint);
  assert.equal(restored.injectSet1(0x1e), true);
  assert.throws(() => send(restored, 0xeb), /aux output queue full/);
  assert.deepEqual(drain(restored), [0x1e]);
  send(restored, 0xeb);
  assert.deepEqual(drain(restored), [0xfa, 0xcb, 254, 254]);
  send(restored, 0xeb);
  assert.deepEqual(drain(restored), [0xfa, 0x0b, 0, 0]);

  const legacyMouse = {...checkpoint.mouse};
  delete legacyMouse.motionX;
  delete legacyMouse.motionY;
  delete legacyMouse.motionOverflow;
  restored.setState({...checkpoint, mouse: legacyMouse});
  send(restored, 0xeb);
  assert.deepEqual(drain(restored), [0xfa, 0x0b, 0, 0]);
  assert.throws(() => restored.setState({...checkpoint,
    mouse: {...checkpoint.mouse, motionX: 256}}), /mouse state is invalid/);
});

test('PS/2 wrap mode echoes through the aux port and restores the previous mode', () => {
  const controller = new AT8042A20({mouse: true, queueLimit: 4});
  send(controller, 0xf0);
  drain(controller);
  controller.injectMouse({dx: 4});
  send(controller, 0xee);
  assert.deepEqual(drain(controller), [0xfa]);
  assert.equal(controller.injectMouse({dx: 9, buttons: 1}), false);
  assert.deepEqual(drain(controller), []);
  const checkpoint = controller.getState();
  const restored = new AT8042A20({mouse: true, queueLimit: 4});
  restored.setState(checkpoint);
  for (const byte of [0x00, 0xe9, 0xeb, 0xee, 0xf3, 0xf4, 0xfe]) {
    send(restored, byte);
    assert.equal(restored.readStatus() & 0x20, 0x20);
    assert.deepEqual(drain(restored), [byte]);
  }

  for (const key of [0x1e, 0x30, 0x2e, 0x20]) restored.injectSet1(key);
  assert.throws(() => send(restored, 0xec), /aux output queue full/);
  assert.deepEqual(drain(restored), [0x1e, 0x30, 0x2e, 0x20]);
  send(restored, 0xeb);
  assert.deepEqual(drain(restored), [0xeb]);
  send(restored, 0xec);
  assert.deepEqual(drain(restored), [0xfa]);
  send(restored, 0xeb);
  assert.deepEqual(drain(restored), [0xfa, 0x08, 0, 0]);
  assert.equal(restored.injectMouse({dx: 3}), true);
  send(restored, 0xeb);
  assert.deepEqual(drain(restored), [0xfa, 0x08, 3, 0]);

  send(restored, 0xee);
  drain(restored);
  send(restored, 0xff);
  assert.deepEqual(drain(restored), [0xfa, 0xaa, 0x00]);
  send(restored, 0xe9);
  assert.deepEqual(drain(restored), [0xfa, 0, 2, 100]);
  assert.throws(() => restored.setState({...checkpoint,
    mouse: {...checkpoint.mouse, pending: 0xf3}}), /mouse state is invalid/);
});

test('opt-in 386 machine routes mouse packets through the slave PIC and retains legacy default',()=>{
  const defaultMachine=new Machine(PCAT80386_EXPERIMENTAL_4M_HDD_FREEDOS_VGA);
  assert.equal(defaultMachine.canTakeMouse(),false);
  const profile=structuredClone(PCAT80386_EXPERIMENTAL_4M_HDD_FREEDOS_VGA);
  profile.a20.mouse=true;
  const machine=new Machine(profile);
  assert.equal(machine.canTakeMouse(),true);
  const controller=machine._a20Controller;
  controller.writeCommand(0x60);controller.writeData(3);
  send(controller,0xf4);drain(controller);
  assert.equal(machine.mouseIn({dx:4,dy:2,buttons:1}),true);
  assert.equal(controller.readStatus()&0x20,0x20);
  assert.equal(machine.chips.pic2.getState().irr&0x10,0x10);
  assert.deepEqual(drain(controller),[0x29,4,0xfe]);
});
