// SPDX-License-Identifier: MIT
import {createRawCpuSession} from './raw-session.js';

const maxStepsPerRequest = 100_000;
let session;

function handle(request) {
    const {command, peek} = request ?? {};
    if (command === 'load') {
        const next = createRawCpuSession(request);
        const result = next.snapshot(peek);
        session = next;
        return result;
    }
    if (!session) throw new Error('Load a ROM first');
    switch (command) {
    case 'run':
        if (request.steps > maxStepsPerRequest) throw new Error(`Run requests allow at most ${maxStepsPerRequest} steps`);
        return session.run(request.steps, peek);
    case 'snapshot':
        return session.snapshot(peek);
    case 'reset':
        return session.reset(peek);
    default:
        throw new Error('Unknown CPU worker command');
    }
}

globalThis.addEventListener('message', ({data}) => {
    const id = data?.id;
    try {
        globalThis.postMessage({id, ok: true, result: handle(data)});
    } catch (error) {
        globalThis.postMessage({id, ok: false, error: error.message});
    }
});
