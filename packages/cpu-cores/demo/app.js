// SPDX-License-Identifier: MIT

const program = document.querySelector('#program');
const execution = document.querySelector('#execution');
const inspect = document.querySelector('#inspect');
const cpuModel = document.querySelector('#cpu');
const romInput = document.querySelector('#rom');
const loadAddress = document.querySelector('#load-address');
const startAddress = document.querySelector('#start-address');
const peekAddress = document.querySelector('#peek-address');
const steps = document.querySelector('#steps');
const registers = document.querySelector('#registers');
const memory = document.querySelector('#memory');
const status = document.querySelector('#status');
const loadedProgram = document.querySelector('#loaded-program');
const errorMessage = document.querySelector('#error');
const programControls = document.querySelector('#program-controls');
const executionControls = document.querySelector('#execution-controls');
const inspectControls = document.querySelector('#inspect-controls');
const runButton = document.querySelector('#run');
const stepButton = document.querySelector('#step');

const demos = {
    w65c02: {bytes: [0xa9, 0x2a, 0x85, 0x10, 0xdb], address: 0x0010},
    nmos6502: {bytes: [0xa9, 0x2a, 0x85, 0x10, 0x4c, 0x04, 0x02], address: 0x0010},
    z80: {bytes: [0x3e, 0x2a, 0x32, 0x10, 0x40, 0x76], address: 0x4010}
};
const labels = {
    ready: 'Ready', 'step-limit': 'Paused', halted: 'Halted', waiting: 'Waiting', faulted: 'Faulted'
};

let worker;
let pending;
let nextId = 0;
let busy = false;
let current;

function canAdvance() {
    return current?.reason === 'ready' || current?.reason === 'step-limit';
}

function updateControls() {
    programControls.disabled = busy;
    executionControls.disabled = busy || !current;
    inspectControls.disabled = busy || !current;
    runButton.disabled = stepButton.disabled = busy || !canAdvance();
}

function hex(value, width = 4) {
    return '0x' + value.toString(16).toUpperCase().padStart(width, '0');
}

function address(text, label) {
    const input = text.trim();
    const value = Number(input);
    if (!/^(?:[0-9]+|0x[0-9a-f]+)$/i.test(input) || value > 0xffff) {
        throw new Error(`${label} must be an address from 0 to 65535`);
    }
    return value;
}

function request(command, options = {}, transfer = []) {
    if (!worker) {
        worker = new Worker(new URL('../worker.js', import.meta.url), {type: 'module'});
        worker.onmessage = ({data}) => {
            if (data.id !== pending?.id) return;
            const {resolve, reject} = pending;
            pending = undefined;
            if (data.ok) resolve(data.result);
            else reject(new Error(data.error));
        };
        worker.onerror = event => {
            const failedRequest = pending;
            pending = undefined;
            worker.terminate();
            worker = undefined;
            current = undefined;
            loadedProgram.textContent = 'No ROM loaded';
            registers.replaceChildren();
            memory.textContent = '—';
            status.textContent = 'Worker error';
            updateControls();
            failedRequest?.reject(new Error(event.message || 'The CPU Worker could not run'));
        };
    }
    const id = ++nextId;
    return new Promise((resolve, reject) => {
        worker.postMessage({id, command, ...options}, transfer);
        pending = {id, resolve, reject};
    });
}

function render(result) {
    current = result;
    status.textContent = labels[result.reason];
    const fields = Object.entries(result.registers).map(([name, value]) => [name, hex(value)]);
    fields.push(['cycles', String(result.cycles)]);
    registers.replaceChildren(...fields.map(([name, value]) => {
        const cell = document.createElement('div');
        const label = document.createElement('dt');
        const data = document.createElement('dd');
        label.textContent = name;
        data.textContent = value;
        data.dataset.register = name;
        cell.append(label, data);
        return cell;
    }));
    const [byte] = result.memory;
    memory.textContent = byte ? `${hex(byte.address)} = ${hex(byte.value, 2)}` : '—';
}

async function perform(operation) {
    if (busy) return;
    busy = true;
    errorMessage.hidden = true;
    updateControls();
    try {
        render(await operation());
    } catch (error) {
        errorMessage.textContent = error.message;
        errorMessage.hidden = false;
        if (!current) status.textContent = 'No ROM loaded';
    } finally {
        busy = false;
        updateControls();
    }
}

async function load(cpu, rom, load, start, peek, name) {
    const result = await request('load', {
        cpu, rom, loadAddress: load, startAddress: start, peek: [peek]
    }, [rom.buffer]);
    loadedProgram.textContent = `${cpuModel.selectedOptions[0].textContent} · ${name}`;
    return result;
}

function loadDemo() {
    return perform(async () => {
        const {bytes, address: inspectAt} = demos[cpuModel.value];
        const result = await load(cpuModel.value, Uint8Array.from(bytes), 0x0200, 0x0200, inspectAt, 'Demo');
        loadAddress.value = '0x0200';
        startAddress.value = '';
        peekAddress.value = hex(inspectAt);
        return result;
    });
}

function peek() {
    return [address(peekAddress.value, 'Memory address')];
}

function advance(count) {
    if (!canAdvance()) return;
    return perform(async () => {
        const addresses = peek();
        try {
            return await request('run', {steps: count, peek: addresses});
        } catch (error) {
            if (worker && current) render(await request('snapshot', {peek: addresses}));
            throw error;
        }
    });
}

program.addEventListener('submit', event => {
    event.preventDefault();
    perform(async () => {
        const file = romInput.files[0];
        const loadAt = address(loadAddress.value, 'Load address');
        const startAt = startAddress.value.trim() ? address(startAddress.value, 'Entry address') : loadAt;
        const [inspectAt] = peek();
        if (!file || file.size === 0) throw new Error('Choose a non-empty ROM file');
        if (file.size > 0x10000 - loadAt) throw new Error('ROM exceeds memory at the selected load address');
        return load(cpuModel.value, new Uint8Array(await file.arrayBuffer()), loadAt, startAt, inspectAt, file.name);
    });
});
document.querySelector('#demo').addEventListener('click', loadDemo);
execution.addEventListener('submit', event => {
    event.preventDefault();
    advance(steps.valueAsNumber);
});
stepButton.addEventListener('click', () => advance(1));
document.querySelector('#reset').addEventListener('click', () => perform(() => request('reset', {peek: peek()})));
inspect.addEventListener('submit', event => {
    event.preventDefault();
    perform(() => request('snapshot', {peek: peek()}));
});

loadDemo();
