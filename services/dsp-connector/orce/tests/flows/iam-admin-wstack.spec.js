/* eslint-disable */
//
// iam-admin-wstack.spec.js — iam.admin: POST /iam/admin/role-offers issues a
// FapIotAiRoleCredential offer for a user (admin only, claims validated against
// the role credential schema, org_did checked against the tenant's participant
// credential in storage, offer created at the issuer), and DELETE
// /iam/admin/credentials revokes a status list entry. Runs the committed
// function nodes through harness/run-node.js; the storage, issuer and status
// list answers are fed in as the http request nodes would.
//
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { runNode } = require('../harness/run-node.js');

const FLOW = path.join(__dirname, '..', '..', 'flows', 'facis-dsp-iam-admin.json');
const ISSUER_URL = 'http://issuer.spec.local:8080';
const STATUS_URL = 'http://status.spec.local:8080';
const STORAGE_URL = 'http://storage.spec.local:8080';
const VCT = 'https://issuer.spec.local/vct/FacisParticipantCredential';
const ORG_DID = 'did:web:participant.spec.local';
const ENV = {
    DSP_ADMIN_TOKEN: 'admin-token-for-the-spec',
    IAM_ISSUER_URL: ISSUER_URL,
    IAM_STATUS_URL: STATUS_URL,
    OCM_STORAGE_URL: STORAGE_URL,
    OCM_TENANT: 'participant',
    OCM_REGION: 'EU',
    OCM_COUNTRY: 'DE',
    OCM_ACCOUNT: 'default',
    DSP_PARTICIPANT_VCT: VCT
};

async function step(nodeId, msg, env = ENV) {
    const r = await runNode(FLOW, nodeId, { msg, env });
    assert.deepEqual(r.errors, [], nodeId + ' node errors: ' + r.errors.join('; '));
    const outs = Array.isArray(r.result) ? r.result : [r.result];
    const port = outs.findIndex((m) => m);
    return { port, msg: outs[port] };
}
const plain = (v) => JSON.parse(JSON.stringify(v));
const post = (body, token = ENV.DSP_ADMIN_TOKEN) => ({ req: { headers: token ? { authorization: 'Bearer ' + token } : {} }, payload: body });
const CLAIMS = { name: 'Local Test', email: 'local.test@example.org', org_did: ORG_DID, roles: ['data_analyst'], purposes: ['analytics'] };

// an (unsigned) SD-JWT VC as the storage service returns it: <h>.<p>.<s>~
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const participantVc = (sub) => b64u({ alg: 'ES256', typ: 'JWT' }) + '.' + b64u({ iss: 'did:web:issuer.spec.local', sub, vct: VCT, exp: Math.floor(Date.now() / 1000) + 3600 }) + '.sig~';
const storageAnswer = (sub) => ({ groups: [{ credentials: { participant: { data: participantVc(sub) } } }] });

// the issue chain up to the issuer offer request
async function upToIssuer(claims = CLAIMS, env = ENV) {
    const a = await step('dsp-iam-admin-auth', post(claims), env);
    assert.equal(a.port, 0);
    const s = await step('dsp-iam-admin-storage', a.msg, env);
    assert.equal(s.port, 0);
    const o = await step('dsp-iam-admin-orgcheck', Object.assign(s.msg, { statusCode: 200, payload: storageAnswer(ORG_DID) }), env);
    assert.equal(o.port, 0);
    return step('dsp-iam-admin-issuer', o.msg, env);
}

test('issue: admin only — no token, a wrong token, or no DSP_ADMIN_TOKEN configured -> 401', async () => {
    for (const [m, env] of [[post(CLAIMS, ''), ENV], [post(CLAIMS, 'wrong'), ENV],
        [post(CLAIMS, 'anything'), Object.assign({}, ENV, { DSP_ADMIN_TOKEN: '' })]]) {
        const r = await step('dsp-iam-admin-auth', m, env);
        assert.equal(r.port, 1);
        assert.equal(r.msg.statusCode, 401);
    }
});

test('issue: config missing -> 500 fail closed', async () => {
    const r = await step('dsp-iam-admin-auth', post(CLAIMS), Object.assign({}, ENV, { IAM_ISSUER_URL: '' }));
    assert.equal(r.port, 1);
    assert.equal(r.msg.statusCode, 500);
    assert.equal(r.msg.payload['dspace:code'], 'config_missing');
});

test('issue: claims are validated against the role credential schema -> 422', async () => {
    const bad = [
        Object.assign({}, CLAIMS, { name: '' }),
        Object.assign({}, CLAIMS, { email: 'not-an-email' }),
        Object.assign({}, CLAIMS, { org_did: 'did:key:z6Mk' }),
        Object.assign({}, CLAIMS, { roles: [] }),
        Object.assign({}, CLAIMS, { roles: ['root'] }),
        Object.assign({}, CLAIMS, { roles: ['data_analyst', 'data_analyst'] }),
        Object.assign({}, CLAIMS, { purposes: ['Not A Code'] }),
        Object.assign({}, CLAIMS, { ssn: '123' }),
        null
    ];
    for (const claims of bad) {
        const r = await step('dsp-iam-admin-auth', post(claims));
        assert.equal(r.port, 1, JSON.stringify(claims));
        assert.equal(r.msg.statusCode, 422);
        assert.equal(r.msg.payload['dspace:code'], 'invalid_request');
    }
});

test('issue: the storage DCQL query is built for the tenant', async () => {
    const a = await step('dsp-iam-admin-auth', post(CLAIMS));
    assert.equal(a.port, 0);
    const s = await step('dsp-iam-admin-storage', a.msg);
    assert.equal(s.port, 0);
    assert.equal(s.msg.method, 'POST');
    assert.equal(s.msg.url, STORAGE_URL + '/v1/tenants/participant/storage/EU/DE/default/credentials');
    assert.deepEqual(plain(s.msg.payload), { credentials: [{ id: 'participant', format: 'dc+sd-jwt', meta: { vct_values: [VCT] } }] });
});

test('issue: org_did must be the sub of the tenant participant credential', async () => {
    const a = await step('dsp-iam-admin-auth', post(CLAIMS));
    const s = await step('dsp-iam-admin-storage', a.msg);
    // storage error -> 502
    let o = await step('dsp-iam-admin-orgcheck', Object.assign(s.msg, { statusCode: 500, payload: '' }));
    assert.equal(o.port, 1);
    assert.equal(o.msg.statusCode, 502);
    // no credential -> 500 no_credential
    o = await step('dsp-iam-admin-orgcheck', Object.assign(s.msg, { statusCode: 200, payload: { groups: [] } }));
    assert.equal(o.port, 1);
    assert.equal(o.msg.statusCode, 500);
    assert.equal(o.msg.payload['dspace:code'], 'no_credential');
    // another organisation's credential -> 403 org_mismatch
    o = await step('dsp-iam-admin-orgcheck', Object.assign(s.msg, { statusCode: 200, payload: storageAnswer('did:web:other.spec.local') }));
    assert.equal(o.port, 1);
    assert.equal(o.msg.statusCode, 403);
    assert.equal(o.msg.payload['dspace:code'], 'org_mismatch');
    // the right one -> issuer request
    o = await step('dsp-iam-admin-orgcheck', Object.assign(s.msg, { statusCode: 200, payload: storageAnswer(ORG_DID) }));
    assert.equal(o.port, 0);
});

test('issue: the issuer offer request carries roles and claims, and the optional configuration', async () => {
    const i = await upToIssuer(CLAIMS);
    assert.equal(i.port, 0);
    assert.equal(i.msg.method, 'POST');
    assert.equal(i.msg.url, ISSUER_URL + '/offers');
    assert.deepEqual(plain(i.msg.payload), { roles: ['data_analyst'], claims: CLAIMS });
    const withConf = await upToIssuer(Object.assign({ configuration: 'DataAnalystRoleCredential' }, CLAIMS));
    assert.deepEqual(plain(withConf.msg.payload), { roles: ['data_analyst'], claims: CLAIMS, configuration: 'DataAnalystRoleCredential' });
});

test('issue: the issuer answer becomes a 201 with the offer link; a failure -> 502', async () => {
    const i = await upToIssuer(CLAIMS);
    const d = await step('dsp-iam-admin-done', Object.assign(i.msg, { statusCode: 200, payload: { id: 'o1', offer: 'openid-credential-offer://?credential_offer=x', qr: 'svg', configuration: 'DataAnalystRoleCredential', title: 'Data analyst role credential' } }));
    assert.equal(d.msg.statusCode, 201);
    assert.equal(d.msg.payload.status, 'offered');
    assert.equal(d.msg.payload.offer, 'openid-credential-offer://?credential_offer=x');
    assert.equal(d.msg.payload.configuration, 'DataAnalystRoleCredential');
    assert.ok(d.msg.payload.correlationId);
    assert.ok(!JSON.stringify(d.msg.payload).includes('local.test@example.org'), 'claims are not echoed');
    const bad = await step('dsp-iam-admin-done', Object.assign(i.msg, { statusCode: 400, payload: { error: 'unknown role' } }));
    assert.equal(bad.msg.statusCode, 502);
    assert.equal(bad.msg.payload.error, 'issuance_failed');
});

test('issue: the event is logged with the correlation id and without personal data', async () => {
    const i = await upToIssuer(CLAIMS);
    const d = await step('dsp-iam-admin-done', Object.assign(i.msg, { statusCode: 200, payload: { offer: 'openid-credential-offer://?x' } }));
    const r = await runNode(FLOW, 'dsp-iam-admin-event', { msg: d.msg, env: ENV });
    const ev = JSON.parse(r.warnings[0]);
    assert.equal(ev.event, 'iam.admin.issue');
    assert.equal(ev.result, 'offered');
    assert.equal(ev.org_did, ORG_DID);
    assert.deepEqual(ev.roles, ['data_analyst']);
    assert.equal(ev.correlationId, d.msg.payload.correlationId);
    assert.ok(!JSON.stringify(ev).includes('local.test@example.org'), 'name/email are never logged');
    assert.equal(r.result._admin, undefined);
});

test('revoke: admin only, config and body validated; the status PUT is built', async () => {
    const body = { statusListUri: 'https://issuer.spec.local/api/status/abc123', index: 7 };
    // no / wrong token -> 401
    for (const m of [post(body, ''), post(body, 'wrong')]) {
        const r = await step('dsp-iam-revoke-auth', m);
        assert.equal(r.port, 1);
        assert.equal(r.msg.statusCode, 401);
    }
    // no IAM_STATUS_URL -> 500
    let r = await step('dsp-iam-revoke-auth', post(body), Object.assign({}, ENV, { IAM_STATUS_URL: '' }));
    assert.equal(r.port, 1);
    assert.equal(r.msg.statusCode, 500);
    // bad bodies -> 422
    for (const bad of [null, {}, { statusListUri: 'http://x/api/status/a', index: 0 }, { statusListUri: 'https://x/api/status/a', index: -1 }, { statusListUri: 'https://x/api/status/a', index: '1' }, { statusListUri: 'https://x/', index: 0 }]) {
        r = await step('dsp-iam-revoke-auth', post(bad));
        assert.equal(r.port, 1, JSON.stringify(bad));
        assert.equal(r.msg.statusCode, 422);
    }
    // valid -> PUT to the status list service
    r = await step('dsp-iam-revoke-auth', post(body));
    assert.equal(r.port, 0);
    assert.equal(r.msg.method, 'PUT');
    assert.equal(r.msg.url, STATUS_URL + '/v1/tenants/participant/status/abc123');
    assert.deepEqual(plain(r.msg.payload), { index: 7, revoked: true });
});

test('revoke: 200 -> revoked, else 502; the event is logged with the correlation id', async () => {
    const a = await step('dsp-iam-revoke-auth', post({ statusListUri: 'https://issuer.spec.local/api/status/abc123', index: 7 }));
    const d = await step('dsp-iam-revoke-done', Object.assign(a.msg, { statusCode: 200, payload: { ok: true } }));
    assert.equal(d.msg.statusCode, 200);
    assert.deepEqual(plain(d.msg.payload), { status: 'revoked', id: 'abc123', index: 7, correlationId: d.msg.payload.correlationId });
    const r = await runNode(FLOW, 'dsp-iam-revoke-event', { msg: d.msg, env: ENV });
    const ev = JSON.parse(r.warnings[0]);
    assert.equal(ev.event, 'iam.admin.revoke');
    assert.equal(ev.result, 'revoked');
    assert.equal(ev.id, 'abc123');
    assert.equal(ev.index, 7);
    const bad = await step('dsp-iam-revoke-done', Object.assign(a.msg, { statusCode: 500, payload: 'err' }));
    assert.equal(bad.msg.statusCode, 502);
    assert.equal(bad.msg.payload.error, 'revocation_failed');
});
