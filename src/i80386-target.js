import {createI80386Adapter} from './i80386-adapter.js';
import {createI80386DebugTarget} from './i80386-debug.js';
import {renderI80386VgaFrame} from './experimental/i80386-vga-frame.js';

export async function createI80386Target(opts) {
  const adapter = createI80386Adapter(opts);
  if (opts.nativeBlocks) {
    await adapter.enableNativeBlocks(opts.nativeBlocks === true ? {} : opts.nativeBlocks);
  }
  adapter.attachBoard(opts.board);
  const target = createI80386DebugTarget(adapter);
  const fallbackVideo = target.video.bind(target);
  let cachedKey = null, cachedFrame = null;
  target.video = () => {
    const machine = adapter.machine;
    const r = machine.vgaMemory?.registerSource?.getVideoState?.();
    if (!r?.misc) return fallbackVideo();
    // All VGA aperture and 3B0h-3DFh port writes advance displayRevision;
    // include the mode registers for reset/direct-state users as well.
    const key = `${machine.displayRevision >>> 0}:${r.misc}:${r.gc[5]}:${r.gc[6]}:`
      + `${r.seq[1]}:${r.seq[4]}:${r.crtc[1]}:${r.crtc[7]}:${r.crtc[9]}:`
      + `${r.crtc[0x0c]}:${r.crtc[0x0d]}:${r.crtc[0x12]}:${r.crtc[0x13]}:${r.attr[0x10]}:${r.dacMask}`;
    if (key === cachedKey && cachedFrame) return cachedFrame;
    cachedKey = key;
    cachedFrame = renderI80386VgaFrame(machine);
    return cachedFrame;
  };
  return { target, adapter };
}
