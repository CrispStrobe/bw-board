import {MessageChannel, Worker} from 'node:worker_threads';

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
    thread.on('error', error => worker.dispatchEvent(Object.assign(new Event('error'), {error})));
    worker.postMessage = data => port1.postMessage(data);
    worker.terminate = () => { port1.close(); return thread.terminate(); };
    return worker;
}
