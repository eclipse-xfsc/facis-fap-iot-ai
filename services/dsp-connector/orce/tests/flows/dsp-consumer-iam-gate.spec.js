// SPDX-License-Identifier: Apache-2.0
/* eslint-disable */
//
// dsp-consumer-iam-gate.spec.js — POST /dsp/ingest is an operator action: it
// needs the connector's admin token, and only then the connector presents its
// credential (iam.issue) to the provider it pulls from. Checks the wiring, so a
// rewiring can't drop the gate, and runs the gate's nodes.
//
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const consumerFlow = JSON.parse(fs.readFileSync(
    path.join(__dirname, '../../flows/facis-dsp-consumer.json'), 'utf8'
));

function byId(flow, id) {
    return flow.find(n => n.id === id);
}

const { runNode } = require('../harness/run-node.js');
const FLOW = path.join(__dirname, '../../flows/facis-dsp-consumer.json');

test('dsp-consumer-in -> admin gate -> present (or not, when IAM is off)', () => {
    assert.deepEqual(byId(consumerFlow, 'dsp-consumer-in').wires, [['dsp-consumer-admin']]);
    assert.deepEqual(byId(consumerFlow, 'dsp-consumer-admin').wires, [['dsp-consumer-response'], ['dsp-consumer-mode']]);
    assert.deepEqual(byId(consumerFlow, 'dsp-consumer-mode').wires, [['dsp-consumer-issue-call'], ['dsp-consumer-prep-transfer-fn']]);
});

test('admin gate: the admin token only; none configured refuses everything; a participant presentation does not pass', async () => {
    const gate = async (authorization, env) => (await runNode(FLOW, 'dsp-consumer-admin', {
        msg: { req: { headers: authorization ? { authorization } : {} }, payload: {} }, env: Object.assign({ DSP_ADMIN_TOKEN: 'admin-token' }, env) })).result;
    assert.ok((await gate('Bearer admin-token'))[1]);
    for (const a of [undefined, 'Bearer wrong-token', 'Bearer admin-tokem', 'Basic admin-token', 'Bearer eyJ.e.s~d~eyJ.e.s']) {
        const r = await gate(a);
        assert.equal(r[1], null);
        assert.equal(r[0].statusCode, 401);
    }
    assert.equal((await gate('Bearer ', { DSP_ADMIN_TOKEN: '' }))[0].statusCode, 401);
    // the admin token is checked even in evidence mode (NEG-DSP-023)
    assert.equal((await gate(undefined, { DSP_IAM_ENFORCE: 'off' }))[0].statusCode, 401, 'evidence mode still requires the admin token');
});

test('iam.issue refused: its own error reaches the caller, nothing is sent', async () => {
    const r = await runNode(FLOW, 'dsp-consumer-prep-transfer-fn', {
        msg: { iamIssueRejected: true, statusCode: 502, payload: { 'dspace:code': 'proof_failed' } } });
    assert.equal(r.result[1], null);
    assert.equal(r.result[0].statusCode, 502);
    assert.equal(r.result[0].payload['dspace:code'], 'proof_failed');
});

test('dsp-consumer-issue-call is a link call to iam.issue, wired into prep-transfer-fn', () => {
    const issueCall = byId(consumerFlow, 'dsp-consumer-issue-call');
    assert.ok(issueCall, 'dsp-consumer-issue-call node must exist');
    assert.equal(issueCall.type, 'link call');
    assert.deepEqual(issueCall.links, ['dsp-iam-issue-in']);
    assert.deepEqual(issueCall.wires, [['dsp-consumer-prep-transfer-fn']]);
});

test('iam.issue flow exposes dsp-iam-issue-in linked back from the consumer, and returns via link out', () => {
    const issuanceFlow = JSON.parse(fs.readFileSync(
        path.join(__dirname, '../../flows/facis-dsp-iam-issue.json'), 'utf8'
    ));
    const linkIn = byId(issuanceFlow, 'dsp-iam-issue-in');
    assert.ok(linkIn, 'dsp-iam-issue-in node must exist');
    assert.equal(linkIn.type, 'link in');
    assert.ok(linkIn.links.includes('dsp-consumer-issue-call'));
    assert.deepEqual(linkIn.wires, [['dsp-iam-issue-prep']]);

    const linkOut = byId(issuanceFlow, 'dsp-iam-issue-return');
    assert.ok(linkOut, 'dsp-iam-issue-return node must exist');
    assert.equal(linkOut.type, 'link out');
    assert.equal(linkOut.mode, 'return');
});

test('admin gate: refused — ingest without the admin token when the identity check is off', async () => {
    for (const authorization of [undefined, 'Bearer wrong-token']) {
        const r = (await runNode(FLOW, 'dsp-consumer-admin', {
            msg: { req: { headers: authorization ? { authorization } : {} }, payload: {} },
            env: { DSP_ADMIN_TOKEN: 'admin-token', DSP_IAM_ENFORCE: 'off' } })).result;
        assert.equal(r[1], null, String(authorization) + ': went on');
        assert.equal(r[0].statusCode, 401);
        assert.equal(r[0].payload['dspace:code'], 'unauthorized');
    }
});
