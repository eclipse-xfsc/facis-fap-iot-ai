// SPDX-License-Identifier: Apache-2.0
'use strict';
// One HTTP request with a time bound: a request the service does not answer
// within the bound ends as {timedOut: true}, never as a hang of the suite.
async function call(url, { method = 'GET', headers = {}, body, timeoutMs = 15000 } = {}) {
    const t0 = Date.now();
    const init = { method, headers: Object.assign({}, headers), redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) };
    if (body !== undefined) {
        init.body = typeof body === 'string' ? body : JSON.stringify(body);
        if (typeof body !== 'string' && !Object.keys(init.headers).some((k) => k.toLowerCase() === 'content-type')) {
            init.headers['content-type'] = 'application/json';
        }
    }
    try {
        const r = await fetch(url, init);
        const text = await r.text();
        let json = null;
        try { json = JSON.parse(text); } catch (e) { json = null; }
        return { status: r.status, headers: r.headers, text, json, ms: Date.now() - t0, timedOut: false };
    } catch (e) {
        if (e.name === 'TimeoutError' || e.name === 'AbortError') return { status: 0, text: '', json: null, ms: Date.now() - t0, timedOut: true };
        throw e;
    }
}

// a short description of an answer, for assertion messages
const show = (r) => (r.timedOut ? 'no answer within ' + Math.round(r.ms / 1000) + ' s' : r.status + ' ' + r.text.slice(0, 300));

module.exports = { call, show };
