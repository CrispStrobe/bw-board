/** Browser-safe adapter for the opt-in experimental 80386 AT machine. */
import { ExperimentalI80386ATMachine, PCAT80386_EXPERIMENTAL,
  PCAT80386_EXPERIMENTAL_4M_HDD_FREEDOS_VGA, PCAT80386_EXPERIMENTAL_4M_HDD_XV6_SMP } from './experimental/i80386-at-machine.js';
import ExperimentalATA16 from './experimental/ata16.js';
import { getI80386FloppyGeometry } from './i80386-blank-floppy.js';
import { parseDosboxConfig } from './dosbox-config.js';

function updateCmosChecksum(cmos) {
  let checksum = 0;
  for (let index = 0x10; index <= 0x2d; index++) checksum += cmos[index];
  cmos[0x2e] = checksum >>> 8;
  cmos[0x2f] = checksum & 0xff;
}

function setFloppyDriveType(rtc, type) {
  const initial = new Uint8Array(0x40);
  for (const [index, value] of rtc.initialCmos) initial[index] = value;
  for (const cmos of [initial, rtc.ram]) {
    cmos[0x10] = (type << 4) | (cmos[0x10] & 0x0f);
    updateCmosChecksum(cmos);
  }
  const entries = new Map(rtc.initialCmos);
  for (const index of [0x10, 0x2e, 0x2f]) entries.set(index, initial[index]);
  rtc.initialCmos = [...entries];
}

function setAtaDriveGeometry(rtc, {cylinders, heads, sectors}) {
  const values = [[0x19, 47], [0x1b, cylinders & 0xff], [0x1c, cylinders >> 8],
    [0x1d, heads], [0x1e, 0xff], [0x1f, 0xff], [0x20, heads > 8 ? 0xc8 : 0xc0],
    [0x21, (cylinders - 1) & 0xff], [0x22, (cylinders - 1) >> 8], [0x23, sectors]];
  const initial = new Uint8Array(0x40);
  for (const [index, value] of rtc.initialCmos) initial[index] = value;
  for (const cmos of [initial, rtc.ram]) {
    cmos[0x12] = 0xf0 | (cmos[0x12] & 0x0f);
    for (const [index, value] of values) cmos[index] = value;
    updateCmosChecksum(cmos);
  }
  const entries = new Map(rtc.initialCmos);
  for (const index of [0x12, 0x2e, 0x2f, ...values.map(([index]) => index)]) entries.set(index, initial[index]);
  rtc.initialCmos = [...entries];
}

function browserFreeDosVgaConfig(bootOrder) {
  const base = PCAT80386_EXPERIMENTAL_4M_HDD_FREEDOS_VGA;
  return {...base, a20: {...base.a20, mouse: true}, chips: base.chips.map(chip => {
    // The bundled Bochs BIOS implements INT 15h/AH=86h by counting 15 us
    // refresh transitions at port 61h. Its compatible chipset supplies that
    // signal independently of the guest's PIT channel 1 configuration.
    if (chip.kind === 'atsystem') return {...chip, refreshHalfPeriodUs: 15};
    if (chip.kind !== 'rtc') return chip;
    const cmos = new Uint8Array(0x40);
    for (const [index, value] of chip.initialCmos) cmos[index] = value;
    cmos[0x14] |= 4; // PS/2 auxiliary mouse in the AT equipment byte.
    // Bochs BIOS device codes: 1 = floppy, 2 = ATA. First device is the low nibble.
    cmos[0x3d] = bootOrder === 'disk-first' ? 0x12 : 0x21;
    updateCmosChecksum(cmos);
    const initialCmos = chip.initialCmos.map(([index]) => [index, cmos[index]]);
    for (const index of [0x14, 0x2e, 0x2f, 0x3d])
      if (!initialCmos.some(([present]) => present === index)) initialCmos.push([index, cmos[index]]);
    return {...chip, initialCmos};
  })};
}

const xv6Geometry = Object.freeze({cylinders: 306, heads: 4, sectors: 17});
const xv6DriveBytes = xv6Geometry.cylinders * xv6Geometry.heads * xv6Geometry.sectors * 512;

function browserXv6Config() {
  const base = PCAT80386_EXPERIMENTAL_4M_HDD_XV6_SMP;
  return {
    ...base,
    experimentalVgaMemory: 'vga1',
    regions: [
      ...base.regions.filter(region => !(region.kind === 'ram' && region.start === 0xb8000)),
      {kind: 'rom', start: 0xc0000, end: 0xc9fff},
    ],
    chips: [
      ...base.chips.filter(chip => chip.kind !== 'cga').map(chip => {
        if (chip.kind !== 'rtc') return chip;
        const registers = new Map(chip.initialCmos);
        const {cylinders, heads, sectors} = xv6Geometry;
        for (const [index, value] of [
          [0x12, 0xf0], [0x14, 0x01], [0x19, 47], [0x1b, cylinders & 0xff], [0x1c, cylinders >> 8],
          [0x1d, heads], [0x1e, 0xff], [0x1f, 0xff], [0x20, 0xc0], [0x21, cylinders & 0xff],
          [0x22, cylinders >> 8], [0x23, sectors], [0x39, 0], [0x3d, 0x21],
        ]) registers.set(index, value);
        const cmos = new Uint8Array(0x40);
        for (const [index, value] of registers) cmos[index] = value;
        updateCmosChecksum(cmos);
        for (const index of [0x2e, 0x2f]) registers.set(index, cmos[index]);
        return {...chip, initialCmos: [...registers]};
      }),
      {kind: 'vga', name: 'vga1', at: 0x3c0},
    ],
  };
}

function xv6Drive(image, name) {
  if (!(image instanceof Uint8Array) || image.length < 512 ||
      image.length > xv6DriveBytes || image.length % 512 !== 0)
    throw new Error(`xv6 ${name} must be a non-empty sector-aligned raw disk within the AT geometry`);
  const drive = new Uint8Array(xv6DriveBytes);
  drive.set(image);
  return drive;
}

const typedArrayLength = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype), 'length').get;
const typedArrayByteLength = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype), 'byteLength').get;

// Only the owner of the execution session can guarantee a paused boundary.
function captureAtaDisk(machine, drive, rawBytes) {
  const refuse = (code, reason) => ({refused: {code, reason}});
  const ata = machine?.ata;
  const slave = drive === 'slave';
  const image = slave ? ata?.slaveImage : ata?.image;
  if (!ata || (slave && (!image || !ata.slaveEnabled)))
    return refuse(`snapshot-no-${drive}`, `No ATA ${drive} is attached`);
  const geometry = ata.geometry;
  if (!(image instanceof Uint8Array) || !ArrayBuffer.isView(image) || !geometry)
    return refuse('snapshot-invalid-media', `ATA ${drive} storage or geometry is invalid`);
  const {cylinders, heads, sectors} = geometry;
  if (!Number.isInteger(cylinders) || cylinders < 1 || cylinders > 65536 ||
      !Number.isInteger(heads) || heads < 1 || heads > 16 ||
      !Number.isInteger(sectors) || sectors < 1 || sectors > 255)
    return refuse('snapshot-invalid-media', `ATA ${drive} CHS is not representable`);
  const byteLength = typedArrayLength.call(image);
  const expected = cylinders * heads * sectors * 512;
  if (!Number.isSafeInteger(byteLength) || byteLength !== expected ||
      typedArrayByteLength.call(image) !== byteLength)
    return refuse('snapshot-invalid-media', `ATA ${drive} extent does not match CHS`);
  if (byteLength > 64 * 1024 * 1024)
    return refuse('snapshot-too-large', `ATA ${drive} exceeds the 64 MiB copy limit`);
  if (!Number.isInteger(ata.status) || ata.status < 0 || ata.status > 255 ||
      !Number.isInteger(ata.control) || ata.control < 0 || ata.control > 255 ||
      (ata.status & 0x88) || (ata.control & 0x04) || ata.buffer !== null ||
      ata.direction !== null || ata._intersector !== null || ata._intersectorRemaining !== 0)
    return refuse('snapshot-ata-busy', `ATA ${drive} is not at an idle copy boundary`);
  const cpuCycles = machine.cpu?.cycles;
  const machineCycles = machine.cycles;
  if (!Number.isSafeInteger(cpuCycles) || cpuCycles < 0 ||
      !Number.isSafeInteger(machineCycles) || machineCycles < 0)
    return refuse('snapshot-invalid-media', 'Machine boundary counters are invalid');
  if (slave) {
    if (!Number.isSafeInteger(rawBytes) || rawBytes < 512 || rawBytes > byteLength || rawBytes % 512 !== 0)
      return refuse('snapshot-invalid-media', 'xv6 filesystem extent is invalid');
    if (image.subarray(rawBytes).some(byte => byte !== 0))
      return refuse('snapshot-expanded-media', 'ATA slave contains data outside the xv6 filesystem extent');
    return {schema: 'bw.i80386-xv6-filesystem-copy.v1', drive, bytes: new Uint8Array(image.subarray(0, rawBytes)),
      byteLength: rawBytes, boundary: {cpuCycles, machineCycles}};
  }
  const bytes = new Uint8Array(image);
  if (typedArrayLength.call(bytes) !== byteLength || typedArrayByteLength.call(bytes) !== byteLength)
    return refuse('snapshot-invalid-media', 'ATA copied extent is inconsistent');
  return {schema: 'bw.i80386-master-hdd-copy.v1', drive: 'master', bytes,
    geometry: {cylinders, heads, sectors}, byteLength,
    boundary: {cpuCycles, machineCycles}};
}

/** Copy the idle ATA master. The caller owns the execution boundary. */
export function captureI80386AtaMaster(machine) {
  return captureAtaDisk(machine, 'master');
}

function seedRtc(config, rtcUnixSeconds) {
  if (rtcUnixSeconds === undefined) return config;
  if (!Number.isSafeInteger(rtcUnixSeconds) || rtcUnixSeconds < 0 ||
      rtcUnixSeconds >= Date.UTC(2100, 0, 1) / 1000) {
    throw new RangeError('386 RTC start time must be a whole Unix second from 1970 through 2099');
  }
  const rtc = config.chips?.find(chip => chip.kind === 'rtc' && chip.name === 'rtc1');
  if (!rtc) throw new Error('386 RTC start time requires the AT clock');
  const century = Math.floor(new Date(rtcUnixSeconds * 1000).getUTCFullYear() / 100);
  const cmos = new Map(rtc.initialCmos);
  cmos.set(0x32, Math.floor(century / 10) * 16 + century % 10);
  return {...config, chips: config.chips.map(chip => chip === rtc
    ? {...chip, initialUnixSeconds: rtcUnixSeconds, initialCmos: [...cmos]} : chip)};
}

export function createI80386Adapter(opts = {}) {
  if (opts.config && opts.profile) throw new Error('386 adapter accepts config or profile, not both');
  if (opts.profile && !['freedos-vga', 'xv6-4m'].includes(opts.profile))
    throw new Error(`unknown 386 adapter profile: ${opts.profile}`);
  if (opts.bootOrder !== undefined) {
    if (opts.profile !== 'freedos-vga') throw new Error('386 boot order requires the freedos-vga profile');
    if (!['floppy-first', 'disk-first'].includes(opts.bootOrder))
      throw new Error('386 boot order must be floppy-first or disk-first');
  }
  const xv6 = opts.profile === 'xv6-4m';
  const baseConfig = opts.config ?? (xv6 ? browserXv6Config() :
    opts.profile === 'freedos-vga' ? browserFreeDosVgaConfig(opts.bootOrder) : PCAT80386_EXPERIMENTAL);
  const config = seedRtc(baseConfig, opts.rtcUnixSeconds);
  const {bootDisk, filesystem, bios, vgaRom} = opts.xv6Media ?? {};
  if (xv6 && (!(bios instanceof Uint8Array) || bios.length !== 0x10000 ||
      !(vgaRom instanceof Uint8Array) || vgaRom.length !== 38400))
    throw new Error('xv6 needs the Bochs legacy BIOS and its 38400-byte VGA BIOS');
  // The bundled Bochs BIOS polls for read readiness but expects write DRQ
  // immediately after each sector of a PIO write.
  const immediateWriteDrq = opts.profile === 'freedos-vga';
  let serialListener = null;
  const machine = new ExperimentalI80386ATMachine(config, {
    rejectUnsupportedX87: opts.rejectUnsupportedX87,
    ataImage: xv6 ? xv6Drive(bootDisk, 'boot disk') : opts.ataImage,
    ataGeometry: xv6 ? xv6Geometry : opts.ataGeometry,
    ataSlaveImage: xv6 ? xv6Drive(filesystem, 'filesystem disk') : undefined,
    ataIntersectorDelayCycles: opts.ataIntersectorDelayCycles,
    ataImmediateWriteDrq: immediateWriteDrq,
    onInterrupt: opts.onInterrupt, onPortAccess: opts.onPortAccess,
    onSerial: xv6 || opts.onSerial ? (byte, tMs) => {
      serialListener?.(byte);
      opts.onSerial?.(byte, tMs);
    } : undefined,
  });
  const filesystemBytes = xv6 ? filesystem.length : 0;
  let board = null;
  let unloggedBoardInputs = false;
  let nativeDispatcher = null;
  let nativeInitialization = null;
  const stats = { pinChangeCount: 0, advanceToCount: 0 };
  function attachBoard(next) {
    board = next || { advanceTo() {}, setPin() {}, readPin() { return 0; } };
    unloggedBoardInputs = typeof board.readPin === 'function';
    machine.reset();
  }
  function timeNs() { return BigInt(Math.round(machine.tMs * 1e6)); }
  function advanceNs(deltaNs) {
    const targetMs = machine.tMs + Number(deltaNs) / 1e6;
    if (nativeDispatcher) nativeDispatcher.advanceToMs(targetMs);
    else machine.advanceToMs(targetMs);
    board?.advanceTo?.(timeNs()); stats.advanceToCount++;
  }
  if (xv6) {
    machine.loadRom(bios, 0xf0000);
    machine.loadRom(bios);
    machine.loadRom(vgaRom, 0xc0000);
  } else if (opts.rom) machine.loadRom(opts.rom, opts.romAt);
  function floppyController() {
    const fdc = machine.chips.fdc1;
    if (!fdc) throw new Error('386 AT profile has no floppy controller');
    return fdc;
  }

  function attachFloppyImage(bytes, writeProtected = opts.floppyWriteProtected ?? false) {
    if (typeof writeProtected !== 'boolean') throw new TypeError('Floppy write protection requires a boolean');
    const image = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const geometry = getI80386FloppyGeometry(image.length);
    if (!geometry) throw new Error('386 AT floppy image must be 360 KiB, 1200 KiB or 1440 KiB');
    const fdc = floppyController();
    fdc.insert(0, new Uint8Array(image), geometry);
    fdc.setWriteProtect(0, writeProtected);
    if (opts.profile === 'freedos-vga') {
      setFloppyDriveType(machine.chips.rtc1, geometry.sectors === 18 ? 4 : 2);
    }
  }

  function requireIdleFloppy(fdc) {
    if (fdc.phase !== 'command' || fdc.cmdBuf.length || fdc.exec || (fdc.driveBusy & 1)) {
      throw new Error('The floppy drive is busy. Resume the guest to finish disk activity, then try again.');
    }
  }

  return {
    machine, clockHz: config.clockHz, attachBoard, advanceNs, timeNs, stats,
    ...(xv6 ? {
      captureXv6Filesystem() { return captureAtaDisk(machine, 'slave', filesystemBytes); },
      onSerial(callback) { serialListener = callback; },
      sendSerial(byte) { return machine.serialIn(byte & 0xff); },
    } : {}),
    get nativeDispatcher() { return nativeDispatcher; },
    captureAtaMaster() { return captureI80386AtaMaster(machine); },
    async enableNativeBlocks(options = {}) {
      if (nativeDispatcher) return nativeDispatcher;
      nativeInitialization ??= import('./experimental/i80386-native-dispatch.js')
        .then(({createI80386NativeDispatcher}) => createI80386NativeDispatcher(machine, options))
        .then(dispatcher => {
          nativeDispatcher = dispatcher;
          return dispatcher;
        }).finally(() => { nativeInitialization = null; });
      return nativeInitialization;
    },
    runNativeBlocks(maxInstructions) {
      if (!nativeDispatcher) throw new Error('i80386 native blocks are not enabled');
      return nativeDispatcher.run(maxInstructions);
    },
    unloggedBoardInputs: () => unloggedBoardInputs,
    loadRom(bytes, at) { machine.loadRom(bytes, at); },
    loadBiosRom(bytes) {
      // The reset alias is fetched high, then the AT BIOS executes in F000h.
      // Mirror the accepted CLI setup without changing other ROM slots.
      machine.loadRom(bytes, 0xf0000);
      machine.loadRom(bytes, 0xffff0000);
    },
    loadDosboxConfig(text) { this.dosboxConfig = parseDosboxConfig(text); return this.dosboxConfig; },
    attachAtaImage(bytes) {
      const image = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      if (!machine.ata) {
        const geometry = opts.ataGeometry ?? { heads: 4, sectors: 17, cylinders: image.length / (4 * 17 * 512) };
        if (!opts.ataGeometry && !Number.isInteger(geometry.cylinders))
          throw new Error('ATA image size is not divisible by the default 4x17 geometry');
        if (opts.ataGeometry && opts.profile === 'freedos-vga' &&
            (geometry.cylinders > 65535 || geometry.sectors > 63))
          throw new Error('ATA geometry exceeds the firmware CHS fields');
        machine.ata = new ExperimentalATA16(image, geometry, {
          onIRQ: active => machine.chips.pic2?.setIRQ(6, active ? 1 : 0),
          intersectorDelayCycles: 8192,
          immediateWriteDrq,
        });
        machine.attachDevice('ata', machine.ata);
        if (opts.ataGeometry && opts.profile === 'freedos-vga') setAtaDriveGeometry(machine.chips.rtc1, geometry);
        return;
      }
      const expected = machine.ata.geometry.cylinders * machine.ata.geometry.heads * machine.ata.geometry.sectors * 512;
      if (image.length !== expected) throw new Error(`ATA image is ${image.length} bytes; expected ${expected}`);
      machine.ata.image = new Uint8Array(image);
      machine.ata.masterWriteRevision = 0;
      machine.ata.reset();
    },
    attachFloppyImage,
    replaceFloppy(bytes, writeProtected = false) {
      requireIdleFloppy(floppyController());
      attachFloppyImage(bytes, writeProtected);
    },
    ejectFloppy() {
      const fdc = floppyController();
      requireIdleFloppy(fdc);
      if (fdc.drives[0].image) fdc.eject(0);
    },
    floppyWriteRevision() { return machine.chips.fdc1?.drives[0].writeRevision ?? 0; },
    floppyWritePending() {
      const fdc = machine.chips.fdc1;
      const transfer = fdc?.exec;
      return fdc?.phase === 'exec' && transfer?.drive === 0 &&
        (transfer.kind === 'write' || transfer.kind === 'format');
    },
    captureFloppy() {
      const fdc = machine.chips.fdc1;
      const image = fdc?.drives[0]?.image;
      if (!(image instanceof Uint8Array)) throw new Error('No floppy is mounted in drive A:');
      if (fdc.phase !== 'command' || fdc.cmdBuf.length || fdc.exec) {
        throw new Error('The floppy drive is busy. Wait for disk activity to finish, then try again.');
      }
      // JavaScript cannot run the guest between the idle check and this copy.
      return new Uint8Array(image);
    },
    sendScancode(scancode) { return machine.keyIn?.(scancode) ?? false; },
    keyIn(scancode) { return machine.keyIn?.(scancode) ?? false; },
    mouseIn(event, options) { return machine.mouseIn?.(event, options) ?? false; },
    video() { return machine.video?.() ?? null; },
  };
}
