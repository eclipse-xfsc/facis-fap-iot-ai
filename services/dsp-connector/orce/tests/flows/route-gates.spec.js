// SPDX-License-Identifier: Apache-2.0
/* eslint-disable */
//
// route-gates.spec.js — a request without a presentation must meet the shared
// iam.verify gate before any node answers it. Walks a route from its http in
// node along the committed wiring, running each function node's real body
// (harness/run-node.js) to pick the output it takes, until the request reaches
// a link call to iam.verify (gated) or an http response (answered ungated).
//
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { runNode, loadFlow } = require('../harness/run-node.js');

const FLOWS = path.join(__dirname, '..', '..', 'flows');
const IAM_VERIFY_IN = 'dsp-iam-verify-in';

// returns { gated: true, at } or { gated: false, at, answer }
async function walk(flowFile, startId, { msg, env = {}, globalCtx = new Map(), flowCtx = new Map() }) {
    const flowPath = path.join(FLOWS, flowFile);
    const byId = Object.fromEntries(loadFlow(flowPath).map((n) => [n.id, n]));
    const start = byId[startId];
    assert.ok(start && start.type === 'http in', startId + ' is an http in node');
    const queue = (start.wires[0] || []).map((id) => ({ id, msg }));
    while (queue.length) {
        const { id, msg: m } = queue.shift();
        const n = byId[id];
        assert.ok(n, 'wired node ' + id + ' exists');
        if (n.type === 'link call') {
            if ((n.links || []).includes(IAM_VERIFY_IN)) return { gated: true, at: id };
            throw new Error('walk: link call ' + id + ' to ' + JSON.stringify(n.links) + ' is not handled');
        }
        if (n.type === 'http response') return { gated: false, at: id, answer: m };
        if (n.type !== 'function') throw new Error('walk: node type ' + n.type + ' (' + id + ') is not handled');
        const r = await runNode(flowPath, id, { msg: m, env, globalCtx, flowCtx });
        assert.deepEqual(r.errors, [], id + ' node errors');
        const sent = r.sent.length ? r.sent[0] : r.result;
        const outs = Array.isArray(sent) ? sent : [sent];
        outs.forEach((o, i) => {
            if (!o) return;
            for (const next of n.wires[i] || []) queue.push({ id: next, msg: o });
        });
    }
    return { gated: false, at: null, answer: null };
}
const req = (params, headers) => ({ req: { params: params || {}, headers: headers || {}, query: {} }, res: { set() {} }, payload: {} });

test('route gates: the walk reaches iam.verify on routes known to be gated', async () => {
    let w = await walk('facis-dsp-transfers.json', 'dsp-tx-in-list', { msg: req() });
    assert.deepEqual([w.gated, w.at], [true, 'dsp-tx-list-iam-call']);
    w = await walk('facis-dsp-catalogue.json', 'dsp-cat-in-alias', { msg: req(), env: { DSP_IAM_CATALOGUE: 'verified' } });
    assert.deepEqual([w.gated, w.at], [true, 'dsp-cat-iam-call']);
});

test('route gates: refused — transfer read by id without a presentation', { todo: 'NEG-DSP-016: GET /dsp/transfers/:id has no iam.verify gate, and its answer carries the pull URL with its token' }, async () => {
    const globalCtx = new Map();
    const created = await runNode(path.join(FLOWS, 'facis-dsp-transfers.json'), 'dsp-tx-create', {
        msg: { payload: { agreementId: 'agr-1', assetId: 'dataset:facis:net-grid-hourly' } }, env: { DSP_HMAC_SECRET: 's' }, globalCtx });
    const id = Object.keys(globalCtx.get('transfers') || {})[0];
    assert.ok(id, 'a transfer exists: ' + JSON.stringify(created.result && created.result[0] && created.result[0].payload));
    const w = await walk('facis-dsp-transfers.json', 'dsp-tx-in-get', { msg: req({ id }), globalCtx });
    assert.ok(w.gated, 'answered at ' + w.at + ' without a presentation: HTTP ' + (w.answer && w.answer.statusCode));
});

test('route gates: refused — catalogue dataset read by id without a presentation (catalogue mode verified)', { todo: 'NEG-DSP-017: GET /dsp/catalog/datasets/:id has no gate even when the catalogue requires a presentation' }, async () => {
    const flowCtx = new Map([['catalogue', [{ id: 'dataset:facis:net-grid-hourly', metadata: { title: 'T' }, offers: [] }]]]);
    const w = await walk('facis-dsp-catalogue.json', 'dsp-cat-in-dataset', {
        msg: req({ id: 'dataset:facis:net-grid-hourly' }), env: { DSP_IAM_CATALOGUE: 'verified' }, flowCtx });
    assert.ok(w.gated, 'answered at ' + w.at + ' without a presentation: HTTP ' + (w.answer && w.answer.statusCode));
});
