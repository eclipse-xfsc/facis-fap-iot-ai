// SPDX-License-Identifier: Apache-2.0
/* eslint-disable */
//
// iam-admin-wstack.spec.js — iam.admin: POST /iam/admin/role-offers issues a
// FapIotAiRoleCredential offer for a user (admin only, claims validated against
// the role credential schema, org_did checked against the tenant's participant
// credential in storage, offer created at the issuer, issuance recorded), and
// DELETE /iam/admin/credentials revokes a status list entry through the
// statuslist-service's real route (POST /status/{tenantId}/{listId}/revoke/{index},
// with the statusListUri host checked against DSP_TRUSTED_ISSUERS). Runs the
// committed function nodes through harness/run-node.js; the storage and issuer
// answers are fed in as the http request nodes would, while the revoke status
// call runs for real through the flow's own `http request` node against a
// local http.createServer stub (last test, same pattern as
// dsp-data-trino-harness.spec.js).
//
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const http = require('node:http');
const { runNode, loadFlow, getNode } = require('../harness/run-node.js');

const FLOW = path.join(__dirname, '..', '..', 'flows', 'facis-dsp-iam-admin.json');
const ISSUER_URL = 'http://issuer.spec.local:8080';
const STATUS_URL = 'http://status.spec.local:8080';
const STORAGE_URL = 'http://storage.spec.local:8080';
const VCT = 'https://issuer.spec.local/vct/FacisParticipantCredential';
const ORG_DID = 'did:web:participant.spec.local';
const ENV = {
    DSP_ADMIN_TOKEN: 'admin-token-for-the-spec',
    DSP_TRUSTED_ISSUERS: 'did:web:issuer.spec.local',
    DSP_ROLE_ISSUER: 'did:web:issuer.spec.local',
    IAM_ISSUER_URL: ISSUER_URL,
    IAM_STATUS_URL: STATUS_URL,
    OCM_STORAGE_URL: STORAGE_URL,
    OCM_TENANT: 'participant',
    OCM_REGION: 'EU',
    OCM_COUNTRY: 'DE',
    OCM_ACCOUNT: 'default',
    DSP_PARTICIPANT_VCT: VCT
};

async function step(nodeId, msg, env = ENV, globalCtx) {
    const r = await runNode(FLOW, nodeId, { msg, env, globalCtx });
    assert.deepEqual(r.errors, [], nodeId + ' node errors: ' + r.errors.join('; '));
    const outs = Array.isArray(r.result) ? r.result : [r.result];
    const port = outs.findIndex((m) => m);
    return { port, msg: outs[port], r };
}
const plain = (v) => JSON.parse(JSON.stringify(v));
const post = (body, token = ENV.DSP_ADMIN_TOKEN) => ({ req: { headers: token ? { authorization: 'Bearer ' + token } : {} }, payload: body });
const CLAIMS = { name: 'Local Test', email: 'local.test@example.org', org_did: ORG_DID, roles: ['data_analyst'], purposes: ['analytics'] };

// an (unsigned) SD-JWT VC as the storage service returns it: <h>.<p>.<s>~
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const participantVc = (sub) => b64u({ alg: 'ES256', typ: 'JWT' }) + '.' + b64u({ iss: 'did:web:issuer.spec.local', sub, vct: VCT, exp: Math.floor(Date.now() / 1000) + 3600 }) + '.sig~';
const storageAnswer = (sub) => ({ groups: [{ credentials: { participant: { data: participantVc(sub) } } }] });

// the issue chain up to the issuer offer request
async function upToIssuer(claims = CLAIMS, env = ENV, globalCtx) {
    const a = await step('dsp-iam-admin-auth', post(claims), env, globalCtx);
    assert.equal(a.port, 0);
    const s = await step('dsp-iam-admin-storage', a.msg, env, globalCtx);
    assert.equal(s.port, 0);
    const o = await step('dsp-iam-admin-orgcheck', Object.assign(s.msg, { statusCode: 200, payload: storageAnswer(ORG_DID) }), env, globalCtx);
    assert.equal(o.port, 0);
    return step('dsp-iam-admin-issuer', o.msg, env, globalCtx);
}

test('issue: the issuer gets its own token when one is set, never the caller\'s; it stays out of the answer', async () => {
    const without = await upToIssuer();
    assert.deepEqual(plain(without.msg.headers), { 'Content-Type': 'application/json' });
    const env = Object.assign({}, ENV, { IAM_ISSUER_TOKEN: 'issuer-token-for-the-spec\n' });
    const r = await upToIssuer(CLAIMS, env);
    assert.equal(r.msg.headers.Authorization, 'Bearer issuer-token-for-the-spec');
    for (const code of [200, 401]) {
        const done = await step('dsp-iam-admin-done', Object.assign({}, r.msg, { statusCode: code, payload: code === 200 ? { id: 'o1', offer: 'openid-credential-offer://x' } : { error: 'x' } }), env, new Map());
        assert.ok(!JSON.stringify([done.msg.headers, done.msg.payload]).includes('issuer-token'));
    }
});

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

test('issue: the constants in the flow match the credential schema files (no drift)', () => {
    const flow = loadFlow(FLOW);
    const func = getNode(flow, 'dsp-iam-admin-auth').func;
    const roleSchema = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', '..', 'schemas', 'credentials', 'FapIotAiRoleCredential.schema.json'), 'utf8'));
    const common = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', '..', 'schemas', 'credentials', 'facis-common.schema.json'), 'utf8'));
    // allowed claims = credentialSubject properties minus the holder id
    const schemaClaims = Object.keys(roleSchema.properties.credentialSubject.properties).filter((k) => k !== 'id').sort();
    const schemaRoles = common.$defs.role.enum.slice().sort();
    const schemaDidPattern = common.$defs.didWeb.pattern;
    const schemaPurposePattern = common.$defs.purpose.pattern;
    const allowed = func.match(/const ALLOWED = \[([^\]]*)\]/)[1].split(',').map((s) => s.trim().replace(/['"]/g, '')).sort();
    const roles = func.match(/const ROLES = \[([^\]]*)\]/)[1].split(',').map((s) => s.trim().replace(/['"]/g, '')).sort();
    const didMatch = func.match(/\/([^/]+)\/\.test\(claims\.org_did\)/);
    const purposeMatch = func.match(/\/([^/]+)\/\.test\(p\)/);
    assert.deepEqual(allowed, schemaClaims, 'ALLOWED must equal the schema credentialSubject properties (minus id)');
    assert.deepEqual(roles, schemaRoles, 'ROLES must equal facis-common $defs.role.enum');
    assert.equal(didMatch[1], schemaDidPattern, 'org_did pattern must equal facis-common $defs.didWeb.pattern');
    assert.equal(purposeMatch[1], schemaPurposePattern, 'purposes pattern must equal facis-common $defs.purpose.pattern');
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
    let o = await step('dsp-iam-admin-orgcheck', Object.assign(s.msg, { statusCode: 500, payload: '' }));
    assert.equal(o.port, 1);
    assert.equal(o.msg.statusCode, 502);
    o = await step('dsp-iam-admin-orgcheck', Object.assign(s.msg, { statusCode: 200, payload: { groups: [] } }));
    assert.equal(o.port, 1);
    assert.equal(o.msg.statusCode, 500);
    assert.equal(o.msg.payload['dspace:code'], 'no_credential');
    o = await step('dsp-iam-admin-orgcheck', Object.assign(s.msg, { statusCode: 200, payload: storageAnswer('did:web:other.spec.local') }));
    assert.equal(o.port, 1);
    assert.equal(o.msg.statusCode, 403);
    assert.equal(o.msg.payload['dspace:code'], 'org_mismatch');
    o = await step('dsp-iam-admin-orgcheck', Object.assign(s.msg, { statusCode: 200, payload: storageAnswer(ORG_DID) }));
    assert.equal(o.port, 0);
});

test('issue: the offer request carries the configuration derived from the checked roles; a mismatching configuration -> 422', async () => {
    const i = await upToIssuer(CLAIMS);
    assert.equal(i.port, 0);
    assert.equal(i.msg.method, 'POST');
    assert.equal(i.msg.url, ISSUER_URL + '/offers');
    assert.deepEqual(plain(i.msg.payload), { roles: ['data_analyst'], claims: CLAIMS, configuration: 'DataAnalystRoleCredential' });
    // a configuration naming another credential type than the checked roles -> 422 (the caller cannot pick the type)
    const bad = await step('dsp-iam-admin-auth', post(Object.assign({ configuration: 'AdministratorRoleCredential' }, CLAIMS)));
    assert.equal(bad.port, 1);
    assert.equal(bad.msg.statusCode, 422);
    assert.equal(bad.msg.payload['dspace:code'], 'invalid_request');
    // the matching configuration is accepted and forwarded
    const ok = await upToIssuer(Object.assign({ configuration: 'DataAnalystRoleCredential' }, CLAIMS));
    assert.equal(ok.msg.payload.configuration, 'DataAnalystRoleCredential');
    // several roles -> the multi-role configuration
    const multi = await upToIssuer(Object.assign({}, CLAIMS, { roles: ['data_analyst', 'operator'] }));
    assert.equal(multi.msg.payload.configuration, 'FapIotAiRoleCredential');
});

test('issue: the issuer answer becomes a 201 with the offer link and id, and the issuance is recorded; a failure -> 502', async () => {
    const globalCtx = new Map();
    const i = await upToIssuer(CLAIMS, ENV, globalCtx);
    const d = await step('dsp-iam-admin-done', Object.assign(i.msg, { statusCode: 200, payload: { id: 'o1', offer: 'openid-credential-offer://?credential_offer=x', qr: 'svg', configuration: 'DataAnalystRoleCredential', title: 'Data analyst role credential' } }), ENV, globalCtx);
    assert.equal(d.msg.statusCode, 201);
    assert.equal(d.msg.payload.status, 'offered');
    assert.equal(d.msg.payload.id, 'o1');
    assert.equal(d.msg.payload.offer, 'openid-credential-offer://?credential_offer=x');
    assert.ok(d.msg.payload.correlationId);
    assert.ok(!JSON.stringify(d.msg.payload).includes('local.test@example.org'), 'claims are not echoed');
    const issued = globalCtx.get('iamAdminIssuances');
    assert.equal(issued.length, 1);
    assert.equal(issued[0].id, 'o1');
    assert.equal(issued[0].org_did, ORG_DID);
    assert.deepEqual(issued[0].roles, ['data_analyst']);
    // when the issuer's answer carries the status entry, it is recorded too
    const i2 = await upToIssuer(CLAIMS, ENV, globalCtx);
    const d2 = await step('dsp-iam-admin-done', Object.assign(i2.msg, { statusCode: 200, payload: { id: 'o2', offer: 'openid-credential-offer://?credential_offer=y', statusListUri: 'https://issuer.spec.local/api/status/123', listId: 123, index: 7 } }), ENV, globalCtx);
    assert.equal(d2.msg.statusCode, 201);
    const rec2 = globalCtx.get('iamAdminIssuances').find((x) => x.id === 'o2');
    assert.equal(rec2.statusListUri, 'https://issuer.spec.local/api/status/123');
    assert.equal(rec2.listId, 123);
    assert.equal(rec2.index, 7);
    const bad = await step('dsp-iam-admin-done', Object.assign(i.msg, { statusCode: 400, payload: { error: 'unknown role' } }));
    assert.equal(bad.msg.statusCode, 502);
    assert.equal(bad.msg.payload.error, 'issuance_failed');
});

test('issue: the event is logged with the correlation id and without personal data', async () => {
    const i = await upToIssuer(CLAIMS);
    const d = await step('dsp-iam-admin-done', Object.assign(i.msg, { statusCode: 200, payload: { id: 'o1', offer: 'openid-credential-offer://?x' } }));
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

test('revoke: admin only, config and body validated; the revoke POST matches the statuslist-service route', async () => {
    const body = { statusListUri: 'https://issuer.spec.local/api/status/123', index: 7 };
    for (const m of [post(body, ''), post(body, 'wrong')]) {
        const r = await step('dsp-iam-revoke-auth', m);
        assert.equal(r.port, 1);
        assert.equal(r.msg.statusCode, 401);
    }
    let r = await step('dsp-iam-revoke-auth', post(body), Object.assign({}, ENV, { IAM_STATUS_URL: '' }));
    assert.equal(r.port, 1);
    assert.equal(r.msg.statusCode, 500);
    r = await step('dsp-iam-revoke-auth', post(body), Object.assign({}, ENV, { DSP_ROLE_ISSUER: '' }));
    assert.equal(r.port, 1);
    assert.equal(r.msg.statusCode, 500);
    for (const bad of [null, {},
        { statusListUri: 'http://issuer.spec.local/api/status/123', index: 0 },            // not https
        { statusListUri: 'https://rogue.spec.local/api/status/123', index: 0 },             // role issuer host mismatch
        { statusListUri: 'https://issuer.spec.local/api/status/abc', index: 0 },             // non-integer list id
        { statusListUri: 'https://issuer.spec.local/api/status/other/123', index: 0 },       // another tenant/list path
        { statusListUri: 'https://issuer.spec.local/api/status/123', index: -1 },            // bad index
        { statusListUri: 'https://issuer.spec.local/api/status/123', index: 1e21 },          // not a safe integer
        { statusListUri: 'https://issuer.spec.local/', index: 0 }]) {                        // no list id
        r = await step('dsp-iam-revoke-auth', post(bad));
        assert.equal(r.port, 1, JSON.stringify(bad));
        assert.equal(r.msg.statusCode, 422);
    }
    // untrusted-issuer code for the host check
    r = await step('dsp-iam-revoke-auth', post({ statusListUri: 'https://rogue.spec.local/api/status/123', index: 0 }));
    assert.equal(r.msg.payload['dspace:code'], 'untrusted_issuer');
    // valid -> POST /status/{tenantId}/{listId}/revoke/{index} (statuslist-service design), empty body
    r = await step('dsp-iam-revoke-auth', post(body));
    assert.equal(r.port, 0);
    assert.equal(r.msg.method, 'POST');
    assert.equal(r.msg.url, STATUS_URL + '/status/participant/123/revoke/7');
    assert.equal(r.msg.payload, '');
});

test('revoke: 200 (RevokeResult) -> revoked, else 502; the event is logged with the correlation id', async () => {
    const a = await step('dsp-iam-revoke-auth', post({ statusListUri: 'https://issuer.spec.local/api/status/123', index: 7 }));
    const d = await step('dsp-iam-revoke-done', Object.assign(a.msg, { statusCode: 200, payload: { tenantId: 'participant', listId: 123, index: 7, status: 'revoked' } }));
    assert.equal(d.msg.statusCode, 200);
    assert.equal(d.msg.payload.status, 'revoked');
    assert.equal(d.msg.payload.id, '123');
    assert.equal(d.msg.payload.index, 7);
    const r = await runNode(FLOW, 'dsp-iam-revoke-event', { msg: d.msg, env: ENV });
    const ev = JSON.parse(r.warnings[0]);
    assert.equal(ev.event, 'iam.admin.revoke');
    assert.equal(ev.result, 'revoked');
    assert.equal(ev.id, '123');
    assert.equal(ev.index, 7);
    const bad = await step('dsp-iam-revoke-done', Object.assign(a.msg, { statusCode: 400, payload: { message: 'no such index', status: 400 } }));
    assert.equal(bad.msg.statusCode, 502);
    assert.equal(bad.msg.payload.error, 'revocation_failed');
});

test('revoke: the real http request node POSTs /status/{tenantId}/{listId}/revoke/{index} to a live stub on 127.0.0.1', async () => {
    // The stub records every request; IAM_STATUS_URL points at it, so the
    // flow's own `http request` node (dsp-iam-revoke-http, run through
    // run-node.js) performs the actual wire call — the test covers the real
    // method/path/empty-body, not a hand-built URL.
    const seen = [];
    let stubStatus = 200;
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            seen.push({ method: req.method, url: req.url, body });
            res.setHeader('Content-Type', 'application/json');
            if (stubStatus === 200) {
                res.end(JSON.stringify({ tenantId: 'participant', listId: 123, index: 7, status: 'revoked' }));
            } else {
                res.statusCode = stubStatus;
                res.end(JSON.stringify({ message: 'no such status entry' }));
            }
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const env = Object.assign({}, ENV, { IAM_STATUS_URL: 'http://127.0.0.1:' + server.address().port });
    const body = { statusListUri: 'https://issuer.spec.local/api/status/123', index: 7 };
    try {
        // auth builds the revoke POST, the http request node performs it for real
        const a = await step('dsp-iam-revoke-auth', post(body), env);
        assert.equal(a.port, 0);
        const h = await step('dsp-iam-revoke-http', a.msg, env);
        assert.equal(h.port, 0);
        assert.equal(h.msg.statusCode, 200);
        assert.equal(seen.length, 1);
        assert.equal(seen[0].method, 'POST');
        assert.equal(seen[0].url, '/status/participant/123/revoke/7');
        assert.equal(seen[0].body, '');
        // the stub's 200 (RevokeResult) comes out as 200 {status:'revoked'}
        const d = await step('dsp-iam-revoke-done', h.msg, env);
        assert.equal(d.msg.statusCode, 200);
        assert.equal(d.msg.payload.status, 'revoked');
        assert.equal(d.msg.payload.id, '123');
        assert.equal(d.msg.payload.index, 7);
        assert.ok(d.msg.payload.correlationId);
        // a 404 from the status list service comes out as 502 revocation_failed
        stubStatus = 404;
        const a2 = await step('dsp-iam-revoke-auth', post(body), env);
        const h2 = await step('dsp-iam-revoke-http', a2.msg, env);
        assert.equal(h2.msg.statusCode, 404);
        const d2 = await step('dsp-iam-revoke-done', h2.msg, env);
        assert.equal(d2.msg.statusCode, 502);
        assert.equal(d2.msg.payload.error, 'revocation_failed');
        assert.equal(seen.length, 2);
        assert.equal(seen[1].method, 'POST');
        assert.equal(seen[1].url, '/status/participant/123/revoke/7');
    } finally {
        server.close();
    }
});

test('revoke: tied to the issuance record when the status entry is known; two credentials on one list stay revocable; unknown index -> 422 index_mismatch', async () => {
    const globalCtx = new Map();
    // two issuances on the SAME status list (indexes 5 and 7 on list 123)
    globalCtx.set('iamAdminIssuances', [
        { id: 'o5', org_did: ORG_DID, roles: ['data_analyst'], statusListUri: 'https://issuer.spec.local/api/status/123', listId: 123, index: 5, at: '2026-12-07T00:00:00.000Z' },
        { id: 'o7', org_did: ORG_DID, roles: ['data_analyst'], statusListUri: 'https://issuer.spec.local/api/status/123', listId: 123, index: 7, at: '2026-12-07T00:01:00.000Z' }
    ]);
    const body = { statusListUri: 'https://issuer.spec.local/api/status/123', index: 7 };
    // index 7 -> tied to record o7
    const a = await step('dsp-iam-revoke-auth', post(body), ENV, globalCtx);
    assert.equal(a.port, 0);
    assert.equal(a.msg._revoke.issuanceId, 'o7');
    assert.equal(a.msg._revoke.statusEntryKnown, true);
    // the other credential on the same list (index 5) is still revocable
    const a5 = await step('dsp-iam-revoke-auth', post({ statusListUri: body.statusListUri, index: 5 }), ENV, globalCtx);
    assert.equal(a5.port, 0);
    assert.equal(a5.msg._revoke.issuanceId, 'o5');
    // an index that no record on this list carries -> 422
    const bad = await step('dsp-iam-revoke-auth', post({ statusListUri: body.statusListUri, index: 8 }), ENV, globalCtx);
    assert.equal(bad.port, 1);
    assert.equal(bad.msg.statusCode, 422);
    assert.equal(bad.msg.payload['dspace:code'], 'index_mismatch');
    // a 200 from the status service marks only the matching record revoked
    const d = await step('dsp-iam-revoke-done', Object.assign(a.msg, { statusCode: 200, payload: { tenantId: 'participant', listId: 123, index: 7, status: 'revoked' } }), ENV, globalCtx);
    assert.equal(d.msg.statusCode, 200);
    const recs = globalCtx.get('iamAdminIssuances');
    assert.equal(recs.find((x) => x.id === 'o7').revoked, true);
    assert.ok(recs.find((x) => x.id === 'o7').revokedAt);
    assert.equal(recs.find((x) => x.id === 'o5').revoked, undefined);
    // the event carries the tie
    const r = await runNode(FLOW, 'dsp-iam-revoke-event', { msg: d.msg, env: ENV });
    const ev = JSON.parse(r.warnings[0]);
    assert.equal(ev.issuance, 'o7');
    assert.equal(ev.statusEntryKnown, true);
    // known limit: no status entry in the records -> the revoke still proceeds,
    // only the trusted-host check applies
    const empty = new Map();
    const a2 = await step('dsp-iam-revoke-auth', post(body), ENV, empty);
    assert.equal(a2.port, 0);
    assert.equal(a2.msg._revoke.statusEntryKnown, false);
    assert.equal(a2.msg._revoke.issuanceId, undefined);
});
