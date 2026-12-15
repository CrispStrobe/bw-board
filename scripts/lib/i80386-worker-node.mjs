import {MessageChannel, Worker} from 'node:worker_threads';
import {createI80386Worker} from '../../src/i80386-worker.js';

export function createNodeI80386Worker() {
    const runtime = new URL('../../src/i80386-worker-runtime.js', import.meta.url);
    const {port1, port2} = new MessageChannel();
    const code = `
        import {workerData} from 'node:worker_threads';
        import {attachI80386Worker} from '${runtime}';
        attachI80386Worker(workerData);
    `;
    const thread = new Worker(new URL('data:text/javascript,' + encodeURIComponent(code)), {
        workerData: port2,
        transferList: [port2]
    });
    const worker = new EventTarget();
    port1.on('message', data => worker.dispatchEvent(new MessageEvent('message', {data})));
    const reportError = error => worker.dispatchEvent(Object.assign(new Event('error'), {error}));
    port1.on('messageerror', reportError);
    thread.on('error', reportError);
    thread.on('exit', code => reportError(new Error(`386 worker exited (${code})`)));
    worker.postMessage = data => port1.postMessage(data);
    worker.terminate = () => { port1.close(); return thread.terminate(); };
    return worker;
}

export async function createNodePc(options, {signal} = {}) {
    signal?.throwIfAborted();
    return createI80386Worker(options, {worker: createNodeI80386Worker(), signal});
}
