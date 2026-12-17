// SPDX-License-Identifier: MIT
import AppKit
import WebKit

final class Probe: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
    private var stage = "waiting for navigation"
    private var started = false
    private let ataOnly: Bool
    private let probeStart = DispatchTime.now()
    private var stageStart = DispatchTime.now()

    init(ataOnly: Bool) {
        self.ataOnly = ataOnly
    }

    private func elapsed(since start: DispatchTime) -> String {
        String(format: "%.1fs", Double(DispatchTime.now().uptimeNanoseconds - start.uptimeNanoseconds) / 1e9)
    }

    func fail(_ message: String) -> Never {
        fputs("Browser player probe failed at \(stage) (stage \(elapsed(since: stageStart)), total \(elapsed(since: probeStart))): \(message)\n", stderr)
        exit(1)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        if let checkpoint = message.body as? String {
            stage = checkpoint
            stageStart = DispatchTime.now()
        }
    }

    func webView(_ view: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        fail("could not load \(view.url?.absoluteString ?? "the player URL"): \(error.localizedDescription)")
    }

    func webView(_ view: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        fail("navigation failed: \(error.localizedDescription)")
    }

    func webViewWebContentProcessDidTerminate(_ view: WKWebView) {
        fail("WebKit content process terminated")
    }

    func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) {
        guard !started else { fail("unexpected navigation to \(view.url?.absoluteString ?? "an unknown page")") }
        started = true
        stage = "waiting for the player script to start"
        stageStart = DispatchTime.now()
        view.callAsyncJavaScript(#"""
        const checkpoint = message => window.webkit.messageHandlers.probeStage.postMessage(message);
        checkpoint('installing player instrumentation');
        // A windowless WKWebView has no display refresh. Supply its frame clock.
        let fixedFrameStep = 0;
        let fixedFrameTime = 0;
        let holdNextFrame = false;
        let heldFrame;
        window.requestAnimationFrame = callback => setTimeout(() => {
            const deliver = () => {
                if (fixedFrameStep) fixedFrameTime += fixedFrameStep;
                return callback(fixedFrameStep ? fixedFrameTime : performance.now());
            };
            if (holdNextFrame) {
                holdNextFrame = false;
                heldFrame = deliver;
            } else {
                void deliver();
            }
        }, 17);
        window.cancelAnimationFrame = id => clearTimeout(id);
        const get = id => document.getElementById(id);
        const assert = (expected, message) => { if (!expected) throw new Error(message); };
        const wait = async (check, message) => {
            checkpoint(message);
            for (let i = 0; i <= 180; i++) {
                if (check()) return;
                if (i === 180) break;
                await new Promise(resolve => setTimeout(resolve, 50));
            }
            throw new Error(message + ' (status: ' + get('status').textContent + ', error: ' +
                get('error').textContent + ', serial: ' + JSON.stringify(get('serial').textContent) + ')');
        };
        const serialText = () => get('serial').textContent.replace(/\u00aa/g, ''); // AT keyboard power-on BAT.
        const setFile = (name, bytes, filename = name + '.img') => {
            const files = new DataTransfer();
            files.items.add(new File([bytes], filename));
            get('media').elements.namedItem(name).files = files.files;
        };
        const bios = new Uint8Array(0x10000);
        bios.set([0xea, 0x00, 0x01, 0x00, 0xf0], 0xfff0);
        bios.set([
            0xfa, 0xba, 0xd8, 0x03, 0xb0, 0x09, 0xee,
            0xba, 0x00, 0xb8, 0x8e, 0xc2, 0x26, 0xc7, 0x06, 0, 0, 0x41, 0x07,
            0xba, 0xf2, 0x03, 0xb0, 0x14, 0xee, // Enable the floppy controller.
            0xba, 0xf5, 0x03, 0xb0, 0x04, 0xee, 0x30, 0xc0, 0xee, 0xec, // Sense drive A status.
            0xa8, 0x40, 0xb0, 0x21, 0x74, 0x02, 0xb0, 0x3e, // '>' if protected, otherwise '!'.
            0xba, 0xf8, 0x03, 0xee, // Report on COM1.
            0x31, 0xdb, // XOR BX,BX.
            0xe4, 0x64, 0xa8, 0x01, 0x74, 0x09, // Skip keyboard read if empty.
            0xe4, 0x60, 0xee, 0x3c, 0x30, 0x75, 0x02, 0xb3, 0x01, // Echo scancodes. B enables UART RX.
            0x84, 0xdb, 0x74, 0xed, // Gate closed: return to keyboard poll.
            0xba, 0xfd, 0x03, 0xec, 0xba, 0xf8, 0x03, 0xa8, 0x01, 0x74, 0xe2,
            0xec, 0xee, 0xeb, 0xde // Echo COM1 and poll again.
        ], 0x100);
        const floppy = new Uint8Array(368640);
        floppy.set([0x42, 0x57, 0x38, 0x36]);
        let terminated = 0;
        let nativeBoot = false;
        let resetRequests = 0;
        const terminate = Worker.prototype.terminate;
        Worker.prototype.terminate = function () { terminated++; return terminate.call(this); };
        const post = Worker.prototype.postMessage;
        let refuseNextResume = false;
        let holdNextInit = false;
        let heldInit = false;
        let holdNextResume = false;
        let heldResume = false;
        let holdNextMouse = false;
        let sendHeldMouse;
        let heldMouseResult;
        let busyNextMouse = false;
        let askedToReportBusy = false;
        let keyBetweenClickEdges;
        let pacingFrames;
        let pacingSlices = [];
        let inputRequestCount = 0;
        const inputTraffic = [];
        Worker.prototype.postMessage = function (message, ...rest) {
            if (message.command === 'reset') resetRequests++;
            if (['mouse', 'serial', 'advance'].includes(message.command)) {
                inputTraffic.push({number: ++inputRequestCount, command: message.command, args: message.args});
                if (inputTraffic.length > 16) inputTraffic.shift();
            }
            if (pacingFrames && message.command === 'advance') {
                pacingSlices.push(message.args.budgetNs);
                if (message.args.video) {
                    pacingFrames.push(pacingSlices);
                    pacingSlices = [];
                }
            }
            if (refuseNextResume && message.command === 'resume') {
                refuseNextResume = false;
                this.dispatchEvent(new MessageEvent('message', {
                    data: {id: message.id, error: 'Test failure while starting the new PC'}
                }));
                return;
            }
            if (message.command === 'init') nativeBoot = message.args.nativeBlocks;
            if (holdNextInit && message.command === 'init') {
                holdNextInit = false;
                heldInit = true;
                return;
            }
            if (holdNextResume && message.command === 'resume') {
                holdNextResume = false;
                heldResume = true;
                return;
            }
            if (holdNextMouse && message.command === 'mouse') {
                holdNextMouse = false;
                sendHeldMouse = () => {
                    const receive = ({data}) => {
                        if (data.id !== message.id) return;
                        this.removeEventListener('message', receive);
                        heldMouseResult = data.result;
                    };
                    this.addEventListener('message', receive);
                    post.call(this, message, ...rest);
                };
                return;
            }
            if (busyNextMouse && message.command === 'mouse') {
                busyNextMouse = false;
                askedToReportBusy = message.args.reportBusy;
                this.dispatchEvent(new MessageEvent('message', {
                    data: {id: message.id, result: 'busy'}
                }));
                return;
            }
            if (keyBetweenClickEdges && message.command === 'mouse' && message.args.buttons === 1) {
                const queueKey = keyBetweenClickEdges;
                keyBetweenClickEdges = undefined;
                post.call(this, message, ...rest);
                queueKey();
                return;
            }
            return post.call(this, message, ...rest);
        };
        let abortedReads = 0;
        const abortReader = FileReader.prototype.abort;
        FileReader.prototype.abort = function () { abortedReads++; return abortReader.call(this); };
        const screen = get('screen');
        const key = (type, code) => screen.dispatchEvent(new KeyboardEvent(type, {code, bubbles: true}));
        let captured;
        let download;
        const create = URL.createObjectURL;
        URL.createObjectURL = blob => { captured = blob; return create.call(URL, blob); };
        HTMLAnchorElement.prototype.click = function () { download = this.download; };
        async function checkAta() {
            assert(get('save-hdd').disabled, 'no save button without an ATA disk');
            bios.set([
                0xfa, 0xba, 0xf6, 1, 0xb0, 0xa0, 0xee, 0x4a, 0x30, 0xc0, 0xee, 0x4a, 0xee,
                0x4a, 0xb0, 1, 0xee, 0x4a, 0xee, // ATA master, CHS 0/0/1, count 1.
                0xba, 0xf7, 1, 0xb0, 0x30, 0xee, 0xec, 0xa8, 8, 0x74, 0xfb, // Write sector and wait for DRQ.
                0xba, 0xf8, 3, 0xb0, 0x3e, 0xee, // Ready marker with ATA write still pending.
                0xe4, 0x64, 0xa8, 1, 0x74, 0xfa, 0xe4, 0x60, 0x3c, 0x30, 0x75, 0xf4, // Wait for B.
                0xba, 0xf0, 1, 0xb8, 0x42, 0x57, 0xb9, 0, 1, 0xef, 0xe2, 0xfd, // Write 256 words.
                0xba, 0xf8, 3, 0xb0, 0x2b, 0xee, 0xf4 // Completion marker.
            ], 0x100);
            setFile('bios', bios);
            const disk = new Uint8Array(2 * 8 * 32 * 512).fill(0xcc);
            setFile('hdd', disk);
            get('media').elements.namedItem('hdd').dispatchEvent(new Event('change'));
            assert(!get('ata-layout-slot').hidden, 'mounted disk exposes the layout field');
            get('ata-layout').value = '8x17';
            get('boot').click();
            await wait(() => get('error').textContent.includes('does not match the 8x17 layout') && !get('boot').disabled,
                'wrong geometry is rejected before boot');
            get('ata-layout').value = '8×32';
            get('execution').value = 'wasm';
            get('boot').click();
            await wait(() => serialText() === '>' && !get('save-hdd').disabled &&
                !get('hdd-write-guard').hidden, 'guest started ATA write and the guard is active');
            assert(nativeBoot === true, 'WASM execution option reached the disk guest Worker');
            const beforeGuardedReset = resetRequests;
            get('reset').click();
            await wait(() => get('error').textContent.includes('hard disk has a write in progress') ||
                resetRequests !== beforeGuardedReset, 'reset checks a pending ATA write');
            assert(resetRequests === beforeGuardedReset && !get('pause').disabled,
                'refused reset leaves the ATA write and the running guest intact');
            get('discard-hdd-writes').checked = true;
            get('reset').click();
            await wait(() => resetRequests === beforeGuardedReset + 1 && serialText() === '>' &&
                !get('pause').disabled && !get('hdd-write-guard').hidden && !get('discard-hdd-writes').checked,
                'explicit discard permits reset and the new ATA write needs separate permission');
            get('execution-panel').open = true;
            await wait(() => get('execution-stats').textContent === 'WASM blocks · 0 steps in 0 batches',
                '16-bit disk guest reports WASM enabled with no accelerated work');
            get('execution').value = 'interpreter';
            const protectedAtaWorker = terminated;
            get('demo').click();
            await wait(() => get('error').textContent.includes('hard disk has a write in progress') &&
                !get('pause').disabled, 'pending ATA write prevents a different boot');
            assert(terminated === protectedAtaWorker && serialText() === '>', 'refused boot preserves the ATA transfer');
            download = undefined;
            captured = undefined;
            get('save-hdd').click();
            await wait(() => get('error').textContent.includes('finish disk I/O'), 'busy ATA export refusal');
            assert(!get('pause').disabled, 'busy ATA export refusal preserves a running guest');
            assert(!download && !captured, 'active ATA export produces no file');
            get('pause').click();
            await wait(() => !get('run').disabled, 'pause before retrying busy ATA export');
            get('save-hdd').click();
            await wait(() => get('error').textContent.includes('finish disk I/O'), 'paused busy ATA export refusal');
            assert(!get('run').disabled, 'busy ATA export refusal preserves a paused guest');
            assert(!download && !captured, 'paused busy ATA export produces no file');
            get('run').click();
            await wait(() => !get('pause').disabled, 'resume pending write');
            get('discard-hdd-writes').checked = true;
            key('keydown', 'KeyB');
            await wait(() => serialText() === '>+' && !get('discard-hdd-writes').checked,
                'commit clears discard permission for the earlier pending write');
            get('boot').click();
            await wait(() => get('error').textContent.includes('hard disk has unsaved writes') &&
                !get('pause').disabled, 'committed but unsaved ATA write prevents another boot');
            assert(terminated === protectedAtaWorker && serialText() === '>+', 'refusal preserves the guest and its written sector');
            get('save-hdd').click();
            await wait(() => download && get('hdd-write-guard').hidden, 'ATA disk download clears the guard');
            assert(download === '386-hard-disk-8x32.img', 'named ATA download');
            const savedDisk = new Uint8Array(await captured.arrayBuffer());
            assert(savedDisk.length === disk.length &&
                savedDisk.every((byte, i) => byte === (i < 512 ? (i % 2 ? 0x57 : 0x42) : 0xcc)), 'ATA copy includes guest writes');
            setFile('hdd', savedDisk, download);
            get('ata-layout').value = '';
            get('boot').click();
            await wait(() => serialText() === '>' && !get('save-hdd').disabled &&
                !get('hdd-write-guard').hidden, 'reopen exported disk and start a fresh pending write');
            // A tiny BIOS prints the CMOS byte programmed by the player, converted
            // to an ASCII letter by adding 40h. 12h -> R, 21h -> a.
            bios.set([0xfa, 0xb0, 0x3d, 0xe6, 0x70, 0xe4, 0x71, 0x04, 0x40, 0xba, 0xf8, 3, 0xee, 0xf4], 0x100);
            setFile('bios', bios);
            assert(!get('boot-order-slot').hidden, 'VGA shows the boot selector');
            get('boot-order').value = 'disk-first';
            get('discard-hdd-writes').checked = true;
            get('boot').click();
            await wait(() => serialText() === 'R' && !get('pause').disabled &&
                get('hdd-write-guard').hidden, 'explicit discard permits the ATA-first boot');
            get('reset').click();
            await wait(() => serialText() === 'R' && !get('pause').disabled, 'ATA-first survives reset');
            get('boot-order').value = 'floppy-first';
            get('boot').click();
            await wait(() => serialText() === 'a', 'floppy-first reaches guest CMOS');
        }
        await wait(() => !get('boot').disabled, 'player scripts ready');
        if (ataOnly) {
            get('profile').value = 'freedos-vga';
            get('profile').dispatchEvent(new Event('change'));
            await checkAta();
            const guestsBeforeClose = terminated;
            window.dispatchEvent(new Event('pagehide'));
            assert(terminated === guestsBeforeClose + 1, 'ATA probe closes its final Worker');
            return 'Passed: ATA write guards, export, geometry on reopen, boot order and Worker cleanup';
        }
        setFile('bios', bios);
        get('boot').click();
        assert(!get('cancel-boot').hidden, 'cancel is available during the initial media read');
        get('cancel-boot').click();
        await wait(() => !get('boot').disabled && get('cancel-boot').hidden, 'cancel initial media loading');
        assert(abortedReads === 1 && terminated === 0 && get('error').hidden,
            'cancel aborts the local file read before starting a Worker');
        get('media').elements.namedItem('bios').value = '';
        assert(!get('media').elements.namedItem('bios').files.length, 'demo starts without selected media');
        get('demo').click();
        await wait(() => serialText() === '386 demo ready\n' && get('status').textContent === 'Demo running',
            'built-in demo boot');
        fixedFrameTime = performance.now();
        fixedFrameStep = 10;
        for (const [rate, count, slice] of [['0.5', 1, 5000000], ['1', 1, 10000000],
            ['2', 2, 10000000], ['4', 4, 10000000]]) {
            get('speed').value = rate;
            pacingFrames = [];
            pacingSlices = [];
            await wait(() => pacingFrames.some(frame => frame.length === count && frame.every(ns => ns === slice)),
                `speed ${rate}× delivers the expected worker frame budget`);
        }
        fixedFrameStep = 5000;
        pacingFrames = [];
        pacingSlices = [];
        await wait(() => pacingFrames.some(frame => frame.length === 8 && frame.every(ns => ns === 10000000)),
            'a delayed repaint is bounded to eight worker slices');
        fixedFrameStep = 0;
        pacingFrames = undefined;
        get('speed').value = '1';
        const demoScreen = get('screen');
        const demoPixels = demoScreen.getContext('2d').getImageData(0, 0, 200, 16).data;
        assert(demoPixels.some((byte, index) => index % 4 !== 3 && byte > 0), 'demo wrote CGA text');
        get('serial-input').value = 'Test';
        get('serial-send').click();
        await wait(() => serialText() === '386 demo ready\nTest\n', 'demo guest echoes COM1 input');
        get('reset').click();
        await wait(() => serialText() === '386 demo ready\n' && !get('pause').disabled, 'demo restarts on reset');
        setFile('bios', bios);
        setFile('floppy', Uint8Array.of(0));
        get('boot').click();
        await wait(() => get('error').textContent.includes('floppy image must be') &&
            get('status').textContent === 'Demo running', 'invalid media leaves the demo running');
        assert(terminated === 1 && serialText() === '386 demo ready\n', 'only the failed candidate Worker was retired');
        get('serial-input').value = 'After';
        get('serial-send').click();
        await wait(() => serialText() === '386 demo ready\nAfter\n', 'preserved guest still answers COM1');

        holdNextInit = true;
        get('demo').click();
        await wait(() => heldInit && !get('cancel-boot').disabled, 'replacement is waiting for Worker init');
        get('cancel-boot').click();
        await wait(() => get('cancel-boot').hidden && get('status').textContent === 'Demo running',
            'cancel during init restores the running demo');
        assert(terminated === 2 && serialText() === '386 demo ready\nAfter\n' && get('error').hidden,
            'only the candidate Worker was retired during init cancellation');

        get('pause').click();
        await wait(() => get('status').textContent === 'Paused', 'pause the demo before a second failed replacement');
        setFile('floppy', floppy);
        get('boot-floppy-protect').checked = true;
        holdNextResume = true;
        get('boot').click();
        await wait(() => heldResume && !get('cancel-boot').disabled, 'replacement is waiting for Worker resume');
        get('cancel-boot').click();
        await wait(() => get('cancel-boot').hidden && !get('run').disabled, 'cancel after candidate initialization');
        assert(terminated === 3 && serialText() === '386 demo ready\nAfter\n' &&
            get('status').textContent === 'Paused', 'cancel during resume preserves the paused guest');
        refuseNextResume = true;
        get('boot').click();
        await wait(() => get('error').textContent.includes('Test failure while starting the new PC') &&
            !get('run').disabled, 'replacement resume failure preserves the paused guest');
        assert(terminated === 4 && serialText() === '386 demo ready\nAfter\n' &&
            get('status').textContent === 'Paused', 'paused guest and console survived replacement failure');

        get('boot').click();
        await wait(() => serialText() === '>', 'guest sensed the boot floppy is write-protected');
        assert(terminated === 5, 'successful replacement retires the previous Worker once');
        assert(get('floppy-status').textContent.includes('(write-protected)'), 'initial protected mount status');
        const pixels = screen.getContext('2d').getImageData(0, 0, 8, 16).data;
        assert(pixels.some((byte, index) => index % 4 !== 3 && byte > 0), 'guest glyph drawn');
        screen.focus();
        key('keydown', 'KeyA');
        key('keyup', 'KeyA');
        key('keydown', 'ArrowUp');
        screen.blur();
        await wait(() => serialText() === '>' + String.fromCharCode(0x1e, 0x9e, 0xe0, 0x48, 0xe0, 0xc8)
            .replace('', 'ž'), 'keyboard make, break and blur release');
        get('typing-panel').open = true;
        const typing = get('typing-input');
        const enter = get('typing-form').querySelector('[value=enter]');
        typing.value = 'é';
        enter.click();
        assert(get('error').textContent.includes('printable ASCII') && typing.value === 'é',
            'unsupported text stays in the input');
        typing.value = 'aC?';
        enter.click();
        const scanBytes = new TextDecoder('windows-1252');
        const typed = scanBytes.decode(Uint8Array.of(
            0x1e, 0x9e, 0x2a, 0x2e, 0xae, 0xaa, 0x2a, 0x35, 0xb5, 0xaa, 0x1c, 0x9c));
        await wait(() => !typing.value && get('serial').textContent.includes(typed),
            'guest received typed text and Enter as keyboard packets');
        get('typing-controls').querySelector('[data-pc-key=ArrowLeft]').click();
        const left = scanBytes.decode(Uint8Array.of(0xe0, 0x4b, 0xe0, 0xcb));
        await wait(() => get('serial').textContent.includes(left), 'guest received on-screen left arrow');
        screen.focus();
        const keypadStart = get('serial').textContent.length;
        for (const code of ['NumLock', 'Numpad8', 'NumpadDivide']) {
            key('keydown', code);
            key('keyup', code);
        }
        const keypad = scanBytes.decode(Uint8Array.of(0x45, 0xc5, 0x48, 0xc8, 0xe0, 0x35, 0xe0, 0xb5));
        await wait(() => get('serial').textContent.slice(keypadStart).includes(keypad),
            'guest received Num Lock and keypad scan codes');
        get('pause').click();
        await wait(() => !get('run').disabled && get('status').textContent === 'Paused', 'pause');
        assert(get('typing-controls').disabled, 'paused guest disables the text keyboard');
        const sendLine = line => {
            get('serial-input').value = line;
            get('serial-send').click();
        };
        sendLine('discard me');
        assert(get('serial-status').textContent === 'Queued while paused', 'pause holds queued input');
        get('serial-discard').click();
        assert(!get('serial-send').disabled, 'discard clears queued input');
        sendLine('HELLO');
        get('run').click();
        await wait(() => !get('pause').disabled && get('status').textContent === 'Running', 'resume');
        await new Promise(resolve => setTimeout(resolve, 120));
        assert(get('serial-send').disabled, 'unread UART holds the rest of the line');
        screen.focus();
        key('keydown', 'KeyB');
        await wait(() => serialText().endsWith('HELLO\n') && !get('serial-send').disabled,
            'guest received all COM1 bytes after opening the gate');
        key('keyup', 'KeyB');
        get('pause').click();
        await wait(() => !get('run').disabled, 'pause before reset');
        sendLine('must not survive reset');
        get('reset').click();
        await wait(() => serialText() === '>' && !get('pause').disabled && !get('serial-send').disabled,
            'reboot clears queued COM1 text');
        get('expand').focus();
        get('expand').click();
        assert(get('screen-panel').classList.contains('expanded'), 'expanded screen');
        assert(document.activeElement === screen, 'full screen gives the guest keyboard focus');
        get('demo').focus();
        assert(document.activeElement === screen && get('media').inert && get('serial-panel').inert,
            'covered controls cannot take focus in full screen');
        assert(getComputedStyle(document.documentElement).overflowY === 'hidden',
            'the background page cannot scroll in full screen');
        get('typing-panel').open = true;
        const screenControls = get('screen-controls');
        const originalHint = get('typing-hint').textContent;
        get('typing-hint').textContent = 'Guest input instructions. '.repeat(350);
        assert(screenControls.scrollHeight > screenControls.clientHeight && screen.getBoundingClientRect().height > 0,
            'tall controls scroll within full screen while the display stays visible');
        get('typing-hint').textContent = originalHint;
        get('typing-panel').open = false;
        screen.dispatchEvent(new KeyboardEvent('keydown', {code: 'Escape', shiftKey: true, cancelable: true}));
        assert(document.activeElement === get('expand') && get('screen-panel').classList.contains('expanded'),
            'Shift+Esc returns focus to Exit full screen');
        get('expand').dispatchEvent(new KeyboardEvent('keydown', {code: 'Escape', cancelable: true}));
        assert(!get('screen-panel').classList.contains('expanded') && document.activeElement === get('expand'),
            'Escape on the toggle exits full screen and retains focus');
        get('demo').focus();
        assert(document.activeElement === get('demo') && !get('media').inert && !get('serial-panel').inert &&
            getComputedStyle(document.documentElement).overflowY !== 'hidden',
            'leaving full screen restores the normal controls and scrolling');
        get('save').click();
        await wait(() => download, 'floppy download');
        assert(download === '386-floppy.img', 'named floppy download');
        const output = new Uint8Array(await captured.arrayBuffer());
        assert(output.length === floppy.length && output.every((byte, i) => byte === floppy[i]),
            'downloaded floppy bytes match');
        assert(get('mount-floppy').disabled, 'mount needs a selected image');
        const selectSwap = (name, bytes) => {
            const files = new DataTransfer();
            files.items.add(new File([bytes], name + '.img'));
            get('swap-floppy-file').files = files.files;
            get('swap-floppy-file').dispatchEvent(new Event('change'));
        };
        get('floppy-panel').open = true;
        const previousSerial = serialText();
        const previousTerminated = terminated;
        selectSwap('invalid', Uint8Array.of(0));
        get('mount-floppy').click();
        await wait(() => get('error').textContent.includes('floppy image must be') &&
            !get('run').disabled, 'bad image leaves guest paused and retry available');
        assert(get('swap-floppy-file').files.length === 1, 'refusal keeps the chosen file');
        const replacement = new Uint8Array(1474560).fill(0x42);
        selectSwap('replacement', replacement);
        get('swap-floppy-protect').checked = true;
        get('mount-floppy').click();
        await wait(() => get('floppy-status').textContent.includes('replacement.img (write-protected)') &&
            !get('run').disabled, 'protected mount keeps a previously paused guest paused');
        assert(terminated === previousTerminated && serialText() === previousSerial, 'mount preserves the current guest');
        download = undefined;
        get('save').click();
        await wait(() => download, 'replacement floppy download');
        const replacementCopy = new Uint8Array(await captured.arrayBuffer());
        assert(replacementCopy.length === replacement.length &&
            replacementCopy.every(byte => byte === 0x42), 'Save floppy now reads the replacement image');
        get('run').click();
        await wait(() => !get('pause').disabled, 'resume before changing the disk again');
        selectSwap('original', floppy);
        get('mount-floppy').click();
        await wait(() => get('floppy-status').textContent.includes('original.img') &&
            !get('pause').disabled, 'mount resumes a previously running guest');
        assert(!get('eject-floppy').disabled, 'mounted disk exposes eject');
        get('eject-floppy').click();
        await wait(() => get('floppy-status').textContent === 'Drive A: empty' &&
            !get('pause').disabled, 'eject keeps guest running');
        assert(get('eject-floppy').disabled && get('save').disabled, 'empty drive cannot eject or save');
        assert(terminated === previousTerminated && serialText() === previousSerial, 'eject preserves the current guest');
        get('pause').click();
        await wait(() => !get('run').disabled, 'pause to mount a new floppy');
        selectSwap('replacement', replacement);
        get('mount-floppy').click();
        await wait(() => !get('eject-floppy').disabled && !get('run').disabled, 'mount into empty drive while paused');
        get('eject-floppy').click();
        await wait(() => get('floppy-status').textContent === 'Drive A: empty' &&
            !get('run').disabled, 'eject leaves paused guest paused');
        assert(!get('create-floppy').disabled, 'blank floppy is available with an empty drive');
        get('blank-floppy-size').value = '360';
        get('create-floppy').click();
        await wait(() => get('floppy-status').textContent.includes('blank-360.img') &&
            !get('run').disabled, 'create and mount a FAT12 floppy into the paused PC');
        assert(terminated === previousTerminated && serialText() === previousSerial, 'creating a floppy preserves the current guest');
        download = undefined;
        get('save').click();
        await wait(() => download, 'blank FAT12 floppy download');
        const fresh = new Uint8Array(await captured.arrayBuffer());
        assert(fresh.length === 368640 && fresh[510] === 0x55 && fresh[511] === 0xaa &&
            fresh[512] === 0xfd && fresh[513] === 0xff, 'export has the blank FAT12 filesystem');
        const hostFileList = new DataTransfer();
        hostFileList.items.add(new File(['PRINT 42'], 'hello.bas'));
        hostFileList.items.add(new File([], 'empty.txt'));
        get('new-floppy-files').files = hostFileList.files;
        get('create-floppy').click();
        await wait(() => get('floppy-status').textContent.includes('files-360.img') &&
            !get('run').disabled, 'mount a floppy containing host files');
        assert(!get('new-floppy-files').files.length, 'successful import clears file selection');
        download = undefined;
        get('save').click();
        await wait(() => download, 'export floppy with imported files');
        const imported = new Uint8Array(await captured.arrayBuffer());
        const decode = new TextDecoder();
        assert(decode.decode(imported.subarray(5 * 512, 5 * 512 + 11)) === 'HELLO   BAS' &&
            decode.decode(imported.subarray(12 * 512, 12 * 512 + 8)) === 'PRINT 42', 'download contains the DOS name and original bytes');
        const invalidFiles = new DataTransfer();
        invalidFiles.items.add(new File(['bad'], 'long file name.txt'));
        get('new-floppy-files').files = invalidFiles.files;
        get('create-floppy').click();
        await wait(() => get('error').textContent.includes('DOS 8.3') && !get('run').disabled,
            'invalid host name leaves the previously mounted disk intact');
        assert(get('floppy-status').textContent.includes('files-360.img') &&
            get('new-floppy-files').files.length === 1, 'refusal keeps the current mount and input');
        get('browse-floppy-files').click();
        await wait(() => !get('floppy-files').hidden && !get('run').disabled, 'browse a floppy snapshot while paused');
        assert(get('floppy-file-list').options.length === 2, 'browse lists regular root files');
        download = undefined;
        get('download-floppy-file').click();
        await wait(() => download === 'HELLO.BAS', 'download the selected file by its DOS name');
        assert(await captured.text() === 'PRINT 42', 'download contains just the selected file');
        get('floppy-file-list').selectedIndex = 1;
        download = undefined;
        get('download-floppy-file').click();
        await wait(() => download === 'EMPTY.TXT', 'download an empty file');
        assert(captured.size === 0, 'empty file retains zero length');
        get('run').click();
        await wait(() => !get('pause').disabled, 'resume before browsing again');
        get('browse-floppy-files').click();
        await wait(() => !get('floppy-files').hidden && !get('pause').disabled, 'browse resumes the running guest');
        get('eject-floppy').click();
        await wait(() => get('browse-floppy-files').disabled && get('floppy-files').hidden &&
            !get('pause').disabled, 'eject clears the old floppy snapshot');
        assert(!get('swap-floppy-protect').checked, 'next mount defaults to writable');
        get('boot-floppy-protect').checked = false;
        assert(get('mouse-hint').hidden, 'CGA has no PS/2 pointer');
        bios.set([
            0xfa, 0xb0, 0xa7, 0xe6, 0x64, // Inhibit the aux port until the guest sees B.
            0xba, 0xf8, 0x03, 0xb0, 0x3e, 0xee, // Ready marker.
            0xe4, 0x64, 0xa8, 0x01, 0x74, 0xfa,
            0xe4, 0x60, 0x3c, 0x30, 0x75, 0xf4, // Wait for B before enabling the mouse.
            0xb0, 0xa8, 0xe6, 0x64, 0xb0, 0xd4, 0xe6, 0x64, 0xb0, 0xf4, 0xe6, 0x60,
            0xe4, 0x64, 0xa8, 0x01, 0x74, 0xfa,
            0x88, 0xc3, 0xe4, 0x60, 0xf6, 0xc3, 0x20, 0x74, 0xf1,
            0xee, 0xeb, 0xee // Read all 8042 data and echo only aux bytes to COM1.
        ], 0x100);
        setFile('bios', bios);
        get('profile').value = 'freedos-vga';
        get('profile').dispatchEvent(new Event('change'));
        get('boot').click();
        await wait(() => serialText() === '>' && !get('mouse-hint').hidden, 'VGA mouse available');
        const pointer = (type, x, y, buttons) => screen.dispatchEvent(new PointerEvent(type, {
            pointerType: 'mouse', pointerId: 1, clientX: x, clientY: y, buttons, bubbles: true
        }));
        // Hold one sample until the UI has queued newer motion and the
        // key that will enable reporting. The guest refuses the older sample.
        holdNextMouse = true;
        pointer('pointermove', 10, 10, 0);
        pointer('pointermove', 11, 10, 0);
        await wait(() => sendHeldMouse, 'disabled guest mouse request is in flight');
        pointer('pointerleave', 0, 0, 0);
        pointer('pointermove', 10, 10, 0);
        pointer('pointermove', 12, 13, 0);
        key('keydown', 'KeyB');
        sendHeldMouse();
        await wait(() => serialText().includes('ú'), 'keyboard enables mouse reporting after a refused sample');
        assert(heldMouseResult === false, 'the disabled aux port refused the older mouse sample');
        const packet = (...bytes) => String.fromCharCode(...bytes);
        await wait(() => serialText().includes(packet(0x28, 2, 0xfd)), 'relative mouse packet');
        busyNextMouse = true;
        keyBetweenClickEdges = () => {
            key('keydown', 'KeyD');
            key('keyup', 'KeyD');
        };
        pointer('pointerdown', 12, 13, 1);
        pointer('pointerup', 12, 13, 0);
        await wait(() => serialText().includes(packet(9, 0, 0, 8, 0, 0)),
            'short click preserves press and release after a busy packet');
        assert(askedToReportBusy && !keyBetweenClickEdges,
            'player requests busy status and pumps a key between the click edges');
        const afterClick = serialText().length;
        pointer('lostpointercapture', 12, 13, 0);
        pointer('pointermove', 15, 14, 0);
        await wait(() => serialText().slice(afterClick).includes(packet(0x28, 3, 0xff)),
            'first motion after a normal capture release reaches the guest');
        pointer('pointerdown', 15, 14, 2);
        await wait(() => serialText().endsWith(packet(10, 0, 0)), 'right button packet');
        pointer('lostpointercapture', 15, 14, 2);
        await wait(() => serialText().endsWith(packet(8, 0, 0)), 'unexpected capture loss releases a held button');
        pointer('pointerdown', 15, 14, 2);
        await wait(() => serialText().endsWith(packet(10, 0, 0)), 'right button can be pressed again');
        const releaseStart = serialText().length;
        window.dispatchEvent(new Event('blur'));
        await wait(() => serialText().slice(releaseStart).includes(packet(8, 0, 0)), 'blur releases guest mouse');
        pointer('pointerdown', 12, 13, 1);
        await wait(() => serialText().endsWith(packet(9, 0, 0)), 'button down before pause');
        holdNextFrame = true;
        await wait(() => heldFrame, 'a running display frame is pending at pause');
        get('pause').click();
        await wait(() => get('status').textContent === 'Paused' && !get('run').disabled, 'pause with an older frame pending');
        get('serial-input').value = 'X';
        get('serial-send').click();
        const pausedInputCount = inputRequestCount;
        const deliverPausedFrame = heldFrame;
        heldFrame = undefined;
        await deliverPausedFrame();
        assert(inputRequestCount === pausedInputCount, 'a stale frame cannot send mouse or serial input while paused');
        assert(get('serial-status').textContent === 'Queued while paused', 'queued serial stays visible while paused');
        const pausedReleaseStart = serialText().length;
        holdNextFrame = true;
        get('run').click();
        await wait(() => heldFrame, 'resume schedules its first display frame');
        const deliverResumedFrame = heldFrame;
        heldFrame = undefined;
        await deliverResumedFrame();
        const resumedTraffic = inputTraffic.filter(({number}) => number > pausedInputCount);
        const commands = resumedTraffic.slice(0, 3).map(({command}) => command).join(',');
        assert(commands === 'serial,mouse,advance',
            'resume sends the saved input before the first guest slice (' + get('status').textContent + '): ' + commands);
        assert(resumedTraffic[0].args.byte === 0x58 && resumedTraffic[1].args.buttons === 0,
            'the first frame sends the queued X byte and the mouse release');
        await wait(() => serialText().slice(pausedReleaseStart).includes(packet(8, 0, 0)),
            'the guest echoes the resumed mouse release');
        const largeMotionStart = serialText().length;
        pointer('pointermove', 12, 13, 0);
        pointer('pointermove', 612, -517, 0);
        await wait(() => serialText().slice(largeMotionStart).includes(packet(8, 255, 255, 8, 255, 255, 8, 90, 20)),
            'large motion arrives as three PS/2 packets');
        await checkAta();
        const writer = new Uint8Array(0x10000);
        writer.set([0xea, 0, 1, 0, 0xf0], 0xfff0);
        const out = byte => [0xb0, byte, 0xee];
        const writeOnB = [
            0xe4, 0x60, 0x3c, 0x30, 0x75, 0xfa, // Wait for B.
            ...[0x45, 0, 0, 0, 1, 2, 1, 0x2a, 0xff].flatMap(out), // Start writing C0/H0/R1 using PIO.
            0xe4, 0x60, 0x3c, 0x2e, 0x75, 0xfa, // Wait for C before sending sector data.
            0x43, 0x88, 0xd8, 0xb9, 0, 2, 0xee, 0xe2, 0xfd, // Fill the sector with the next byte.
            0xb9, 7, 0, 0xec, 0xe2, 0xfd, // Drain the result FIFO.
            0xba, 0xf8, 3, ...out(0x57), 0xba, 0xf5, 3 // Mark the write on COM1.
        ];
        writer.set([
            0xfa, 0xbb, 0x5a, 0, 0xba, 0xf2, 3, ...out(0x14),
            0xba, 0xf5, 3, ...[0x03, 0xdf, 0x03].flatMap(out),
            ...writeOnB, 0xeb, (-writeOnB.length - 2) & 0xff
        ], 0x100);
        setFile('bios', writer);
        setFile('floppy', floppy);
        get('media').elements.namedItem('hdd').value = '';
        get('profile').value = 'at';
        get('profile').dispatchEvent(new Event('change'));
        get('boot-floppy-protect').checked = false;
        get('boot').click();
        await wait(() => !get('pause').disabled && get('save').disabled === false &&
            serialText() === '', 'new floppy writer is running');
        const beforeGuard = terminated;
        const pressKey = code => {
            key('keydown', code);
            key('keyup', code);
        };
        const writeSector = () => {
            pressKey('KeyB');
            pressKey('KeyC');
        };
        pressKey('KeyB');
        await wait(() => serialText() === '' &&
            get('floppy-status').textContent.includes('write in progress'), 'pending floppy write appears before the first sector commits');
        const beforeFloppyReset = resetRequests;
        get('reset').click();
        await wait(() => get('error').textContent.includes('floppy has a write in progress') ||
            resetRequests !== beforeFloppyReset, 'reset checks a pending floppy write');
        assert(resetRequests === beforeFloppyReset && !get('pause').disabled,
            'refused reset leaves the floppy write and the running guest intact');
        get('demo').click();
        await wait(() => get('error').textContent.includes('floppy has a write in progress') &&
            !get('pause').disabled, 'pending floppy write prevents another boot and preserves run state');
        assert(terminated === beforeGuard, 'pending write retains the old guest');
        download = undefined;
        captured = undefined;
        get('save').click();
        await wait(() => get('error').textContent.includes('floppy drive is busy'), 'busy floppy export refusal');
        assert(!get('pause').disabled, 'busy floppy export refusal preserves a running guest');
        assert(!download && !captured, 'active floppy export produces no file');
        pressKey('KeyC');
        await wait(() => serialText() === 'W' && !get('floppy-write-guard').hidden, 'guest write makes floppy unsaved');
        get('eject-floppy').click();
        await wait(() => get('error').textContent.includes('unsaved writes') &&
            !get('pause').disabled, 'dirty eject is refused and guest stays running');
        get('floppy-panel').open = true;
        selectSwap('guarded', floppy);
        get('mount-floppy').click();
        await wait(() => get('error').textContent.includes('unsaved writes') &&
            !get('pause').disabled, 'dirty replacement is refused and guest stays running');
        get('demo').click();
        await wait(() => get('error').textContent.includes('unsaved writes') &&
            !get('pause').disabled, 'dirty boot is refused and guest stays running');
        assert(terminated === beforeGuard && serialText() === 'W' &&
            get('floppy-status').textContent.includes('unsaved writes'), 'refusal keeps the current guest and floppy');

        get('discard-floppy-writes').checked = true;
        setFile('floppy', Uint8Array.of(0));
        get('boot').click();
        await wait(() => get('error').textContent.includes('floppy image must be') &&
            !get('pause').disabled, 'invalid replacement keeps the current dirty disk even with discard permission');
        assert(terminated === beforeGuard + 1 && serialText() === 'W' &&
            get('floppy-status').textContent.includes('unsaved writes'), 'only the invalid candidate was retired');

        get('reset').click();
        await wait(() => serialText() === '' && !get('pause').disabled &&
            !get('floppy-write-guard').hidden, 'guest reset keeps unsaved writes');
        download = undefined;
        get('save').click();
        await wait(() => download === '386-floppy.img' && get('floppy-write-guard').hidden,
            'saving the floppy clears the guard for the downloaded revision');
        const guestBytes = new Uint8Array(await captured.arrayBuffer());
        assert(guestBytes[0] === 0x5b && guestBytes[511] === 0x5b, 'download includes the guest sector write');

        get('run').click();
        await wait(() => !get('pause').disabled, 'resume after floppy download');
        writeSector();
        await wait(() => serialText() === 'W' && !get('floppy-write-guard').hidden, 'a later write restores the guard');
        get('discard-floppy-writes').checked = true;
        writeSector();
        await wait(() => serialText() === 'WW' && !get('discard-floppy-writes').checked,
            'another write clears permission for the older revision');
        get('discard-floppy-writes').checked = true;
        get('eject-floppy').click();
        await wait(() => get('floppy-status').textContent === 'Drive A: empty' &&
            !get('pause').disabled && get('floppy-write-guard').hidden, 'explicit discard ejects the dirty floppy');
        assert(terminated === beforeGuard + 1, 'eject does not restart the guest');
        const beforeCancel = terminated;
        heldInit = false;
        holdNextInit = true;
        get('demo').click();
        await wait(() => heldInit && get('boot').disabled, 'candidate Worker waits for boot');
        assert(terminated === beforeCancel, 'old guest stays owned while the candidate starts');
        window.dispatchEvent(new Event('pagehide'));
        await wait(() => !get('boot').disabled && terminated === beforeCancel + 2,
            'closing the page retires both the existing and the starting Worker');
        assert(terminated === 14 && get('serial').textContent === '', 'page leaves no live Worker or late console update');
        return 'Passed: demo, console, input, disk export, guarded media, cancelled boot, replacement rollback and Worker cleanup';
        """#, arguments: ["ataOnly": ataOnly], in: nil, in: .page) { result in
            switch result {
            case .success(let value): print(value); exit(0)
            case .failure(let error): self.fail(String(describing: error))
            }
        }
    }
}

let ataOnly = CommandLine.arguments.dropFirst(2).elementsEqual(["--ata-only"])
guard CommandLine.arguments.count == (ataOnly ? 3 : 2), let url = URL(string: CommandLine.arguments[1]),
      ["http", "https"].contains(url.scheme ?? ""), url.host != nil else {
    fputs("Usage: swift pc-player-webkit.swift http://127.0.0.1:8000/player/ [--ata-only]\n", stderr)
    exit(2)
}
let timeoutSetting = ProcessInfo.processInfo.environment["BW_PC_WEBKIT_TIMEOUT_SECONDS"] ?? "120"
guard let timeout = Int(timeoutSetting), (1...600).contains(timeout) else {
    fputs("BW_PC_WEBKIT_TIMEOUT_SECONDS must be an integer from 1 to 600.\n", stderr)
    exit(2)
}
let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let config = WKWebViewConfiguration()
config.websiteDataStore = .nonPersistent()
if #available(macOS 14.0, *) {
    config.preferences.inactiveSchedulingPolicy = .none
}
let probe = Probe(ataOnly: ataOnly)
config.userContentController.add(probe, name: "probeStage")
let view = WKWebView(frame: CGRect(x: 0, y: 0, width: 900, height: 650), configuration: config)
view.navigationDelegate = probe
view.load(URLRequest(url: url))
DispatchQueue.main.asyncAfter(deadline: .now() + .seconds(timeout)) {
    // The WebKit process may be stuck. Report the last delivered checkpoint
    // without waiting for it to execute any more JavaScript.
    probe.fail("exceeded the \(timeout) second deadline")
}
app.run()
