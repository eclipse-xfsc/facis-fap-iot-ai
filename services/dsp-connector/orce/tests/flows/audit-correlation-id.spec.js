// TC-AUD-001 (local evidence): every IAM verification decision is emitted as a
// structured JSON event carrying the request's correlation id, so an operator can
// find a decision in the pod logs by the id from the X-Correlation-Id response
// header (FR-IAM-010). Final acceptance additionally requires one full acceptance
// run queried on the log stack of the validation cluster.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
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
