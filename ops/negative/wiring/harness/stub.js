// SPDX-License-Identifier: Apache-2.0
'use strict';
// A dependency stub: an HTTP or HTTPS server on the test host whose answers can
// be broken on purpose, for every route or for one named route:
//   up       the handler answers
//   refused  nothing listens on the port (connection refused); every route
//   reset    the connection is closed without an answer
//   hang     the request is read and never answered
//   error    500 with a JSON error
//   garbage  200 with a body that is no valid answer
// Every request is recorded in `calls` ({route, method, path, headers, body}).
const http = require('http');
const https = require('https');

// The containers reach the stubs through host-gateway: on Linux that is the
// Docker bridge, so the stubs listen on every interface there; Docker Desktop
// forwards to the host's loopback.
const BIND = process.env.STUB_BIND || (process.platform === 'linux' ? '0.0.0.0' : '127.0.0.1');
const MODES = ['up', 'refused', 'reset', 'hang', 'error', 'garbage'];

class Stub {
    // handler(req, res, body: Buffer, url: URL) answers a request; routes maps a
    // route name to (method, pathname) => boolean
    constructor(name, handler, { tls, routes } = {}) {
        this.name = name;
        this.handler = handler;
        this.tls = tls || null;
        this.routes = routes || {};
        this.faults = new Map();
        this.calls = [];
        this.sockets = new Set();
        this.hung = new Set();
        this.server = null;
        this.port = 0;
    }

    routeOf(method, pathname) {
        for (const [name, match] of Object.entries(this.routes)) if (match(method, pathname)) return name;
        return null;
    }

    async start() {
        const onRequest = (req, res) => this.onRequest(req, res);
        this.server = this.tls ? https.createServer(this.tls, onRequest) : http.createServer(onRequest);
        this.server.on(this.tls ? 'secureConnection' : 'connection', (s) => {
            this.sockets.add(s);
            s.on('close', () => { this.sockets.delete(s); this.hung.delete(s); });
        });
        await new Promise((resolve, reject) => {
            this.server.once('error', reject);
            this.server.listen(this.port, BIND, () => { this.server.off('error', reject); resolve(); });
        });
        this.port = this.server.address().port;
        return this;
    }

    async stop() {
        if (!this.server) return;
        const srv = this.server;
        this.server = null;
        const closed = new Promise((resolve) => srv.close(() => resolve()));
        srv.closeAllConnections();
        for (const s of this.sockets) s.destroy();
        await closed;
    }

    // set(mode) for every route, set(mode, route) for one
    async set(mode, route = '*') {
        if (!MODES.includes(mode)) throw new Error('unknown stub mode ' + mode);
        if (route !== '*' && !this.routes[route]) throw new Error(this.name + ' has no route ' + route);
        if (mode === 'refused') {
            if (route !== '*') throw new Error('refused applies to the whole stub');
            await this.stop();
            return;
        }
        if (!this.server) await this.start();
        if (mode === 'up') {
            if (route === '*') this.faults.clear(); else this.faults.delete(route);
        } else {
            this.faults.set(route, mode);
        }
        if (mode !== 'hang') this.release();
    }

    // back to normal: listening, no fault, hung requests closed, calls forgotten
    async reset() {
        this.faults.clear();
        if (!this.server) await this.start();
        this.release();
        this.calls = [];
    }

    release() {
        for (const s of this.hung) s.destroy();
        this.hung.clear();
    }

    callsTo(route) {
        return this.calls.filter((c) => c.route === route);
    }

    onRequest(req, res) {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', async () => {
            const url = new URL(req.url, 'http://stub');
            const body = Buffer.concat(chunks);
            const route = this.routeOf(req.method, url.pathname);
            this.calls.push({ route, method: req.method, path: url.pathname, headers: req.headers, body: body.toString('utf8') });
            const mode = (route && this.faults.get(route)) || this.faults.get('*') || 'up';
            if (mode === 'reset') return req.socket.destroy();
            if (mode === 'hang') return this.hung.add(req.socket);
            if (mode === 'error') return send(res, 500, { error: 'stub failure' });
            if (mode === 'garbage') return send(res, 200, '<html>not the answer</html>', 'application/json');
            try {
                await this.handler(req, res, body, url);
            } catch (e) {
                if (!res.headersSent) send(res, 500, { error: 'stub handler failed: ' + e.message });
            }
        });
    }
}

function send(res, status, body, type) {
    const data = typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(status, { 'content-type': type || 'application/json', 'content-length': Buffer.byteLength(data) });
    res.end(data);
}

// forwards a request to a server on this host (for a stub that fronts another one)
function proxyTo(port) {
    return (req, res, body) => new Promise((resolve) => {
        const up = http.request({ host: '127.0.0.1', port, method: req.method, path: req.url, headers: req.headers }, (r) => {
            res.writeHead(r.statusCode, r.headers);
            r.pipe(res);
            r.on('end', resolve);
        });
        up.on('error', () => { if (!res.headersSent) send(res, 502, { error: 'stub upstream down' }); resolve(); });
        up.end(body);
    });
}

const readJson = (body) => { try { return JSON.parse(body.toString('utf8')); } catch (e) { return null; } };

module.exports = { Stub, send, proxyTo, readJson, BIND };
