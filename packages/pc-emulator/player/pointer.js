// SPDX-License-Identifier: MIT

const limit = 16;
const clamp = value => Math.max(-255, Math.min(255, value));

export function createPcPointer() {
    const queue = [];
    let lastPoint;
    let buttons = 0;
    let sentButtons = 0;
    let inputRevision = 0;

    function record(dx, dy, nextButtons) {
        if (dx === 0 && dy === 0 && buttons === nextButtons) return;
        buttons = nextButtons;
        const tail = queue.at(-1);
        if (tail?.buttons === buttons) {
            tail.dx = clamp(tail.dx + dx);
            tail.dy = clamp(tail.dy + dy);
        } else {
            if (queue.length === limit) queue.shift();
            queue.push({dx: clamp(dx), dy: clamp(dy), buttons});
        }
    }

    return {
        sample(x, y, mask) {
            const point = [Math.round(x), Math.round(y)];
            const dx = lastPoint ? point[0] - lastPoint[0] : 0;
            const dy = lastPoint ? point[1] - lastPoint[1] : 0;
            lastPoint = point;
            record(dx, dy, mask & 7);
        },
        release(discard = false) {
            lastPoint = undefined;
            if (discard) {
                queue.length = 0;
                inputRevision++;
            }
            record(0, 0, 0);
        },
        async flush(send) {
            const packet = queue.shift() ?? (buttons !== sentButtons ? {dx: 0, dy: 0, buttons} : null);
            if (!packet) return;
            const revision = inputRevision;
            const result = await send(packet, {reportBusy: true});
            if (result === true) sentButtons = packet.buttons;
            // Keep the original order when the controller can accept the
            // packet later. A discard or full host queue still drops it.
            if (result === 'busy' && revision === inputRevision && queue.length < limit) {
                queue.unshift(packet);
            }
        }
    };
}
