// SPDX-License-Identifier: Apache-2.0
/* eslint-disable */
//
// negotiation-odrl-agreement.spec.js: CR Flow D / TC-GOV-001, finalizing a
// DSP negotiation produces an odrl:Agreement instance built from the
// contract template in orce/config/contracts.json (matched via the offer's
// contractType), with the counterparty as odrl:assignee and the date-window
// + role constraints from the template. On top of #31's permit-gated flow:
// create stores REQUESTED, and the agreement is attached when
// dsp-neg-check-permit finalizes the negotiation. Runs the real func strings
// via ../harness/run-node.js.
//
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { runNode } = require('../harness/run-node.js');

const FLOW = path.join(__dirname, '..', '..', 'flows', 'facis-dsp-negotiations.json');
const CONTRACTS = path.join(__dirname, '..', '..', 'config', 'contracts.json');

const CATALOGUE = [
    {
        id: 'dataset:facis:net-grid-hourly',
        offers: [
            { id: 'offer:facis:net-grid-hourly:read', contractType: 'urn:facis:contract:net-grid-hourly:analytics-h1-2026' },
            { id: 'offer:facis:net-grid-hourly:operations-recent', contractType: 'urn:facis:contract:net-grid-hourly:operations-recent' }
        ]
    }
];

const ENV = { DSP_CONTRACTS_PATH: CONTRACTS, OCM_POLICY_URL: 'http://policy.spec.local:8080' };

// create (REQUESTED) then check-permit with an allow verdict (FINALIZED)
async function runFinalize(offerId, globalCtx) {
    globalCtx = globalCtx || new Map([['dspCatalogue', CATALOGUE]]);
    const c = await runNode(FLOW, 'dsp-neg-create', {
        env: ENV,
        msg: { payload: { counterparty: 'did:web:consumer.example.org', offerId } },
        globalCtx
    });
    const msg = c.result[0];
    msg.payload = { result: { allow: true, reason: 'ok' } };
    const r = await runNode(FLOW, 'dsp-neg-check-permit', { env: ENV, msg, globalCtx });
    return { r, negId: msg._negId, globalCtx };
}

test('finalized negotiation carries an odrl:Agreement with date + role constraints (analytics contract)', async () => {
    const { globalCtx, negId } = await runFinalize('offer:facis:net-grid-hourly:read');
    const neg = globalCtx.get('negotiations')[negId];
    assert.equal(neg.state, 'FINALIZED');
    assert.ok(neg.agreementId);

    const agr = neg.agreement;
    assert.ok(agr, 'agreement present on the finalized negotiation');
    assert.equal(agr['@type'], 'odrl:Agreement');
    assert.equal(agr['@id'], neg.agreementId);
    assert.equal(agr['odrl:assignee'], 'did:web:consumer.example.org');
    assert.equal(agr['odrl:assigner'], 'did:web:facis.city.example');

    const perm = agr['odrl:permission'][0];
    assert.equal(perm['odrl:target'], 'dataset:facis:net-grid-hourly');
    const constraints = perm['odrl:constraint'];
    const gte = constraints.find((c) => c['odrl:operator'] === 'odrl:gteq' && c['odrl:leftOperand'] === 'odrl:dateTime');
    const lte = constraints.find((c) => c['odrl:operator'] === 'odrl:lt' && c['odrl:leftOperand'] === 'odrl:dateTime');
    assert.equal(gte['odrl:rightOperand'], '2026-01-01T00:00:00Z');
    assert.equal(lte['odrl:rightOperand'], '2026-07-01T00:00:00Z');
    const role = constraints.find((c) => String(c['odrl:leftOperand']).endsWith('/role'));
    assert.equal(role['odrl:rightOperand'], 'data_analyst');
});

test('the operations contract gives the operator a different (open-ended) date window', async () => {
    const { globalCtx, negId } = await runFinalize('offer:facis:net-grid-hourly:operations-recent');
    const neg = globalCtx.get('negotiations')[negId];
    const constraints = neg.agreement['odrl:permission'][0]['odrl:constraint'];
    const dateConstraints = constraints.filter((c) => c['odrl:leftOperand'] === 'odrl:dateTime');
    assert.equal(dateConstraints.length, 1, 'open-ended: only a lower bound');
    assert.equal(dateConstraints[0]['odrl:operator'], 'odrl:gteq');
    assert.equal(dateConstraints[0]['odrl:rightOperand'], '2026-10-01T00:00:00Z');
    const role = constraints.find((c) => String(c['odrl:leftOperand']).endsWith('/role'));
    assert.equal(role['odrl:rightOperand'], 'operator');
});

test('offer without a contract template finalizes without an ODRL agreement (null)', async () => {
    const globalCtx = new Map([['dspCatalogue', [{ id: 'dataset:facis:weather-hourly', offers: [{ id: 'offer:x' }] }]]]);
    const { globalCtx: g, negId } = await runFinalize('offer:x', globalCtx);
    const neg = g.get('negotiations')[negId];
    assert.equal(neg.state, 'FINALIZED');
    assert.equal(neg.agreement, null);
});

test('create still requires counterparty + offerId (422)', async () => {
    const r = await runNode(FLOW, 'dsp-neg-create', {
        env: ENV,
        msg: { payload: {} },
        globalCtx: new Map()
    });
    assert.equal(r.result[0], null);
    assert.equal(r.result[1].statusCode, 422);
    assert.equal(r.result[1].payload['@type'], 'ContractNegotiationError');
});
