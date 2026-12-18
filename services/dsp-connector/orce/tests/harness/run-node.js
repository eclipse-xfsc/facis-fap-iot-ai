// SPDX-License-Identifier: Apache-2.0
// run-node.js — executes a single `type:"function"` node's REAL `func`
// string, read live from the flow JSON file, inside a vm sandbox built to
// match Node-RED's actual function-node sandbox as closely as this
// codebase has confirmed it (see the session notes referenced in
// iam-verify.spec.js's header: sandbox globals are console, util, Buffer,
// Date, RED, context, flow, global, env, timers, libs — no bare `fetch`,
// no bare `crypto`/`zlib` unless the node's own `libs` array declares
// them, exactly like the real ORCE pod).
//
// This exists to close a specific, previously-confirmed gap: every other
// *.spec.js file in this directory hand-copies a node's `func` body into
// the spec file itself ("mirrored logic"), which means a real edit to the
// flow JSON can silently drift from its test without any test failing —
// this is exactly how several live-only bugs shipped this session (wrong
// require() target, missing libs entry, a msg.payload-clobbering bug) and
// were only caught by manual live testing after deploy, never by CI.
// Reading `func` directly from the JSON at test time makes that class of
// drift structurally impossible for any node tested this way: there is no
// second copy of the logic to fall out of sync.
//
// Scope, honestly: this executes ONE function node in isolation, given a
// fixture `msg` and fixture `env`/`global`/`flow` context — it does not
// boot a real Node-RED runtime, does not route HTTP-in triggers, and does
// not walk `link call`/wire chains automatically. A node whose body
// dispatches to a downstream `http request` node (by setting `msg.url`
// and returning) is exercised only up to that boundary; the fixture
// caller is responsible for feeding the *next* node its expected input,
// the same way iam-verify-golden.spec.js already chains multi-stage
// fixtures for the hand-mirrored nodes. This is a deliberate, scoped
// middle ground: eliminates hand-copy drift for the part of this codebase
// that has actually caused bugs (business logic in function-node bodies),
// without attempting a full embedded-Node-RED-runtime harness in one
// sitting.
//
// `type:"http request"` nodes are also supported, emulated with a REAL HTTP
// request issued from this test process (node:http/node:https — the vm
// sandbox has no fetch, but this harness module runs in plain Node):
// method "use" takes msg.method, an empty url takes msg.url, ret
// "obj"/"bin"/"txt" shapes the response body, and the output msg is the
// input msg with payload/statusCode/headers/responseUrl set. A spec can
// therefore point e.g. IAM_STATUS_URL at a local http.createServer stub
// (listen(0, '127.0.0.1'), same pattern as dsp-data-trino-harness.spec.js)
// and exercise the actual wire call instead of hand-feeding the answer.

const vm = require('vm');
const util = require('util');
const path = require('path');
const http = require('node:http');
const https = require('node:https');

function loadFlow(flowPath) {
    // Fresh parse every call (not require()'s cached module) so a test
    // that mutates the returned array never leaks state into another
    // test's read of the same file.
    const fs = require('fs');
    return JSON.parse(fs.readFileSync(flowPath, 'utf8'));
}

function getNode(flowJson, nodeId) {
    const n = flowJson.find((x) => x.id === nodeId);
    if (!n) throw new Error('run-node: no node with id "' + nodeId + '" in this flow file');
    if (n.type !== 'function' && n.type !== 'http request') throw new Error('run-node: node "' + nodeId + '" is type "' + n.type + '" — only function and http request nodes are supported');
    return n;
}

// Builtins resolve directly (crypto, zlib, buffer); everything else
// resolves against this test package's own node_modules — kept in
// lockstep with the ORCE pod's init-deps PKGS list via package.json
// devDependencies, not a separate copy to fall out of sync.
function resolveLib(moduleName) {
    return require(moduleName);
}

// Emulates a Node-RED `http request` node with a REAL HTTP request issued
// from this test process. Config semantics follow the node: method "use"
// takes msg.method (default GET), an empty url takes msg.url, the node's
// own headers merge over msg.headers, and ret "obj"/"bin"/"txt" shapes
// the response body. The output is the input msg mutated the way the node
// does in Node-RED: payload, statusCode, headers (response headers) and
// responseUrl are set, every other property (e.g. _revoke) is preserved,
// and result is [msg] (single output). A transport error is reported in
// `errors` — in a real flow Node-RED would route it to a catch node.
async function runHttpRequestNode(node, msg) {
    try {
        const method = String(node.method === 'use' ? (msg.method || 'GET') : (node.method || 'GET')).toUpperCase();
        const urlStr = node.url || msg.url;
        const headers = Object.assign({}, msg.headers);
        for (const h of node.headers || []) {
            if (!h) continue;
            if (typeof h === 'string') {
                const i = h.indexOf(':');
                if (i > 0) headers[h.slice(0, i).trim()] = h.slice(i + 1).trim();
            } else if (h.name) {
                headers[h.name] = h.value;
            }
        }
        let body;
        if (method !== 'GET' && method !== 'HEAD' && msg.payload !== undefined && msg.payload !== null) {
            if (Buffer.isBuffer(msg.payload)) body = msg.payload;
            else if (typeof msg.payload === 'string') body = msg.payload;
            else {
                body = JSON.stringify(msg.payload);
                if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/json';
            }
        }
        const u = new URL(urlStr);
        const mod = u.protocol === 'https:' ? https : http;
        const res = await new Promise((resolve, reject) => {
            const req = mod.request({
                protocol: u.protocol,
                hostname: u.hostname,
                port: u.port || (u.protocol === 'https:' ? 443 : 80),
                path: u.pathname + u.search,
                method,
                headers
            }, resolve);
            req.on('error', reject);
            if (body !== undefined) req.write(body);
            req.end();
        });
        const chunks = [];
        for await (const c of res) chunks.push(c);
        const raw = Buffer.concat(chunks);
        let payload;
        if (node.ret === 'bin') payload = raw;
        else if (node.ret === 'obj') {
            const txt = raw.toString('utf8');
            try { payload = JSON.parse(txt); } catch (e) { payload = txt; }
        } else payload = raw.toString('utf8');
        msg.payload = payload;
        msg.statusCode = res.statusCode;
        msg.headers = res.headers;
        msg.responseUrl = res.responseUrl || urlStr;
        return { result: [msg], sent: [], warnings: [], errors: [], node };
    } catch (err) {
        return { result: null, sent: [], warnings: [], errors: [err], node };
    }
}

/**
 * Run one node from a flow JSON file: a `function` node's real `func` body,
 * or an `http request` node emulated with a real HTTP call.
 *
 * @param {string} flowPath - absolute or relative path to the flow JSON file
 * @param {string} nodeId - the node's id
 * @param {object} opts
 * @param {object} opts.msg - the input msg object
 * @param {object} [opts.env] - plain object backing env.get(key)
 * @param {Map} [opts.globalCtx] - Map backing global.get/set (shared across calls if reused)
 * @param {Map} [opts.flowCtx] - Map backing flow.get/set
 * @returns {Promise<{result: any, sent: any[], warnings: string[], errors: any[], node: object}>}
 *   `result` is the function body's own top-level return value (the
 *   `return msg;` / `return [a,b];` style some nodes use). `sent` collects
 *   every node.send(...) call, in order, flattened one level (a
 *   node.send([a,b]) push a SINGLE entry that is itself the [a,b] array,
 *   matching Node-RED's own multi-output send semantics — callers check
 *   sent[0] for the first send call's payload). A node using the
 *   `(async () => {...})(); return;` pattern (this repo's convention for
 *   any node with an await inside) will have `result` be `undefined` and
 *   the real output in `sent`.
 */
async function runNode(flowPath, nodeId, opts) {
    const flowJson = loadFlow(path.resolve(flowPath));
    const node = getNode(flowJson, nodeId);

    const msg = (opts && opts.msg) || {};
    if (node.type === 'http request') return runHttpRequestNode(node, msg);
    const env = (opts && opts.env) || {};
    const globalCtx = (opts && opts.globalCtx) || new Map();
    const flowCtx = (opts && opts.flowCtx) || new Map();

    // opts.libs lets a test inject a stub for a node's declared lib var
    // instead of the real module — required for nodes whose libs resolve to
    // a native/uninstalled dependency (e.g. dsp-tx-kafka-admin's node-rdkafka),
    // which would otherwise throw at require() time and be untestable here.
    const libOverride = (opts && opts.libs) || {};
    const libs = {};
    for (const l of node.libs || []) {
        libs[l.var] = Object.prototype.hasOwnProperty.call(libOverride, l.var)
            ? libOverride[l.var]
            : resolveLib(l.module);
    }

    const sent = [];
    const warnings = [];
    const logs = [];
    const errors = [];

    const nodeApi = {
        send: (m) => { sent.push(m); },
        warn: (m) => { warnings.push(m); },
        error: (m, m2) => { errors.push(m); },
        status: () => {},
        log: (m) => { logs.push(m); },
        done: () => {}
    };
    const envApi = { get: (k) => (Object.prototype.hasOwnProperty.call(env, k) ? env[k] : undefined) };
    const globalApi = {
        get: (k) => globalCtx.get(k),
        set: (k, v) => { globalCtx.set(k, v); }
    };
    const flowApi = {
        get: (k) => flowCtx.get(k),
        set: (k, v) => { flowCtx.set(k, v); }
    };
    const contextApi = { get: () => undefined, set: () => {} };

    const sandbox = {
        msg,
        node: nodeApi,
        env: envApi,
        global: globalApi,
        flow: flowApi,
        context: contextApi,
        console,
        util,
        Buffer,
        Date,
        timers: { setTimeout, clearTimeout, setInterval, clearInterval, setImmediate },
        RED: { util: { cloneMessage: (m) => JSON.parse(JSON.stringify(m)) } },
        ...libs
    };

    const context = vm.createContext(sandbox);
    // Wrapping the whole func body in one more async IIFE is safe for
    // both this repo's function-node conventions: a plain top-level
    // `return msg;` becomes this IIFE's own return value (captured
    // below as `result`); a node that already wraps itself in
    // `(async () => {...})(); return;` just has its own inner IIFE
    // execute inside this outer one and communicates via node.send()
    // (captured in `sent`), with the outer IIFE's own return value
    // simply undefined — exactly like the real Node-RED runtime, which
    // also does not care which style a function node uses.
    const script = new vm.Script('(async () => {\n' + node.func + '\n})()', { filename: nodeId + '.func.js' });
    const resultPromise = script.runInContext(context);
    const result = await resultPromise;

    // This repo's convention (see iam-verify.spec.js's header) is that
    // any function node with an internal await wraps itself in its OWN
    // async IIFE and returns synchronously WITHOUT awaiting it — the
    // function node itself finishes immediately (`return null;` or
    // `return;`, so `result` here is null/undefined) while node.send()
    // fires later, once that inner IIFE's own promise chain settles. The
    // wrapper above only awaits the OUTER return, so on first return here
    // `sent` may still be empty even though a send is already in flight.
    // Poll briefly rather than assume synchronous completion; real crypto
    // ops (jose) settle in low single-digit milliseconds, so 2s is a
    // generous ceiling, not a real expected wait. `result == null` (loose)
    // deliberately catches both — a node that legitimately returns `false`
    // or `0` isn't using this pattern and shouldn't be held up waiting.
    if (result == null && sent.length === 0 && errors.length === 0) {
        // 5s, not 2s: dsp-iam-issuance-vc-fn's real code path includes a
        // best-effort jsonld.expand() call that resolves remote JSON-LD
        // @context documents over the actual network (matching production
        // — see that node's own comment on why this is non-fatal/logged,
        // not mocked here). A slow real network hop under this deadline
        // reads as a flaky test failure, not a bug in the node under test.
        const deadline = Date.now() + 5000;
        while (sent.length === 0 && errors.length === 0 && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 2));
        }
    }

    return { result, sent, warnings, logs, errors, node };
}

module.exports = { runNode, loadFlow, getNode };
