// SPDX-License-Identifier: MIT

const limit = 16;
const packetLimit = 255;
const motionLimit = limit * packetLimit;
const clamp = (value, max) => Math.max(-max, Math.min(max, value));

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
            tail.dx = clamp(tail.dx + dx, motionLimit);
            tail.dy = clamp(tail.dy + dy, motionLimit);
        } else {
            if (queue.length === limit) queue.shift();
            queue.push({dx: clamp(dx, motionLimit), dy: clamp(dy, motionLimit), buttons});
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
            const motion = queue.shift() ?? (buttons !== sentButtons ? {dx: 0, dy: 0, buttons} : null);
            if (!motion) return;
            const dx = clamp(motion.dx, packetLimit);
            const dy = clamp(motion.dy, packetLimit);
            const split = dx !== motion.dx || dy !== motion.dy;
            const packet = split ? {dx, dy, buttons: motion.buttons} : motion;
            const revision = inputRevision;
            const result = await send(packet, {reportBusy: true});
            if (result === true) sentButtons = packet.buttons;
            if (revision !== inputRevision || queue.length === limit) return;
            // Keep a retry or the untransmitted portion ahead of later input.
            if (result === 'busy') {
                queue.unshift(motion);
            } else if (result === true && split) {
                motion.dx -= dx;
                motion.dy -= dy;
                queue.unshift(motion);
            }
        }
    };
}
