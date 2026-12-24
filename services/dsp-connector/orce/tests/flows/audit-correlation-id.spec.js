// SPDX-License-Identifier: Apache-2.0
// TC-AUD-001 (local evidence): every IAM verification decision is emitted as a
// structured JSON event carrying the request's correlation id, so an operator can
// find a decision in the pod logs by the id from the X-Correlation-Id response
// header (FR-IAM-010). Final acceptance additionally requires one full acceptance
// run queried on the log stack of the validation cluster.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runNode } = require('../harness/run-node.js');

const FLOW = path.join(__dirname, '..', '..', 'flows', 'facis-dsp-iam-verify.json');

const eventsOf = (r) => r.warnings.map(String).filter((w) => w.includes('iam.verify')).map((w) => JSON.parse(w));

test('an accepted verification emits one structured event with the correlation id', async () => {
    const r = await runNode(FLOW, 'dsp-iam-emit-event', {
        msg: { _iamCorrelationId: 'corr-audit-0001', _iamMode: 'enforce', identity: { did: 'did:web:consumer.example' }, _iamVp: { holderDid: 'did:key:z6Mkholder' } },
        globalCtx: new Map(),
    });
    const events = eventsOf(r);
    assert.equal(events.length, 1);
    assert.equal(events[0].event, 'iam.verify');
    assert.equal(events[0].correlationId, 'corr-audit-0001');
    assert.equal(events[0].result, 'accepted');
    assert.equal(events[0].did, 'did:key:z6Mkholder');
});

test('a rejected verification emits one structured event with the correlation id and the DSP error code', async () => {
    const r = await runNode(FLOW, 'dsp-iam-emit-event', {
        msg: { _iamCorrelationId: 'corr-audit-0002', _iamMode: 'enforce', iamRejected: true, payload: { 'dspace:code': 'invalid_presentation' } },
        globalCtx: new Map(),
    });
    const events = eventsOf(r);
    assert.equal(events.length, 1);
    assert.equal(events[0].correlationId, 'corr-audit-0002');
    assert.equal(events[0].result, 'rejected');
    assert.equal(events[0].code, 'invalid_presentation');
});

// structural: the correlation id comes from the request's X-Correlation-Id header
// (or is generated), and the event must never carry token material
const flow = JSON.parse(fs.readFileSync(FLOW, 'utf8'));
const prep = flow.find((n) => n.id === 'dsp-iam-prep');
const emit = flow.find((n) => n.id === 'dsp-iam-emit-event');

test('dsp-iam-prep takes the correlation id from the X-Correlation-Id header and echoes it back', () => {
    assert.match(prep.func, /reqHeaders\['x-correlation-id'\]/);
    assert.match(prep.func, /X-Correlation-Id/);
});

test('the audit event carries no token material', () => {
    for (const field of ['token', 'jwt', 'authorization', 'vp_token', 'presentation']) {
        assert.ok(!new RegExp(`\\b${field}\\b`).test(emit.func.replace(/correlationId/g, '')), `event node must not log ${field}`);
    }
});

test('dsp-iam-prep keeps a caller id that looks like one, and replaces any other', async () => {
    const cid = async (value) => {
        const headers = value === undefined ? {} : { 'x-correlation-id': value };
        const r = await runNode(FLOW, 'dsp-iam-prep', { env: {}, msg: { req: { headers } } });
        return [].concat(...r.sent, r.result).filter(Boolean)[0]._iamCorrelationId;
    };
    assert.equal(await cid('req_1.a-B'), 'req_1.a-B');
    for (const bad of [undefined, '', 'a b', 'x'.repeat(65), 'a\n{"event":"forged"}', 'eyJhbGciOi~x']) {
        assert.match(await cid(bad), /^[0-9a-f-]{36}$/, String(bad));
    }
});

// --- TC-AUD-001 extension: the issuance, revocation and OPA decision events ---
// carry the same correlation id (the full acceptance run additionally queries
// Loki on the validation cluster).

const ISSUE_FLOW = path.join(__dirname, '..', '..', 'flows', 'facis-dsp-iam-issue.json');
const ADMIN_FLOW = path.join(__dirname, '..', '..', 'flows', 'facis-dsp-iam-admin.json');
const NEG_FLOW = path.join(__dirname, '..', '..', 'flows', 'facis-dsp-negotiations.json');
const eventsNamed = (r, name) => r.warnings.map(String).filter((w) => w.includes(name)).map((w) => JSON.parse(w));

test('issuance: iam.issue emits its event with the correlation id', async () => {
    const r = await runNode(ISSUE_FLOW, 'dsp-iam-issue-emit-event', {
        msg: { _iamCorrelationId: 'corr-audit-0010', _iamIssue: { vpJwt: 'x.y.z', audience: 'https://provider.example.org' } },
        globalCtx: new Map(),
    });
    const events = eventsNamed(r, 'iam.issue');
    assert.equal(events.length, 1);
    assert.equal(events[0].event, 'iam.issue');
    assert.equal(events[0].correlationId, 'corr-audit-0010');
    assert.equal(events[0].result, 'issued');
    assert.ok(!JSON.stringify(events[0]).includes('x.y.z'), 'no token material in the event');
});

test('revocation: iam.admin.revoke emits its event with the correlation id', async () => {
    const r = await runNode(ADMIN_FLOW, 'dsp-iam-revoke-event', {
        msg: { _revoke: { correlationId: 'corr-audit-0011', result: 'revoked', id: 'cred-1', issuanceId: 'iss-1', statusEntryKnown: true, index: 5 } },
        globalCtx: new Map(),
    });
    const events = eventsNamed(r, 'iam.admin.revoke');
    assert.equal(events.length, 1);
    assert.equal(events[0].correlationId, 'corr-audit-0011');
    assert.equal(events[0].result, 'revoked');
    assert.equal(events[0].index, 5);
});

test('OPA: the negotiation permit decision is logged with the request correlation id', async () => {
    const r = await runNode(NEG_FLOW, 'dsp-neg-check-permit', {
        msg: {
            _iamCorrelationId: 'corr-audit-0012', _negId: 'neg-1',
            statusCode: 200, payload: { result: { allow: true, reason: 'ok' } },
        },
        globalCtx: new Map([['negotiations', { 'neg-1': { id: 'neg-1', state: 'REQUESTED', counterparty: 'did:web:consumer.example', offerId: 'offer:facis:net-grid-hourly:read', dataset: 'dataset:facis:net-grid-hourly' } }]]),
    });
    const events = eventsNamed(r, 'dsp.negotiation.decision');
    assert.equal(events.length, 1);
    assert.equal(events[0].correlationId, 'corr-audit-0012');
    assert.equal(events[0].result, 'allowed');
    assert.equal(events[0].negotiation, 'neg-1');
});

test('OPA unreachable: the decision event still carries the correlation id (fail closed)', async () => {
    const r = await runNode(NEG_FLOW, 'dsp-neg-check-permit', {
        msg: { _iamCorrelationId: 'corr-audit-0013', _negId: 'neg-1', statusCode: 500, payload: 'down' },
        globalCtx: new Map([['negotiations', { 'neg-1': { id: 'neg-1', state: 'REQUESTED', counterparty: 'did:web:consumer.example', offerId: 'o', dataset: 'd' } }]]),
    });
    const events = eventsNamed(r, 'dsp.negotiation.decision');
    assert.equal(events.length, 1);
    assert.equal(events[0].correlationId, 'corr-audit-0013');
    assert.equal(events[0].result, 'error');
});

test('dsp-iam-prep keeps a caller id that looks like one, and replaces any other', async () => {
    const cid = async (value) => {
        const headers = value === undefined ? {} : { 'x-correlation-id': value };
        const r = await runNode(FLOW, 'dsp-iam-prep', { env: {}, msg: { req: { headers } } });
        return [].concat(...r.sent, r.result).filter(Boolean)[0]._iamCorrelationId;
    };
    assert.equal(await cid('req_1.a-B'), 'req_1.a-B');
    for (const bad of [undefined, '', 'a b', 'x'.repeat(65), 'a\n{"event":"forged"}', 'eyJhbGciOi~x']) {
        assert.match(await cid(bad), /^[0-9a-f-]{36}$/, String(bad));
    }
});
