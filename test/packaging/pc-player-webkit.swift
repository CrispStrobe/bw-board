// SPDX-License-Identifier: MIT
import AppKit
import WebKit

final class Probe: NSObject, WKNavigationDelegate {
    func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) {
        view.callAsyncJavaScript(#"""
        // A windowless WKWebView has no display refresh. Supply its frame clock.
        window.requestAnimationFrame = callback => setTimeout(() => callback(performance.now()), 17);
        window.cancelAnimationFrame = id => clearTimeout(id);
        const get = id => document.getElementById(id);
        const assert = (expected, message) => { if (!expected) throw new Error(message); };
        const wait = async (check, message) => {
            window.probeStage = message;
            for (let i = 0; i < 180; i++) {
                if (check()) return;
                await new Promise(resolve => setTimeout(resolve, 50));
            }
            throw new Error(message + ' (status: ' + get('status').textContent + ', error: ' +
                get('error').textContent + ', serial: ' + JSON.stringify(get('serial').textContent) + ')');
        };
        const serialText = () => get('serial').textContent.replace(/\u00aa/g, ''); // AT keyboard power-on BAT.
        const setFile = (name, bytes) => {
            const files = new DataTransfer();
            files.items.add(new File([bytes], name + '.img'));
            get('media').elements.namedItem(name).files = files.files;
        };
        const bios = new Uint8Array(0x10000);
        bios.set([0xea, 0x00, 0x01, 0x00, 0xf0], 0xfff0);
        bios.set([
            0xfa, 0xba, 0xd8, 0x03, 0xb0, 0x09, 0xee,
            0xba, 0x00, 0xb8, 0x8e, 0xc2, 0x26, 0xc7, 0x06, 0, 0, 0x41, 0x07,
            0xba, 0xf8, 0x03, 0xb0, 0x3e, 0xee, // COM1 ready marker.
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
        const terminate = Worker.prototype.terminate;
        Worker.prototype.terminate = function () { terminated++; return terminate.call(this); };
        await wait(() => !get('boot').disabled, 'player scripts ready');
        setFile('bios', bios);
        setFile('floppy', Uint8Array.of(0));
        get('boot').click();
        await wait(() => get('error').textContent.includes('floppy image must be'), 'invalid media error');
        assert(terminated === 1, 'failed boot retires its Worker');
        setFile('floppy', floppy);
        get('boot').click();
        await wait(() => serialText() === '>', 'guest ready marker');
        const screen = get('screen');
        const pixels = screen.getContext('2d').getImageData(0, 0, 8, 16).data;
        assert(pixels.some((byte, index) => index % 4 !== 3 && byte > 0), 'guest glyph drawn');
        screen.focus();
        const key = (type, code) => screen.dispatchEvent(new KeyboardEvent(type, {code, bubbles: true}));
        key('keydown', 'KeyA');
        key('keyup', 'KeyA');
        key('keydown', 'ArrowUp');
        screen.blur();
        await wait(() => serialText() === '>' + String.fromCharCode(0x1e, 0x9e, 0xe0, 0x48, 0xe0, 0xc8)
            .replace('', 'ž'), 'keyboard make, break and blur release');
        get('pause').click();
        await wait(() => !get('run').disabled && get('status').textContent === 'Paused', 'pause');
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
        get('expand').click();
        assert(get('screen-panel').classList.contains('expanded'), 'expanded screen');
        get('expand').click();
        assert(!get('screen-panel').classList.contains('expanded'), 'restored screen');
        let captured;
        let download;
        const create = URL.createObjectURL;
        URL.createObjectURL = blob => { captured = blob; return create.call(URL, blob); };
        HTMLAnchorElement.prototype.click = function () { download = this.download; };
        get('save').click();
        await wait(() => download, 'floppy download');
        assert(download === '386-floppy.img', 'named floppy download');
        const output = new Uint8Array(await captured.arrayBuffer());
        assert(output.length === floppy.length && output.every((byte, i) => byte === floppy[i]),
            'downloaded floppy bytes match');
        window.dispatchEvent(new Event('pagehide'));
        assert(terminated === 2, 'page leaves no live Worker');
        return 'Passed: invalid-media recovery, guest framebuffer, keyboard make/break and blur, COM1 backpressure, pause/resume, discard/reset, full screen, floppy download, Worker cleanup';
        """#, arguments: [:], in: nil, in: .page) { result in
            switch result {
            case .success(let value): print(value); exit(0)
            case .failure(let error): fputs("\(error)\n", stderr); exit(1)
            }
        }
    }
}

guard CommandLine.arguments.count == 2, let url = URL(string: CommandLine.arguments[1]) else {
    fputs("Usage: swift pc-player-webkit.swift http://127.0.0.1:8000/player/\n", stderr)
    exit(2)
}
let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let config = WKWebViewConfiguration()
config.websiteDataStore = .nonPersistent()
if #available(macOS 14.0, *) {
    config.preferences.inactiveSchedulingPolicy = .none
}
let view = WKWebView(frame: CGRect(x: 0, y: 0, width: 900, height: 650), configuration: config)
let probe = Probe()
view.navigationDelegate = probe
view.load(URLRequest(url: url))
DispatchQueue.main.asyncAfter(deadline: .now() + 45) {
    view.evaluateJavaScript("[window.probeStage, document.body.innerText].join(' / ')") { details, _ in
        fputs("Browser player probe timed out: \(details ?? "no page")\n", stderr)
        exit(1)
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 3) { exit(1) }
}
app.run()
