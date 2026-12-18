// SPDX-License-Identifier: Apache-2.0
/* eslint-disable */
//
// negotiation-permit.spec.js — contract negotiation: a request is stored as
// REQUESTED and finalized only when the policy engine allows
// facis/negotiation/permit for the verified counterparty; deny -> TERMINATED
// with the reason. The policy itself is tested in infrastructure/opa/bundle.
// Runs the committed function nodes through harness/run-node.js.
//
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { runNode } = require('../harness/run-node.js');

const HOLDER_DID = 'did:web:participant.spec.local';
const OFFER = 'offer:facis:net-grid-hourly:read';
const DATASET = 'dataset:facis:net-grid-hourly';
// the catalogue tab publishes the catalogue to the global context
const published = () => new Map([['dspCatalogue', require('../../config/datasets.json')]]);
const ENV = { OCM_POLICY_URL: 'http://policy.spec.local:8080' };

// run a function node; out is the output that fired (or the single result)
async function run(flow, nodeId, msg, env = ENV, globalCtx = new Map()) {
    const r = await runNode(flow, nodeId, { msg, env, globalCtx });
    assert.deepEqual(r.errors, [], nodeId + ' node errors: ' + r.errors.join('; '));
    return { out: r.sent.length ? r.sent[0] : r.result, globalCtx, warnings: r.warnings };
}
function baseMsg(headers = {}, payload = {}) {
    return { req: { headers, params: {} }, res: { set() {} }, payload };
}
const FLOW_NEG = path.join(__dirname, '..', '..', 'flows', 'facis-dsp-negotiations.json');

test('create: missing counterparty/offerId -> 422 on the RESPONSE output, nothing created', async () => {
    const globalCtx = published();
    const { out } = await run(FLOW_NEG, 'dsp-neg-create', baseMsg({}, { counterparty: HOLDER_DID }), ENV, globalCtx);
    assert.equal(out[0], null, '422 must not go to prep-permit (output 0)');
    assert.equal(out[1].statusCode, 422);
    assert.equal(out[1].payload.code, 'invalid_request');
    assert.equal(globalCtx.get('negotiations'), undefined);
});

test('create: REQUESTED, never FINALIZED directly', async () => {
    const globalCtx = published();
    const { out } = await run(FLOW_NEG, 'dsp-neg-create', baseMsg({}, { counterparty: HOLDER_DID, offerId: OFFER }), ENV, globalCtx);
    assert.ok(out[0]);
    const negs = globalCtx.get('negotiations');
    const neg = negs[out[0]._negId];
    assert.equal(neg.state, 'REQUESTED');
    assert.equal(neg.agreementId, undefined);
});

test('prep-permit: OPA input shape (action negotiation.permit, subject from identity)', async () => {
    const globalCtx = published();
    const c = await run(FLOW_NEG, 'dsp-neg-create', baseMsg({}, { counterparty: HOLDER_DID, offerId: OFFER, purpose: 'analytics' }), ENV, globalCtx);
    const msg = Object.assign(c.out[0], { identity: { did: HOLDER_DID, roles: ['data_consumer'] } });
    const { out } = await run(FLOW_NEG, 'dsp-neg-prep-permit', msg, ENV, globalCtx);
    assert.match(out[0].url, /\/v1\/data\/facis\/negotiation\/permit$/);
    assert.equal(out[0].payload.input.action, 'negotiation.permit');
    assert.equal(out[0].payload.input.subject.did, HOLDER_DID);
    assert.equal(out[0].payload.input.resource.offerId, OFFER);
});

test('check-permit: allow -> FINALIZED+agreement; deny -> TERMINATED with reason; no verdict -> 502 REQUESTED', async () => {
    const mk = async (decision) => {
        const globalCtx = published();
        const c = await run(FLOW_NEG, 'dsp-neg-create', baseMsg({}, { counterparty: HOLDER_DID, offerId: OFFER }), ENV, globalCtx);
        const msg = Object.assign(c.out[0], {});
        msg.payload = decision === null ? {} : { result: decision };
        const r = await run(FLOW_NEG, 'dsp-neg-check-permit', msg, ENV, globalCtx);
        return { r, globalCtx, negId: msg._negId };
    };
    const p = await mk({ allow: true, reason: 'ok' });
    assert.ok(p.r.out[0]);
    assert.equal(p.globalCtx.get('negotiations')[p.negId].state, 'FINALIZED');
    assert.ok(p.globalCtx.get('negotiations')[p.negId].agreementId);
    const d = await mk({ allow: false, reason: 'offer not visible in catalogue: offer-1' });
    assert.ok(d.r.out[1]);
    const negD = d.globalCtx.get('negotiations')[d.negId];
    assert.equal(negD.state, 'TERMINATED');
    assert.match(negD.terminationReason, /offer not visible/);
    const u = await mk(null);
    assert.equal(u.r.out[2].statusCode, 502);
    assert.equal(u.globalCtx.get('negotiations')[u.negId].state, 'REQUESTED');
});

test('create: the dataset is the catalogue entry of the offer, never the requester\'s word', async () => {
    const globalCtx = published();
    const { out } = await run(FLOW_NEG, 'dsp-neg-create', baseMsg({}, { counterparty: HOLDER_DID, offerId: OFFER }), ENV, globalCtx);
    assert.equal(globalCtx.get('negotiations')[out[0]._negId].dataset, DATASET);
    const same = await run(FLOW_NEG, 'dsp-neg-create', baseMsg({}, { counterparty: HOLDER_DID, offerId: OFFER, dataset: DATASET }), ENV, published());
    assert.ok(same.out[0]);
    for (const body of [{ offerId: OFFER, dataset: 'dataset:facis:weather-hourly' }, { offerId: 'offer:facis:none:read' }]) {
        const g = published();
        const bad = await run(FLOW_NEG, 'dsp-neg-create', baseMsg({}, Object.assign({ counterparty: HOLDER_DID }, body)), ENV, g);
        assert.equal(bad.out[0], null);
        assert.equal(bad.out[1].statusCode, 422);
        assert.equal(g.get('negotiations'), undefined);
    }
    const empty = await run(FLOW_NEG, 'dsp-neg-create', baseMsg({}, { counterparty: HOLDER_DID, offerId: OFFER }), ENV, new Map());
    assert.equal(empty.out[1].statusCode, 422, 'no catalogue yet: refused');
});

test('the policy data lists exactly the published offers and their datasets', () => {
    const vocabulary = require('../../../../../infrastructure/opa/bundle/facis/vocabulary/data.json');
    const offers = {};
    for (const d of require('../../config/datasets.json')) for (const o of d.offers) offers[o.id] = d.id;
    assert.deepEqual(vocabulary.catalogue.offers, offers);
});

test('read and terminate: iam.verify first, the counterparty only, never from a final state', async () => {
    const nodes = JSON.parse(require('fs').readFileSync(FLOW_NEG, 'utf8'));
    const node = (id) => nodes.find((n) => n.id === id);
    const verifyLinks = JSON.parse(require('fs').readFileSync(path.join(__dirname, '../../flows/facis-dsp-iam-verify.json'), 'utf8')).find((n) => n.id === 'dsp-iam-verify-in').links;
    for (const [route, pre, handler] of [['dsp-neg-in-get', 'read', 'dsp-neg-get'], ['dsp-neg-in-terminate', 'term', 'dsp-neg-terminate']]) {
        assert.deepEqual(node(route).wires, [['dsp-neg-' + pre + '-iam-call']]);
        assert.deepEqual(node('dsp-neg-' + pre + '-iam-call').links, ['dsp-iam-verify-in']);
        assert.ok(verifyLinks.includes('dsp-neg-' + pre + '-iam-call'));
        assert.deepEqual(node('dsp-neg-' + pre + '-iam-branch').wires, [['dsp-neg-response'], [handler]]);
    }
    const store = (state) => new Map([['negotiations', { n1: { id: 'n1', providerPid: 'n1', consumerPid: 'c1', state, counterparty: HOLDER_DID } }]]);
    const req = (did, id) => ({ req: { params: { id: id || 'n1' } }, identity: did ? { did } : null, _iamMode: 'enforce' });
    const get = async (m) => (await run(FLOW_NEG, 'dsp-neg-get', m, ENV, store('REQUESTED'))).out;
    assert.equal((await get(req(HOLDER_DID))).statusCode, 200);
    assert.equal((await get(req('did:web:someone.else'))).statusCode, 404);
    assert.equal((await get(req(null))).statusCode, 404);
    assert.equal((await get(req(HOLDER_DID, 'nope'))).statusCode, 404);
    assert.equal((await get(req(HOLDER_DID, '__proto__'))).statusCode, 404);
    assert.equal((await get({ req: { params: { id: 'n1' } }, _iamMode: 'off' })).statusCode, 200, 'evidence mode');

    let g = store('REQUESTED');
    let t = await run(FLOW_NEG, 'dsp-neg-terminate', req('did:web:someone.else'), ENV, g);
    assert.equal(t.out[0].statusCode, 404);
    assert.equal(t.out[1], null);
    assert.equal(g.get('negotiations').n1.state, 'REQUESTED');
    t = await run(FLOW_NEG, 'dsp-neg-terminate', req(HOLDER_DID), ENV, g);
    assert.equal(t.out[0].statusCode, 200);
    assert.ok(t.out[1], 'terminate must feed the persist output');
    assert.equal(g.get('negotiations').n1.state, 'TERMINATED');
    for (const state of ['FINALIZED', 'TERMINATED']) {
        g = store(state);
        t = await run(FLOW_NEG, 'dsp-neg-terminate', req(HOLDER_DID), ENV, g);
        assert.equal(t.out[0].statusCode, 400);
        assert.equal(t.out[1], null);
        assert.equal(g.get('negotiations').n1.state, state);
    }
});

test('check-permit: a refused negotiation records its decision event, with the request correlation id', { todo: 'NEG-DSP-022: a negotiation the policy denies logs no decision event' }, async () => {
    const globalCtx = published();
    const c = await run(FLOW_NEG, 'dsp-neg-create', baseMsg({}, { counterparty: HOLDER_DID, offerId: OFFER }), ENV, globalCtx);
    const msg = Object.assign(c.out[0], { _iamCorrelationId: 'corr-1', payload: { result: { allow: false, reason: 'offer not visible in catalogue' } } });
    const r = await run(FLOW_NEG, 'dsp-neg-check-permit', msg, ENV, globalCtx);
    assert.ok(r.out[1], 'denied');
    const events = r.warnings.map((w) => { try { return JSON.parse(w); } catch (e) { return null; } })
        .filter((e) => e && typeof e.event === 'string' && e.event.includes('negotiation'));
    assert.equal(events.length, 1, 'one decision event');
    assert.equal(events[0].correlationId, 'corr-1');
});
