// SPDX-License-Identifier: MIT
import {createI80386Worker} from '../src/i80386-worker.js';
import {createI80386WorkerSession} from '../src/i80386-worker-session.js';
import {pcKeyBytes} from './keyboard.js';

const element = id => document.getElementById(id);
const form = element('media');
const screen = element('screen');
const surface = screen.getContext('2d');
const profile = element('profile');
const serialPanel = element('serial-panel');
const decoder = new TextDecoder('windows-1252');
const mediaLimits = {bios: 64 * 1024, 'vga-rom': 40 * 1024, floppy: 1440 * 1024, hdd: 64 * 1024 * 1024};

let owner;
let startedOnce = false;

function error(message = '') {
    element('error').textContent = message;
    element('error').hidden = !message;
}

function controls() {
    const booting = owner && !owner.session;
    const busy = !owner?.session || owner.busy;
    const running = owner?.session?.state().intent === 'running';
    element('boot').disabled = Boolean(booting || owner?.busy);
    element('media-fields').disabled = element('boot').disabled;
    element('run').disabled = busy || running;
    element('pause').disabled = busy || !running;
    element('reset').disabled = busy;
    element('save').disabled = busy || !owner?.floppy;
    const state = booting ? 'Starting…' : running ? 'Running' : owner ? 'Paused' :
        startedOnce ? 'Ready to boot' : 'Choose a BIOS ROM';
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

function update(active, state) {
    if (owner !== active) return;
    if (Object.hasOwn(state, 'frame')) applyFrame(state.frame);
    if (state.serial?.length || state.droppedSerialBytes) {
        if (serialPanel.hidden) {
            serialPanel.hidden = false;
            serialPanel.open = true;
        }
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

function schedule(active) {
    if (owner !== active || active.raf !== null || active.busy ||
        active.session.state().intent !== 'running') return;
    active.raf = requestAnimationFrame(async () => {
        active.raf = null;
        if (owner !== active || active.busy) return;
        try {
            flushReleases(active);
            await active.session.pump(undefined, {registers: false});
        } catch (failure) {
            if (owner === active) error(failure.message);
        } finally {
            if (owner === active) {
                controls();
                schedule(active);
            }
        }
    });
}

function close() {
    const previous = owner;
    owner = undefined;
    if (!previous) return;
    if (previous.raf !== null) cancelAnimationFrame(previous.raf);
    previous.controller.abort();
    previous.session?.close();
}

async function readMedia() {
    const media = {};
    for (const [slot, maximum] of Object.entries(mediaLimits)) {
        const input = form.elements.namedItem(slot);
        const file = input.disabled ? undefined : input.files[0];
        if (!file) continue;
        if (!file.size || file.size > maximum) {
            throw new Error(`${file.name} must be a non-empty image of at most ${maximum} bytes`);
        }
        media[slot] = new Uint8Array(await file.arrayBuffer());
    }
    if (!media.bios) throw new Error('Choose a BIOS ROM to boot');
    return media;
}

form.addEventListener('submit', async event => {
    event.preventDefault();
    if (element('boot').disabled) return;
    close();
    const active = {controller: new AbortController(), busy: false, held: new Set(), releases: [], serial: '', raf: null};
    owner = active;
    startedOnce = true;
    serialPanel.hidden = true;
    element('serial').textContent = '';
    applyFrame(null);
    error();
    controls();
    try {
        const media = await readMedia();
        if (owner !== active) return;
        const pc = await createI80386Worker({
            profile: profile.value === 'at' ? undefined : 'freedos-vga', media
        }, {signal: active.controller.signal});
        if (owner !== active) {
            pc.close();
            return;
        }
        active.floppy = Boolean(media.floppy);
        active.session = createI80386WorkerSession(pc, {onUpdate: state => update(active, state)});
        await active.session.resume();
        if (owner === active) schedule(active);
    } catch (failure) {
        if (owner === active) {
            close();
            error(failure.message);
        }
    } finally {
        controls();
    }
});

function configureProfile() {
    const show = profile.value === 'freedos-vga';
    element('vga-slot').hidden = !show;
    form.elements.namedItem('vga-rom').disabled = !show;
}
profile.addEventListener('change', configureProfile);
configureProfile();

function action(id, operation) {
    element(id).addEventListener('click', async () => {
        const active = owner;
        if (!active?.session || active.busy) return;
        active.busy = true;
        error();
        controls();
        try {
            await operation(active);
        } catch (failure) {
            if (owner === active) error(failure.message);
        } finally {
            if (owner === active) {
                active.busy = false;
                controls();
                schedule(active);
            }
        }
    });
}

action('run', ({session}) => session.resume());
action('pause', active => {
    releaseAll(active);
    return active.session.pause();
});
action('reset', async active => {
    active.held.clear();
    active.releases.length = 0;
    active.serial = '';
    serialPanel.hidden = true;
    element('serial').textContent = '';
    applyFrame(null);
    await active.session.reset();
    if (owner === active) {
        await active.session.snapshot();
        if (owner === active) await active.session.resume();
    }
});
action('save', async active => {
    releaseAll(active);
    await active.session.pause();
    const bytes = await active.session.captureFloppy();
    if (owner !== active) return;
    const url = URL.createObjectURL(new Blob([bytes], {type: 'application/octet-stream'}));
    const a = document.createElement('a');
    a.href = url;
    a.download = '386-floppy.img';
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
});

screen.addEventListener('pointerdown', () => screen.focus());
screen.addEventListener('keydown', event => {
    if (event.code === 'Escape' && event.shiftKey) {
        screen.blur();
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
screen.addEventListener('blur', () => releaseAll(owner));
window.addEventListener('blur', () => releaseAll(owner));
window.addEventListener('pagehide', () => {
    close();
    controls();
});

element('expand').addEventListener('click', event => {
    const expanded = element('screen-panel').classList.toggle('expanded');
    event.currentTarget.setAttribute('aria-pressed', String(expanded));
    event.currentTarget.textContent = expanded ? 'Exit full screen' : 'Full screen';
});
controls();
