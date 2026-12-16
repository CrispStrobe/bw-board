/** Own a functional 386 PC in a module worker. Await each command before sending the next. */
export async function createI80386Worker(options = {}, {worker, signal} = {}) {
    signal?.throwIfAborted();
    worker ??= new Worker(new URL('./i80386-worker-entry.js', import.meta.url), {type: 'module'});
    let pending = null, closed = false, id = 0;

    function receive({data}) {
        if (pending?.id !== data.id) return;
        const {resolve, reject} = pending;
        pending = null;
        if (data.error !== undefined) reject(new Error(data.error));
        else resolve(data.result);
    }

    function close(error = new Error('386 worker closed')) {
        if (closed) return;
        closed = true;
        pending?.reject(error);
        pending = null;
        worker.removeEventListener('message', receive);
        worker.removeEventListener('error', fail);
        worker.removeEventListener('messageerror', fail);
        signal?.removeEventListener('abort', abort);
        worker.terminate();
    }

    function abort() { close(signal.reason); }

    function fail(event) {
        close(event.error ?? new Error(event.message ?? '386 worker failed'));
    }

    function request(command, args) {
        if (closed) return Promise.reject(new Error('386 worker closed'));
        if (pending) return Promise.reject(new Error('386 worker command already in flight'));
        return new Promise((resolve, reject) => {
            pending = {id: ++id, resolve, reject};
            try {
                worker.postMessage({id, command, args});
            } catch (error) {
                pending = null;
                reject(error);
            }
        });
    }

    worker.addEventListener('message', receive);
    worker.addEventListener('error', fail);
    worker.addEventListener('messageerror', fail);
    signal?.addEventListener('abort', abort, {once: true});
    let inputCapabilities;
    try {
        inputCapabilities = await request('init', options);
        signal?.throwIfAborted();
    } catch (error) {
        close();
        throw error;
    }
    return {
        inputCapabilities: Object.freeze(inputCapabilities),
        resume: () => request('resume'),
        pause: () => request('pause'),
        reset: () => request('reset'),
        advance: (budgetNs, {video = true, registers = true, inputs} = {}) =>
            request('advance', {budgetNs, video, registers, inputs}),
        snapshot: ({video = true} = {}) => request('snapshot', {video}),
        keyIn: byte => request('key', {byte}),
        mouseIn: ({dx, dy, buttons}, {reportBusy = false} = {}) =>
            request('mouse', {kind: 'mouse', dx, dy, buttons, reportBusy}),
        snapshotAtaMaster: () => request('snapshotAtaMaster'),
        ejectFloppy: () => request('ejectFloppy'),
        replaceFloppy: (bytes, {writeProtected = false} = {}) => request('replaceFloppy', {bytes, writeProtected}),
        captureFloppy: () => request('captureFloppy'),
        stepInstruction: ({video = true} = {}) => request('stepInstruction', {video}),
        sendSerial: byte => request('serial', {byte}),
        readMemory: (address, length) => request('readMemory', {address, length}),
        setBreakpoint: spec => request('setBreakpoint', spec),
        clearBreakpoint: id => request('clearBreakpoint', {id}),
        close: () => close()
    };
}
