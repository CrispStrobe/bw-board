#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {extname} from 'node:path';
import {parseArgs} from 'node:util';

const help = `Usage: bw-pc-serve [--port PORT]

Serve the installed 386 player on 127.0.0.1. The default port is 0,
which lets the operating system choose a free port. Open the printed
URL in a browser. Press Ctrl+C to stop.
`;

const mimeTypes = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.wasm': 'application/wasm'
};

async function serve(port) {
    const files = JSON.parse(await readFile(new URL('./browser-assets.json', import.meta.url), 'utf8'));
    const routes = new Map(files.map(file => [`/${file}`, {
        url: new URL(file, import.meta.url), mimeType: mimeTypes[extname(file)]
    }]));
    routes.set('/player/', routes.get('/player/index.html'));

    const server = createServer(async (request, response) => {
        if (!hosts.has(request.headers.host)) {
            response.writeHead(403).end();
            return;
        }
        if (request.method !== 'GET' && request.method !== 'HEAD') {
            response.writeHead(405, {Allow: 'GET, HEAD'}).end();
            return;
        }
        const path = request.url.split('?', 1)[0];
        if (path === '/' || path === '/player') {
            response.writeHead(302, {Location: '/player/'}).end();
            return;
        }
        const asset = routes.get(path);
        if (!asset) {
            response.writeHead(404).end();
            return;
        }
        try {
            const bytes = await readFile(asset.url);
            response.writeHead(200, {
                'Content-Type': asset.mimeType,
                'Content-Length': bytes.length,
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff'
            }).end(request.method === 'HEAD' ? undefined : bytes);
        } catch {
            response.writeHead(500).end('Could not read the installed player asset.');
        }
    });

    const hosts = new Set();
    server.once('error', error => {
        console.error(`bw-pc-serve: ${error.message}`);
        process.exitCode = 1;
    });
    server.listen(port, '127.0.0.1', () => {
        const {port: bound} = server.address();
        for (const host of ['127.0.0.1', 'localhost']) {
            hosts.add(`${host}:${bound}`);
            if (bound === 80) hosts.add(host);
        }
        process.once('SIGINT', () => server.close());
        process.once('SIGTERM', () => server.close());
        console.log(`http://127.0.0.1:${bound}/player/`);
    });
}

try {
    const {values} = parseArgs({options: {port: {type: 'string', default: '0'}, help: {type: 'boolean', short: 'h'}}});
    if (values.help) process.stdout.write(help);
    else {
        const port = Number(values.port);
        if (!/^[0-9]+$/.test(values.port) || port > 65535) throw new RangeError('--port must be 0–65535');
        await serve(port);
    }
} catch (error) {
    console.error(`bw-pc-serve: ${error.message}`);
    process.exitCode = 1;
}
