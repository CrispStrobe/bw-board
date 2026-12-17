// SPDX-License-Identifier: MIT
import {resolveAtaLayout} from '../src/i80386-ata-layout.js';
import {createI80386DemoRom} from '../src/i80386-demo-rom.js';
import {createI80386Worker} from '../src/i80386-worker.js';
import {createI80386WorkerSession, i80386PacedFrameBudget, I80386_MAX_FRAME_NS} from '../src/i80386-worker-session.js';
import {maxPcTextLength, pcKeyBytes, pcKeyTap, pcTextBytes} from './keyboard.js';
import {createPcPointer} from './pointer.js';

const element = id => document.getElementById(id);
const form = element('media');
const screenPanel = element('screen-panel');
const expand = element('expand');
const screen = element('screen');
const surface = screen.getContext('2d');
const profile = element('profile');
const speed = element('speed');
const executionPanel = element('execution-panel');
const executionStats = element('execution-stats');
const number = new Intl.NumberFormat();
const serialPanel = element('serial-panel');
const discardFloppyWrites = element('discard-floppy-writes');
const discardAtaWrites = element('discard-hdd-writes');
const newFloppyFiles = element('new-floppy-files');
const swapFloppyProtect = element('swap-floppy-protect');
const swapFloppyFile = element('swap-floppy-file');
const typingInput = element('typing-input');
typingInput.maxLength = maxPcTextLength;
const decoder = new TextDecoder('windows-1252');
const mediaLimits = {bios: 64 * 1024, 'vga-rom': 40 * 1024, floppy: 1440 * 1024, hdd: 64 * 1024 * 1024};

let floppyFiles = null;
let owner;
let pendingBoot;
let startedOnce = false;

function error(message = '') {
    element('error').textContent = message;
    element('error').hidden = !message;
}

function hasUnsavedFloppyWrites(active) {
    return Boolean(active?.floppy && (active.floppyWritePending || active.floppyRevision !== active.savedFloppyRevision));
}

function requireFloppyDiscardAllowed(active, {pendingOnly = false} = {}) {
    if (!hasUnsavedFloppyWrites(active) || discardFloppyWrites.checked) return;
    if (active.floppyWritePending) {
        throw new Error('The floppy has a write in progress. Resume to finish it or allow the writes to be discarded.');
    }
    if (pendingOnly) return;
    throw new Error('The floppy has unsaved writes. Save floppy or allow the writes to be discarded.');
}

function hasUnsavedAtaWrites(active) {
    return Boolean(active?.hdd && (active.ataWritePending || active.ataRevision !== active.savedAtaRevision));
}

function requireAtaDiscardAllowed(active, {pendingOnly = false} = {}) {
    if (!hasUnsavedAtaWrites(active) || discardAtaWrites.checked) return;
    if (active.ataWritePending) {
        throw new Error('The hard disk has a write in progress. Resume to finish it or allow the writes to be discarded.');
    }
    if (pendingOnly) return;
    throw new Error('The hard disk has unsaved writes. Save hard disk or allow the writes to be discarded.');
}

function controls() {
    const booting = Boolean(pendingBoot);
    const busy = booting || !owner?.session || owner.busy;
    const running = owner?.session?.state().intent === 'running';
    if (owner && !running) owner.lastFrameAt = null;
    element('boot').disabled = Boolean(booting || owner?.busy);
    element('media-fields').disabled = element('boot').disabled;
    element('demo').disabled = element('boot').disabled;
    element('cancel-boot').hidden = !booting;
    element('cancel-boot').disabled = !booting || pendingBoot.rollingBack;
    element('run').disabled = busy || running;
    element('pause').disabled = busy || !running;
    element('reset').disabled = busy;
    element('floppy-panel').hidden = !owner?.session;
    swapFloppyFile.disabled = busy;
    swapFloppyProtect.disabled = busy;
    element('mount-floppy').disabled = busy || !swapFloppyFile.files.length;
    element('eject-floppy').disabled = busy || !owner?.floppy;
    element('browse-floppy-files').disabled = busy || !owner?.floppy;
    newFloppyFiles.disabled = busy;
    element('blank-floppy-size').disabled = busy;
    element('create-floppy').disabled = busy;
    const floppy = owner?.floppy;
    const unsaved = hasUnsavedFloppyWrites(owner);
    element('floppy-write-guard').hidden = !unsaved;
    discardFloppyWrites.disabled = busy || !unsaved;
    const floppyWriteStatus = owner?.floppyWritePending ? ' · write in progress' : unsaved ? ' · unsaved writes' : '';
    const floppyStatus = floppy
        ? `Mounted ${floppy.name}${floppy.writeProtected ? ' (write-protected)' : ''}${floppyWriteStatus}`
        : 'Drive A: empty';
    if (element('floppy-status').textContent !== floppyStatus) element('floppy-status').textContent = floppyStatus;
    element('save').disabled = busy || !owner?.floppy;
    element('save-hdd').disabled = busy || !owner?.hdd;
    const ataUnsaved = hasUnsavedAtaWrites(owner);
    element('hdd-write-guard').hidden = !ataUnsaved;
    discardAtaWrites.disabled = busy || !ataUnsaved;
    serialPanel.hidden = !owner?.session;
    element('mouse-hint').hidden = !owner?.session?.inputCapabilities.mouse;
    const typing = Boolean(owner?.session?.inputCapabilities.keyboard);
    element('typing-panel').hidden = !typing;
    element('typing-controls').disabled = !typing || !running || busy;
    const queued = Boolean(owner?.serialInput);
    element('serial-send').disabled = busy || queued;
    element('serial-discard').disabled = busy || !queued;
    const serialStatus = queued ? (running ? 'Sending…' : 'Queued while paused') : '';
    if (element('serial-status').textContent !== serialStatus) element('serial-status').textContent = serialStatus;
    const bootStatus = pendingBoot?.rollingBack ? 'Ending startup…' : 'Starting…';
    const state = booting ? bootStatus : running ? (owner.demo ? 'Demo running' : 'Running') : owner ? 'Paused' :
        startedOnce ? 'Ready to boot' : 'Choose a BIOS ROM or run the demo';
    if (element('status').textContent !== state) element('status').textContent = state;
}

function applyFrame(frame) {
    if (!frame?.rgba) {
        surface.clearRect(0, 0, screen.width, screen.height);
        return;
    }
    if (screen.width !== frame.width) screen.width = frame.width;
    if (screen.height !== frame.height) screen.height = frame.height;
    surface.putImageData(new ImageData(frame.rgba, frame.width, frame.height), 0, 0);
}

function showExecution(active, force = false) {
    if (!executionPanel.open || !active?.execution) return;
    const now = performance.now();
    if (!force && now < (active.nextExecutionUpdate ?? 0)) return;
    active.nextExecutionUpdate = now + 250;
    const {backend, wasmSteps, wasmBatches} = active.execution;
    const text = backend === 'interpreter' ? 'Interpreter' :
        `WASM blocks · ${number.format(wasmSteps)} steps in ${number.format(wasmBatches)} batches`;
    if (executionStats.textContent !== text) executionStats.textContent = text;
}

executionPanel.addEventListener('toggle', () => showExecution(owner, true));

function update(active, state) {
    if (owner !== active) return;
    if (state.execution) {
        const previousSteps = active.execution?.wasmSteps ?? 0;
        active.execution = state.execution;
        executionPanel.hidden = false;
        showExecution(active, state.status === 'halted' || state.execution.wasmSteps < previousSteps);
    }
    if (state.floppyWriteRevision !== undefined &&
        (state.floppyWriteRevision !== active.floppyRevision || state.floppyWritePending !== active.floppyWritePending)) {
        active.floppyRevision = state.floppyWriteRevision;
        active.floppyWritePending = state.floppyWritePending;
        discardFloppyWrites.checked = false;
    }
    if (state.ataMasterWriteRevision !== undefined &&
        (state.ataMasterWriteRevision !== active.ataRevision || state.ataWritePending !== active.ataWritePending)) {
        active.ataRevision = state.ataMasterWriteRevision;
        active.ataWritePending = state.ataWritePending;
        discardAtaWrites.checked = false;
    }
    if (Object.hasOwn(state, 'frame')) applyFrame(state.frame);
    if (state.serial?.length || state.droppedSerialBytes) {
        if (!active.serial) serialPanel.open = true;
        active.serial = (active.serial + decoder.decode(state.serial) +
            (state.droppedSerialBytes ? `\n[${state.droppedSerialBytes} serial bytes dropped]\n` : '')).slice(-8192);
        element('serial').textContent = active.serial.replace(/\r\n?/g, '\n');
    }
    controls();
}

function flushReleases(active) {
    while (active.releases.length && active.session.keySequence(active.releases[0])) active.releases.shift();
}

function releaseAll(active) {
    if (!active?.session) return;
    for (const code of active.held) active.releases.push(pcKeyBytes(code, true));
    active.held.clear();
    flushReleases(active);
}

function canDriveGuest(active) {
    return owner === active && !active.busy && active.session.state().intent === 'running';
}

function schedule(active) {
    if (active.raf !== null || !canDriveGuest(active)) return;
    active.lastFrameAt ??= performance.now();
    active.raf = requestAnimationFrame(async time => {
        try {
            if (!canDriveGuest(active)) return;
            flushReleases(active);
            const pending = active.serialInput;
            if (pending && await active.session.sendSerial(pending.bytes[pending.offset])) {
                pending.offset++;
                if (active.serialInput === pending && pending.offset === pending.bytes.length) active.serialInput = null;
            }
            if (canDriveGuest(active) && active.session.inputCapabilities.mouse) {
                await active.pointer.flush(active.session.sendMouse);
            }
            if (canDriveGuest(active)) {
                const elapsedMs = time - (active.lastFrameAt ?? time);
                active.lastFrameAt = time;
                const budget = i80386PacedFrameBudget(elapsedMs, Number(speed.value));
                await active.session.pump(budget, {registers: false});
            }
        } catch (failure) {
            if (owner === active) {
                active.serialInput = null;
                error(failure.message);
            }
        } finally {
            active.raf = null;
            if (owner === active) {
                controls();
                schedule(active);
            }
        }
    });
}

function disposeGuest(active) {
    if (!active) return;
    if (active.raf !== null) cancelAnimationFrame(active.raf);
    active.controller.abort();
    active.session?.close();
}

function clearGuestDisplay() {
    discardFloppyWrites.checked = false;
    discardAtaWrites.checked = false;
    showFloppyFiles(null);
    newFloppyFiles.value = '';
    swapFloppyFile.value = '';
    swapFloppyProtect.checked = false;
    executionPanel.open = false;
    executionPanel.hidden = true;
    executionStats.textContent = '';
    element('floppy-panel').open = false;
    serialPanel.open = false;
    element('serial-input').value = '';
    typingInput.value = '';
    element('serial').textContent = '';
    applyFrame(null);
}

function close() {
    const previous = owner;
    const candidate = pendingBoot?.guest;
    owner = undefined;
    pendingBoot = undefined;
    disposeGuest(candidate);
    disposeGuest(previous);
    clearGuestDisplay();
}

function readAbortableBuffer(file, signal) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        const abortRead = () => reader.abort();
        signal.addEventListener('abort', abortRead, {once: true});
        reader.addEventListener('loadend', () => {
            signal.removeEventListener('abort', abortRead);
            if (signal.aborted) reject(signal.reason);
            else if (reader.error) reject(reader.error);
            else resolve(reader.result);
        }, {once: true});
        try {
            reader.readAsArrayBuffer(file);
        } catch (failure) {
            signal.removeEventListener('abort', abortRead);
            reject(failure);
        }
    });
}

async function readLocalFile(file, maximum, {allowEmpty = false, signal} = {}) {
    if ((!allowEmpty && !file.size) || file.size > maximum) {
        const description = allowEmpty ? 'a file' : 'a non-empty image';
        throw new Error(`${file.name} must be ${description} of at most ${maximum} bytes`);
    }
    const buffer = signal ? await readAbortableBuffer(file, signal) : await file.arrayBuffer();
    return new Uint8Array(buffer);
}

async function readMedia(files, signal) {
    const media = {};
    for (const [slot, file] of Object.entries(files)) {
        media[slot] = await readLocalFile(file, mediaLimits[slot], {signal});
    }
    if (!media.bios) throw new Error('Choose a BIOS ROM to boot');
    return media;
}

async function rollbackBoot(attempt, message = '') {
    if (pendingBoot !== attempt || attempt.rollingBack) return;
    attempt.rollingBack = true;
    disposeGuest(attempt.guest);
    controls();
    const previous = owner;
    if (attempt.wasRunning) {
        try {
            await previous.session.resume();
        } catch (failure) {
            message = [message, `The previous PC could not resume: ${failure.message}`].filter(Boolean).join(' ');
        }
    }
    if (pendingBoot !== attempt) return;
    pendingBoot = undefined;
    if (previous) previous.busy = false;
    error(message);
    controls();
    if (previous?.session) schedule(previous);
}

async function boot(demo = false) {
    if (element('boot').disabled) return;
    const previous = owner;
    const wasRunning = previous?.session.state().intent === 'running';
    const files = {};
    if (!demo) {
        for (const slot of Object.keys(mediaLimits)) {
            const input = form.elements.namedItem(slot);
            if (!input.disabled && input.files[0]) files[slot] = input.files[0];
        }
    }
    const nativeBlocks = element('execution').value === 'wasm';
    const layout = element('ata-layout').value.trim();
    const writeProtected = Boolean(files.floppy && element('boot-floppy-protect').checked);
    const vgaProfile = !demo && profile.value === 'freedos-vga';
    const bootOrder = vgaProfile ? element('boot-order').value : undefined;
    const active = {
        controller: new AbortController(), demo, busy: false, held: new Set(), releases: [],
        pointer: createPcPointer(), serial: '', raf: null, lastFrameAt: null, floppyRevision: 0, savedFloppyRevision: 0,
        floppyWritePending: false, ataRevision: 0, savedAtaRevision: 0, ataWritePending: false
    };
    const attempt = {guest: active, wasRunning, rollingBack: false};
    const isCurrentBoot = () => pendingBoot === attempt && !attempt.rollingBack;
    pendingBoot = attempt;
    startedOnce = true;
    if (previous) previous.busy = true;
    error();
    controls();

    let initial;
    try {
        if (previous) {
            releaseAll(previous);
            previous.pointer.release(true);
            await previous.session.pause();
            if (!isCurrentBoot()) return;
            requireFloppyDiscardAllowed(previous);
            requireAtaDiscardAllowed(previous);
        }
        const media = demo ? {bios: createI80386DemoRom()} : await readMedia(files, active.controller.signal);
        if (!isCurrentBoot()) return;
        const ataGeometry = media.hdd
            ? resolveAtaLayout(layout, media.hdd.length, files.hdd.name) : undefined;
        const pc = await createI80386Worker({
            profile: vgaProfile ? 'freedos-vga' : undefined,
            bootOrder, nativeBlocks,
            media, ataGeometry, floppyWriteProtected: writeProtected
        }, {signal: active.controller.signal});
        if (!isCurrentBoot()) {
            pc.close();
            return;
        }
        active.floppy = files.floppy ? {name: files.floppy.name, writeProtected} : null;
        active.hdd = Boolean(media.hdd);
        active.ataGeometry = ataGeometry;
        active.session = createI80386WorkerSession(pc, {
            onUpdate: state => update(active, state), maxFrameNs: I80386_MAX_FRAME_NS
        });
        initial = await active.session.resume();
        if (!isCurrentBoot()) return;
        if (!initial) throw new Error('The new PC closed while starting.');
    } catch (failure) {
        await rollbackBoot(attempt, failure.message);
        return;
    }

    pendingBoot = undefined;
    owner = active;
    disposeGuest(previous);
    clearGuestDisplay();
    update(active, initial);
    schedule(active);
}

form.addEventListener('submit', event => {
    event.preventDefault();
    void boot();
});
element('demo').addEventListener('click', () => void boot(true));
element('cancel-boot').addEventListener('click', () => {
    if (pendingBoot) void rollbackBoot(pendingBoot);
});

function configureProfile() {
    const show = profile.value === 'freedos-vga';
    element('vga-slot').hidden = !show;
    form.elements.namedItem('vga-rom').disabled = !show;
    element('boot-order-slot').hidden = !show;
    element('boot-order').disabled = !show;
}
profile.addEventListener('change', configureProfile);
form.elements.namedItem('hdd').addEventListener('change', event => {
    element('ata-layout-slot').hidden = !event.currentTarget.files.length;
});
configureProfile();

async function performAction(operation) {
    const active = owner;
    if (!active?.session || active.busy) return;
    active.busy = true;
    error();
    controls();
    try {
        return await operation(active);
    } catch (failure) {
        if (owner === active) error(failure.message);
    } finally {
        if (owner === active) {
            active.busy = false;
            controls();
            schedule(active);
        }
    }
}

function action(id, operation) {
    element(id).addEventListener('click', () => void performAction(operation));
}

action('run', ({session}) => session.resume());
action('pause', active => {
    releaseAll(active);
    active.pointer.release(true);
    return active.session.pause();
});
action('reset', async active => {
    // Let any in-flight guest slice finish before checking whether reset would cancel a write.
    await active.session.snapshot({video: false});
    if (owner !== active) return;
    requireFloppyDiscardAllowed(active, {pendingOnly: true});
    requireAtaDiscardAllowed(active, {pendingOnly: true});
    active.held.clear();
    active.releases.length = 0;
    active.pointer = createPcPointer();
    active.serial = '';
    active.serialInput = null;
    element('serial-input').value = '';
    typingInput.value = '';
    element('serial').textContent = '';
    applyFrame(null);
    showFloppyFiles(null);
    await active.session.reset();
    if (owner === active) {
        await active.session.snapshot();
        if (owner === active) await active.session.resume();
    }
});
async function saveDisk(active, capture, filename) {
    const {session} = active;
    const wasRunning = session.state().intent === 'running';
    releaseAll(active);
    active.pointer.release(true);
    await session.pause();
    if (owner !== active) return false;
    try {
        const bytes = await capture(session);
        if (owner !== active) return false;
        downloadFile(bytes, filename);
        return true;
    } catch (failure) {
        if (owner === active && wasRunning) {
            try {
                await session.resume();
            } catch (resumeFailure) {
                throw new Error(`${failure.message} The PC could not resume: ${resumeFailure.message}`, {cause: failure});
            }
        }
        throw failure;
    }
}

function downloadFile(bytes, filename) {
    const url = URL.createObjectURL(new Blob([bytes], {type: 'application/octet-stream'}));
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function withPausedGuest(active, operation) {
    if (owner !== active) return;
    const {session} = active;
    const wasRunning = session.state().intent === 'running';
    releaseAll(active);
    active.pointer.release(true);
    await session.pause();
    try {
        if (owner === active) return await operation(session);
    } finally {
        if (owner === active && wasRunning) await session.resume();
    }
}

async function changeFloppy(active, bytes, floppy = null) {
    return withPausedGuest(active, async session => {
        requireFloppyDiscardAllowed(active);
        if (bytes) await session.replaceFloppy(bytes, {writeProtected: floppy.writeProtected});
        else await session.ejectFloppy();
        if (owner !== active) return;
        active.floppy = floppy;
        active.floppyRevision = 0;
        active.savedFloppyRevision = 0;
        discardFloppyWrites.checked = false;
        showFloppyFiles(null);
        if (floppy) {
            swapFloppyFile.value = '';
            swapFloppyProtect.checked = false;
        }
        return true;
    });
}

function showFloppyFiles(files) {
    floppyFiles = files;
    const select = element('floppy-file-list');
    select.replaceChildren();
    if (files?.length) {
        const options = document.createDocumentFragment();
        for (const {name, bytes} of files) options.append(new Option(`${name} (${bytes.length} bytes)`));
        select.append(options);
    } else if (files) {
        select.add(new Option('No files in the root directory'));
    }
    select.disabled = !files?.length;
    element('download-floppy-file').disabled = select.disabled;
    element('floppy-files').hidden = !files;
}

element('download-floppy-file').addEventListener('click', () => {
    const file = floppyFiles?.[element('floppy-file-list').selectedIndex];
    if (file) downloadFile(file.bytes, file.name);
});

action('browse-floppy-files', async active => {
    showFloppyFiles(null);
    const {readI80386FloppyFiles} = await import('../src/i80386-blank-floppy.js');
    const image = await withPausedGuest(active, session => session.captureFloppy());
    if (owner === active && image) showFloppyFiles(readI80386FloppyFiles(image));
});

swapFloppyFile.addEventListener('change', controls);
action('mount-floppy', async active => {
    const file = swapFloppyFile.files[0];
    if (!file) return;
    const writeProtected = swapFloppyProtect.checked;
    const bytes = await readLocalFile(file, mediaLimits.floppy);
    await changeFloppy(active, bytes, {name: file.name, writeProtected});
});
action('create-floppy', async active => {
    const size = Number(element('blank-floppy-size').value);
    const writeProtected = swapFloppyProtect.checked;
    const files = Array.from(newFloppyFiles.files);
    const {createI80386FloppyFromFiles} = await import('../src/i80386-blank-floppy.js');
    const bytes = await createI80386FloppyFromFiles(size, files, async (file, maximum) => ({
        name: file.name,
        bytes: await readLocalFile(file, maximum, {allowEmpty: true})
    }));
    const name = `${files.length ? 'files' : 'blank'}-${size}.img`;
    if (await changeFloppy(active, bytes, {name, writeProtected})) newFloppyFiles.value = '';
});
action('eject-floppy', active => changeFloppy(active));

action('save', async active => {
    discardFloppyWrites.checked = false;
    if (await saveDisk(active, session => session.captureFloppy(), '386-floppy.img')) {
        active.savedFloppyRevision = active.floppyRevision;
    }
});
action('save-hdd', async active => {
    discardAtaWrites.checked = false;
    const filename = active.ataGeometry
        ? `386-hard-disk-${active.ataGeometry.heads}x${active.ataGeometry.sectors}.img`
        : '386-hard-disk.img';
    const saved = await saveDisk(active, async session => {
        const snapshot = await session.snapshotAtaMaster();
        if (snapshot?.refused) {
            const {code, reason} = snapshot.refused;
            throw new Error(code === 'snapshot-ata-busy' ? 'Let the guest finish disk I/O, then try again. Resume the PC if it is paused.' : reason);
        }
        return snapshot?.bytes;
    }, filename);
    if (saved) active.savedAtaRevision = active.ataRevision;
});

function queueTypedKeys(bytes) {
    if (element('typing-controls').disabled) return false;
    releaseAll(owner);
    if (owner.releases.length || !owner.session.keySequence(bytes)) {
        error('The keyboard queue is busy. Try again after the guest catches up.');
        return false;
    }
    error();
    return true;
}

element('typing-form').addEventListener('submit', event => {
    event.preventDefault();
    if (element('typing-controls').disabled) return;
    const bytes = pcTextBytes(typingInput.value, event.submitter?.value === 'enter');
    if (!bytes) {
        error(`Enter up to ${maxPcTextLength} printable ASCII characters`);
        return;
    }
    if (bytes.length && queueTypedKeys(bytes)) typingInput.value = '';
});

element('typing-controls').querySelectorAll('[data-pc-key]').forEach(button => {
    button.addEventListener('click', () => queueTypedKeys(pcKeyTap(button.dataset.pcKey)));
});

element('serial-form').addEventListener('submit', event => {
    event.preventDefault();
    if (element('serial-send').disabled) return;
    const input = element('serial-input');
    if (!/^[ -~]{0,128}$/.test(input.value)) {
        error('Enter up to 128 printable ASCII characters');
        return;
    }
    error();
    owner.serialInput = {bytes: new TextEncoder().encode(input.value + '\r'), offset: 0};
    input.value = '';
    controls();
});

element('serial-discard').addEventListener('click', () => {
    if (!owner?.serialInput) return;
    owner.serialInput = null;
    controls();
});

function pointerIsActive() {
    return owner?.session?.inputCapabilities.mouse && canDriveGuest(owner);
}

function trackPointer(event) {
    if (event.pointerType === 'mouse' && pointerIsActive()) {
        owner.pointer.sample(event.clientX, event.clientY, event.buttons);
    }
}

screen.addEventListener('pointerdown', event => {
    screen.focus();
    trackPointer(event);
    if (event.isTrusted && event.pointerType === 'mouse' && pointerIsActive()) {
        screen.setPointerCapture(event.pointerId);
        event.preventDefault();
    }
});
screen.addEventListener('pointermove', trackPointer);
screen.addEventListener('pointerup', trackPointer);
for (const type of ['pointerleave', 'pointercancel']) {
    screen.addEventListener(type, event => {
        if (event.pointerType === 'mouse') owner?.pointer.release();
    });
}
screen.addEventListener('lostpointercapture', event => {
    // A normal pointerup has already recorded the release and the last position.
    if (event.pointerType === 'mouse' && (event.buttons & 7)) owner?.pointer.release();
});
screen.addEventListener('contextmenu', event => {
    if (pointerIsActive()) event.preventDefault();
});
screen.addEventListener('keydown', event => {
    if (event.code === 'Escape' && event.shiftKey) {
        if (screenPanel.classList.contains('expanded')) {
            expand.focus({preventScroll: true});
        } else {
            screen.blur();
        }
        event.preventDefault();
        return;
    }
    const active = owner;
    if (active?.session?.state().intent !== 'running' || event.metaKey) return;
    const bytes = pcKeyBytes(event.code);
    if (!bytes) return;
    event.preventDefault();
    flushReleases(active);
    if (!active.releases.length && active.session.keySequence(bytes)) active.held.add(event.code);
});
screen.addEventListener('keyup', event => {
    const active = owner;
    if (!active?.held.delete(event.code)) return;
    event.preventDefault();
    active.releases.push(pcKeyBytes(event.code, true));
    flushReleases(active);
});
function blurScreen() {
    releaseAll(owner);
    owner?.pointer.release(true);
}
screen.addEventListener('blur', blurScreen);
window.addEventListener('blur', blurScreen);
window.addEventListener('pagehide', () => {
    close();
    controls();
});

function setScreenExpanded(expanded) {
    screenPanel.classList.toggle('expanded', expanded);
    document.documentElement.classList.toggle('pc-fullscreen', expanded);
    for (const section of screenPanel.parentElement.children) {
        if (section !== screenPanel) section.inert = expanded;
    }
    expand.setAttribute('aria-pressed', String(expanded));
    expand.textContent = expanded ? 'Exit full screen' : 'Full screen';
    const focusTarget = expanded ? screen : expand;
    focusTarget.focus({preventScroll: true});
}

expand.addEventListener('click', () => setScreenExpanded(!screenPanel.classList.contains('expanded')));
expand.addEventListener('keydown', event => {
    if (event.code === 'Escape' && screenPanel.classList.contains('expanded')) {
        event.preventDefault();
        setScreenExpanded(false);
    }
});
controls();
