/* eslint-disable */
//
// negotiation-odrl-agreement.spec.js — CR Flow D / TC-GOV-001: finalizing a
// DSP negotiation produces an odrl:Agreement instance built from the
// contract template in orce/config/contracts.json (matched via the offer's
// contractType), with the counterparty as odrl:assignee and the date-window
// + role constraints from the template. Runs the real dsp-neg-create func
// string via ../harness/run-node.js.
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

function runCreate(offerId, globalCtx) {
    return runNode(FLOW, 'dsp-neg-create', {
        env: { DSP_CONTRACTS_PATH: CONTRACTS },
        msg: { payload: { counterparty: 'did:web:consumer.example.org', offerId } },
        globalCtx: globalCtx || new Map([['dspCatalogue', CATALOGUE]])
    });
}

test('finalized negotiation carries an odrl:Agreement with date + role constraints (analytics contract)', async () => {
    const globalCtx = new Map([['dspCatalogue', CATALOGUE]]);
    const r = await runCreate('offer:facis:net-grid-hourly:read', globalCtx);
    assert.equal(r.result[0].statusCode, 202);
    const neg = globalCtx.get('negotiations')[r.result[0].payload.negotiationId];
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
    const lte = constraints.find((c) => c['odrl:operator'] === 'odrl:lteq' && c['odrl:leftOperand'] === 'odrl:dateTime');
    assert.equal(gte['odrl:rightOperand'], '2026-01-01T00:00:00Z');
    assert.equal(lte['odrl:rightOperand'], '2026-07-01T00:00:00Z');
    const role = constraints.find((c) => String(c['odrl:leftOperand']).endsWith('/role'));
    assert.equal(role['odrl:rightOperand'], 'data_analyst');
});

test('the operations contract gives the operator a different (open-ended) date window', async () => {
    const globalCtx = new Map([['dspCatalogue', CATALOGUE]]);
    const r = await runCreate('offer:facis:net-grid-hourly:operations-recent', globalCtx);
    const neg = globalCtx.get('negotiations')[r.result[0].payload.negotiationId];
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
    const r = await runCreate('offer:x', globalCtx);
    const neg = globalCtx.get('negotiations')[r.result[0].payload.negotiationId];
    assert.equal(neg.state, 'FINALIZED');
    assert.equal(neg.agreement, null);
});

test('create still requires counterparty + offerId (422)', async () => {
    const r = await runNode(FLOW, 'dsp-neg-create', {
        env: { DSP_CONTRACTS_PATH: CONTRACTS },
        msg: { payload: {} },
        globalCtx: new Map()
    });
    assert.equal(r.result[0].statusCode, 422);
    assert.equal(r.result[0].payload['@type'], 'ContractNegotiationError');
});
