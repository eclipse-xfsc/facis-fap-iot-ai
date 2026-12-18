// SPDX-License-Identifier: Apache-2.0
/* eslint-disable */
//
// iam-verify-wstack.spec.js — inbound presentations (iam.verify). The
// counterparty's Bearer token is an SD-JWT VC presentation with key binding:
//   - dsp-iam-prep checks the key binding (signature by cnf.jwk, sd_hash),
//     the disclosures, audience, freshness, nonce replay and the credential;
//   - the W-Stack crypto provider checks the issuer's signature;
//   - the status list token and the participant's DID document are checked
//     last: revocation, and the holder key belongs to the participant's DID.
// Every failure is fail closed (401). Runs the committed function nodes
// through harness/run-node.js; the HTTP answers are fed in as the http
// request nodes would.
//
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { runNode } = require('../harness/run-node.js');
const F = require('../harness/sdjwt-fixtures.js');

const FLOW = path.join(__dirname, '..', '..', 'flows', 'facis-dsp-iam-verify.json');

// run one node; returns { port, msg } for the output that fired
async function step(nodeId, msg, env = F.ENV, globalCtx = new Map()) {
    const r = await runNode(FLOW, nodeId, { msg, env, globalCtx });
    assert.deepEqual(r.errors, [], nodeId + ' node errors: ' + r.errors.join('; '));
    const outs = Array.isArray(r.result) ? r.result : [r.result];
    const port = outs.findIndex((m) => m);
    return { port, msg: outs[port], globalCtx };
}
const code = (m) => m.payload && m.payload['dspace:code'];

// the whole chain with the HTTP answers a healthy W-Stack and did:web give
async function chain(token, opts = {}) {
    const g = opts.globalCtx || new Map();
    let r = await step('dsp-iam-prep', F.bearer(token), F.ENV, g);
    if (r.port !== 0) return r;
    r = await step('dsp-iam-trusted-issuer', r.msg, F.ENV, g);
    if (r.port !== 0) return r;
    r = await step('dsp-iam-prep-vp-ocm', r.msg, F.ENV, g);
    if (r.port !== 0) return r;
    const vp = r.msg._iamVp;
    r.msg.statusCode = opts.cpStatus || 200;
    r.msg.payload = opts.cpAnswer || { valid: true, disclosedCredential: { iss: vp.issuer, sub: vp.holderDid } };
    r = await step('dsp-iam-check-vp-ocm', r.msg, F.ENV, g);
    if (r.port !== 0) return r;
    r.msg.statusCode = 200;
    r.msg.payload = 'statusToken' in opts ? opts.statusToken : F.statusListToken();
    r = await step('dsp-iam-resolve-dids', r.msg, F.ENV, g);
    const docs = { [F.ISSUER_DID]: F.issuerDoc(), [F.PARTICIPANT_DID]: opts.participantDoc || F.participantDoc() };
    while (r.port === 0) {
        r.msg.statusCode = 200;
        r.msg.payload = docs[r.msg._iamDidPending];
        r = await step('dsp-iam-resolve-dids', r.msg, F.ENV, g);
    }
    if (r.port !== 1) return r;
    return step('dsp-iam-check-status-list', r.msg, opts.env || F.ENV, g);
}

test('a valid presentation passes the whole chain: identity is the participant DID with its roles, the nonce is spent', async () => {
    const g = new Map();
    const token = F.presentation({ nonce: 'nonce-valid-0000000001' });
    const r = await chain(token, { globalCtx: g });
    assert.equal(r.port, 0);
    assert.equal(r.msg.iamRejected, false);
    assert.deepEqual(JSON.parse(JSON.stringify(r.msg.identity)), { did: F.PARTICIPANT_DID, roles: ['data_consumer'], issuer: F.ISSUER_DID, legalName: 'Example Participant' });
    assert.ok(g.get('iamNonceCache').has('nonce-valid-0000000001'));
    assert.deepEqual(JSON.parse(JSON.stringify(r.msg.payload)), { request: 'body' }, 'the caller payload is restored');
});

test('replay: the same presentation a second time -> 401 replay_detected', async () => {
    const g = new Map();
    const token = F.presentation({ nonce: 'nonce-replay-000000001' });
    assert.equal((await chain(token, { globalCtx: g })).port, 0);
    const again = await step('dsp-iam-prep', F.bearer(token), F.ENV, g);
    assert.equal(again.port, 1);
    assert.equal(code(again.msg), 'replay_detected');
});

test('a presentation refused later does not spend its nonce (no denial of service by bad tokens)', async () => {
    const g = new Map();
    const token = F.presentation({ nonce: 'nonce-unspent-00000001' });
    const r = await chain(token, { globalCtx: g, cpAnswer: { valid: false } });
    assert.equal(code(r.msg), 'invalid_signature');
    assert.ok(!(g.get('iamNonceCache') || new Map()).has('nonce-unspent-00000001'));
});

test('key binding signed by another key than the credential binds -> 401 holder_binding_failed', async () => {
    const r = await step('dsp-iam-prep', F.bearer(F.presentation({ kbKey: F.keys.other })));
    assert.equal(r.port, 1);
    assert.equal(code(r.msg), 'holder_binding_failed');
});

test('key binding that does not cover the presented disclosures -> 401 invalid_presentation', async () => {
    const c = F.credential();
    const r = await step('dsp-iam-prep', F.bearer(F.presentation({ credential: c, discs: [c.discs[0]] })));
    assert.equal(code(r.msg), 'invalid_presentation');
});

test('a disclosure the issuer did not commit to -> 401 invalid_presentation', async () => {
    const c = F.credential();
    const extra = F.b64u(['salt-x', 'participantRoles', ['data_provider']]);
    const discs = [c.discs[0], extra];
    const kbHash = F.sha256(c.ijwt + '~' + discs.map((d) => d + '~').join(''));
    const token = F.presentation({ credential: c, discs, kb: { sd_hash: kbHash } });
    assert.equal(code((await step('dsp-iam-prep', F.bearer(token))).msg), 'invalid_presentation');
});

test('no Bearer, not an SD-JWT presentation, no key binding -> 401', async () => {
    assert.equal(code((await step('dsp-iam-prep', { req: { headers: {} }, payload: {} })).msg), 'missing_authorization');
    assert.equal(code((await step('dsp-iam-prep', F.bearer('eyJhbGciOiJFUzI1NiJ9.e30.sig'))).msg), 'invalid_presentation');
    const c = F.credential();
    assert.equal(code((await step('dsp-iam-prep', F.bearer(c.ijwt + '~' + c.discs.join('~') + '~'))).msg), 'invalid_presentation');
});

test('audience, freshness and nonce of the key binding are enforced', async () => {
    assert.equal(code((await step('dsp-iam-prep', F.bearer(F.presentation({ kb: { aud: 'https://someone.else/dsp' } })))).msg), 'invalid_audience');
    const old = Math.floor(Date.now() / 1000) - 3600;
    assert.equal(code((await step('dsp-iam-prep', F.bearer(F.presentation({ kb: { iat: old } })))).msg), 'token_expired');
    assert.equal(code((await step('dsp-iam-prep', F.bearer(F.presentation({ kb: { nonce: 'short' } })))).msg), 'invalid_presentation');
});

test('the credential must be a participant credential, valid, naming a did:web participant, with a status entry', async () => {
    const t = (claims) => step('dsp-iam-prep', F.bearer(F.presentation({ claims })));
    assert.equal(code((await t({ vct: 'https://issuer.spec.local/vct/Other' })).msg), 'invalid_credential');
    assert.equal(code((await t({ exp: Math.floor(Date.now() / 1000) - 10 })).msg), 'token_expired');
    assert.equal(code((await t({ sub: 'did:jwk:abc' })).msg), 'invalid_credential');
    assert.equal(code((await t({ status: {} })).msg), 'invalid_credential');
});

test('missing settings fail closed (config_missing); DSP_IAM_ENFORCE=off is only an evidence mode', async () => {
    const token = F.presentation();
    for (const k of ['DSP_IAM_AUDIENCE', 'DSP_PARTICIPANT_VCT']) {
        const env = Object.assign({}, F.ENV, { [k]: '' });
        assert.equal(code((await step('dsp-iam-prep', F.bearer(token), env)).msg), 'config_missing');
    }
    const off = await step('dsp-iam-prep', F.bearer(token), Object.assign({}, F.ENV, { DSP_IAM_ENFORCE: 'off' }));
    assert.equal(off.port, 2);
    assert.equal(off.msg.identity, null);
    const vpOcm = await step('dsp-iam-prep-vp-ocm', { _iamVp: {} }, Object.assign({}, F.ENV, { OCM_CRYPTO_URL: '' }));
    assert.equal(code(vpOcm.msg), 'config_missing');
});

test('an issuer outside DSP_TRUSTED_ISSUERS -> 401 untrusted_issuer; an empty list refuses everything', async () => {
    const msg = (await step('dsp-iam-prep', F.bearer(F.presentation()))).msg;
    const env = Object.assign({}, F.ENV, { DSP_TRUSTED_ISSUERS: 'did:web:another.issuer' });
    assert.equal(code((await step('dsp-iam-trusted-issuer', JSON.parse(JSON.stringify(msg)), env)).msg), 'untrusted_issuer');
    const empty = Object.assign({}, F.ENV, { DSP_TRUSTED_ISSUERS: '' });
    assert.equal(code((await step('dsp-iam-trusted-issuer', JSON.parse(JSON.stringify(msg)), empty)).msg), 'untrusted_issuer');
});

test('crypto provider request: dc+sd-jwt, presentation in standard base64, the key binding audience and nonce', async () => {
    const token = F.presentation({ nonce: 'nonce-request-00000001' });
    const prep = await step('dsp-iam-prep', F.bearer(token));
    const r = await step('dsp-iam-prep-vp-ocm', prep.msg);
    assert.equal(r.msg.url, 'http://crypto.spec.local:8080/v1/presentation/verify');
    assert.equal(r.msg.headers['x-format'], 'dc+sd-jwt');
    assert.equal(Buffer.from(r.msg.payload.presentation, 'base64').toString('utf8'), token);
    assert.equal(r.msg.payload.aud, F.CONNECTOR_AUD);
    assert.equal(r.msg.payload.nonce, 'nonce-request-00000001');
});

test('crypto provider verdict: an error answer, valid false or another credential -> 401 invalid_signature', async () => {
    const token = F.presentation();
    for (const opts of [{ cpStatus: 400, cpAnswer: { message: 'Nonce not valid' } }, { cpAnswer: { valid: false } },
        { cpAnswer: { valid: true, disclosedCredential: { iss: 'did:web:x', sub: F.PARTICIPANT_DID } } }]) {
        assert.equal(code((await chain(token, opts)).msg), 'invalid_signature');
    }
});

test('crypto provider verdict: a credential it refuses for its status -> 401 credential_revoked', async () => {
    const r = await chain(F.presentation(), { cpStatus: 500, cpAnswer: { error: 'Status is not valid' } });
    assert.equal(r.msg.statusCode, 401);
    assert.equal(code(r.msg), 'credential_revoked');
});

test('status list: revoked entry -> 401 credential_revoked; foreign signature, wrong list or unavailable -> 401 status_unavailable', async () => {
    assert.equal(code((await chain(F.presentation({ idx: 3 }), { statusToken: F.statusListToken({ revoked: [3] }) })).msg), 'credential_revoked');
    assert.equal((await chain(F.presentation({ idx: 4 }), { statusToken: F.statusListToken({ revoked: [3] }) })).port, 0, 'another entry revoked: still valid');
    assert.equal(code((await chain(F.presentation(), { statusToken: F.statusListToken({ key: F.keys.other }) })).msg), 'status_unavailable');
    assert.equal(code((await chain(F.presentation(), { statusToken: F.statusListToken({ sub: 'https://issuer.spec.local/api/status/2' }) })).msg), 'status_unavailable');
    assert.equal(code((await chain(F.presentation(), { statusToken: '' })).msg), 'status_unavailable');
});

test('status list request asks for the token format (the W-Stack answers an empty body otherwise)', async () => {
    const prep = await step('dsp-iam-prep', F.bearer(F.presentation()));
    const vp = prep.msg._iamVp;
    const r = await step('dsp-iam-check-vp-ocm', Object.assign(prep.msg, { statusCode: 200, payload: { valid: true, disclosedCredential: { iss: vp.issuer, sub: vp.holderDid } } }));
    assert.equal(r.msg.url, F.STATUS_URI);
    assert.equal(r.msg.method, 'GET');
    assert.equal(r.msg.headers.accept, 'application/statuslist+jwt');
});

test('holder: a credential bound to a key that is not in the participant DID document -> 401 holder_binding_failed', async () => {
    const otherDoc = { id: F.PARTICIPANT_DID, verificationMethod: [{ id: F.PARTICIPANT_DID + '#k', publicKeyJwk: F.pub(F.keys.other) }] };
    assert.equal(code((await chain(F.presentation(), { participantDoc: otherDoc })).msg), 'holder_binding_failed');
});

test('DID resolution: did:web URLs, cached documents are not fetched again, a document for another DID is refused', async () => {
    const g = new Map();
    const prep = await step('dsp-iam-prep', F.bearer(F.presentation()), F.ENV, g);
    const first = await step('dsp-iam-resolve-dids', Object.assign(prep.msg, { statusCode: 200, payload: F.statusListToken() }), F.ENV, g);
    assert.equal(first.port, 0);
    assert.equal(first.msg.url, 'https://issuer.spec.local/.well-known/did.json');
    const wrong = await step('dsp-iam-resolve-dids', Object.assign(JSON.parse(JSON.stringify(first.msg)), { statusCode: 200, payload: F.participantDoc() }), F.ENV, new Map());
    assert.equal(code(wrong.msg), 'invalid_credential');
    const second = await step('dsp-iam-resolve-dids', Object.assign(first.msg, { statusCode: 200, payload: F.issuerDoc() }), F.ENV, g);
    assert.equal(second.msg.url, 'https://participant.spec.local/.well-known/did.json');
    const done = await step('dsp-iam-resolve-dids', Object.assign(second.msg, { statusCode: 200, payload: F.participantDoc() }), F.ENV, g);
    assert.equal(done.port, 1);
    // a second presentation resolves nothing: both documents are cached
    const prep2 = await step('dsp-iam-prep', F.bearer(F.presentation()), F.ENV, g);
    const cached = await step('dsp-iam-resolve-dids', Object.assign(prep2.msg, { statusCode: 200, payload: F.statusListToken() }), F.ENV, g);
    assert.equal(cached.port, 1);
});

// --- what an unsigned token can cost --------------------------------------------

const sha = F.sha256;
// n disclosures, each referencing the next one `refs` times, under a self-signed binding
function chainToken(n, refs) {
    const discs = [];
    let inner = 'x';
    for (let i = 0; i < n; i++) { const d = F.b64u(['s' + i, inner]); discs.push(d); inner = Array(refs).fill({ '...': sha(d) }); }
    const ijwt = F.b64u({ alg: 'ES256' }) + '.' + F.b64u({ a: inner, cnf: { jwk: F.pub(F.keys.other) } }) + '.c2ln';
    const body = ijwt + '~' + discs.map((d) => d + '~').join('');
    return body + F.signJwt({ alg: 'ES256', typ: 'kb+jwt' }, { sd_hash: sha(body), nonce: 'nonce-chain-0000000001', aud: F.CONNECTOR_AUD, iat: Math.floor(Date.now() / 1000) }, F.keys.other);
}
for (const [name, n, refs, reason] of [['a digest referenced twice', 30, 2, /not acceptable/], ['deep nesting', 60, 1, /not acceptable/], ['too many disclosures', 65, 1, /too many/]]) {
    test('a token with ' + name + ' is refused at once, before any signature check', async () => {
        const t0 = Date.now();
        const r = await step('dsp-iam-prep', F.bearer(chainToken(n, refs)));
        assert.equal(code(r.msg), 'invalid_presentation');
        assert.match(r.msg.payload['dspace:reason'][0], reason);
        assert.ok(Date.now() - t0 < 1000);
    });
}
test('a deeply nested JSON token is refused, not thrown', async () => {
    const deep = '{"a":' + '['.repeat(20000) + ']'.repeat(20000) + '}';
    const ijwt = F.b64u({ alg: 'ES256' }) + '.' + F.b64u(deep) + '.c2ln';
    const r = await step('dsp-iam-prep', F.bearer(ijwt + '~' + F.signJwt({ alg: 'ES256', typ: 'kb+jwt' }, { sd_hash: sha(ijwt + '~') }, F.keys.other)));
    assert.equal(r.port, 1);
    const big = await step('dsp-iam-prep', F.bearer('a'.repeat(70000)));
    assert.match(big.msg.payload['dspace:reason'][0], /too large/);
});

// --- the nonce is reserved while a presentation is being verified ----------------

test('two concurrent copies of one presentation: the second is refused', async () => {
    const g = new Map();
    const token = F.presentation({ nonce: 'nonce-race-00000000001' });
    const first = await step('dsp-iam-prep', F.bearer(token), F.ENV, g);
    const second = await step('dsp-iam-prep', F.bearer(token), F.ENV, g);
    assert.equal(first.port, 0);
    assert.equal(code(second.msg), 'replay_detected');
    // the refusal of the copy must not release the first one's reservation
    await step('dsp-iam-emit-event', second.msg, F.ENV, g);
    assert.equal(code((await step('dsp-iam-prep', F.bearer(token), F.ENV, g)).msg), 'replay_detected');
});

test('a rejected presentation releases its nonce, an accepted one spends it, and no event log grows', async () => {
    const g = new Map();
    const token = F.presentation({ nonce: 'nonce-release-00000001' });
    const refused = await chain(token, { globalCtx: g, cpAnswer: { valid: false } });
    await step('dsp-iam-emit-event', refused.msg, F.ENV, g);
    assert.equal(g.get('iamNonceInFlight').size, 0);
    const ok = await chain(token, { globalCtx: g });
    assert.equal(ok.port, 0, 'the holder can present it again');
    await step('dsp-iam-emit-event', ok.msg, F.ENV, g);
    assert.equal(g.get('iamNonceInFlight').size, 0);
    assert.equal(code((await step('dsp-iam-prep', F.bearer(token), F.ENV, g)).msg), 'replay_detected');
    assert.equal(g.get('iamVerifyEvents'), undefined);
});

test('a token signed with another key cannot hold a real nonce', async () => {
    const g = new Map();
    const nonce = 'nonce-squat-0000000001';
    const squat = F.presentation({ nonce, holderKey: F.keys.other, kbKey: F.keys.other });
    assert.equal((await step('dsp-iam-prep', F.bearer(squat), F.ENV, g)).port, 0);
    assert.equal((await step('dsp-iam-prep', F.bearer(F.presentation({ nonce })), F.ENV, g)).port, 0);
});

// --- bit order of the status list -------------------------------------------------

test('status list bit order: msb (W-Stack, default) and lsb (the format); anything else fails closed', async () => {
    const at = async (order, idx, token) => {
        const g = new Map();
        const env = Object.assign({}, F.ENV, order ? { DSP_STATUS_LIST_BIT_ORDER: order } : {});
        return code((await chain(F.presentation({ idx }), { globalCtx: g, statusToken: token, env })).msg);
    };
    const msb = F.statusListToken({ revoked: [3] });
    const lsb = F.statusListToken({ revoked: [3], order: 'lsb' });
    assert.equal(await at(undefined, 3, msb), 'credential_revoked');
    assert.equal(await at(undefined, 4, msb), undefined, 'the mirrored entry is not revoked');
    assert.equal(await at('lsb', 3, lsb), 'credential_revoked');
    assert.equal(await at('lsb', 4, lsb), undefined);
    assert.equal(await at('both', 3, msb), 'config_missing');
});

// a presentation with any claims and disclosures, its key binding signed by `key`
function presentation(payload, discs = [], key = F.keys.other) {
    const body = F.b64u({ alg: 'ES256' }) + '.' + F.b64u(payload) + '.c2ln~' + discs.map((d) => d + '~').join('');
    return body + F.signJwt({ alg: 'ES256', typ: 'kb+jwt' }, { sd_hash: F.sha256(body), nonce: 'nonce-claims-0000001', aud: F.CONNECTOR_AUD, iat: Math.floor(Date.now() / 1000) }, key);
}

test('a disclosure neither replaces a claim the issuer signed nor sets a prototype', async () => {
    const base = Object.assign({}, F.credential().payload, { cnf: { jwk: F.pub(F.keys.other) } });
    for (const [name, value] of [['sub', 'did:web:other.example'], ['__proto__', { cnf: base.cnf }], [5, 'x']]) {
        const d = F.b64u(['salt', name, value]);
        const claims = Object.assign({}, base, { _sd: [F.sha256(d)] });
        if (name === '__proto__') delete claims.cnf;
        const r = await step('dsp-iam-prep', F.bearer(presentation(claims, [d])));
        assert.deepEqual([r.port, code(r.msg)], [1, 'invalid_presentation'], String(name));
    }
});

test('a validity period that is not a number is refused', async () => {
    const base = Object.assign({}, F.credential().payload, { cnf: { jwk: F.pub(F.keys.other) }, _sd: [] });
    for (const bad of [{ exp: 'x' }, { exp: null }, { nbf: '1' }]) {
        const r = await step('dsp-iam-prep', F.bearer(presentation(Object.assign({}, base, bad))));
        assert.deepEqual([r.port, code(r.msg)], [1, 'invalid_credential'], JSON.stringify(bad));
    }
});

test('input a check cannot handle is refused, never left without an answer', async () => {
    const vp = { issuer: F.ISSUER_DID, holderDid: 'did:web:%', status: { uri: 'https://status.example/1', idx: 3 } };
    const g = new Map([['iamDidCache', new Map([[F.ISSUER_DID, { doc: F.issuerDoc(), expAt: Date.now() + 1e6 }]])]]);
    let r = await step('dsp-iam-resolve-dids', { _iamVp: vp, statusCode: 200, payload: 'a.b.c' }, F.ENV, g);
    assert.deepEqual([r.port, code(r.msg), r.msg.iamRejected], [2, 'invalid_credential', true]);
    r = await step('dsp-iam-check-status-list', { _iamVp: vp, _iamDids: { issuer: null, holder: null }, _iamStatusJwt: F.statusListToken() });
    assert.deepEqual([r.port, code(r.msg), r.msg.iamRejected], [1, 'status_unavailable', true]);
});

test('crypto provider unavailable: refused as 503 unavailable, not as a bad signature', async () => {
    for (const [cpStatus, cpAnswer] of [['ECONNREFUSED', 'RequestError: connect ECONNREFUSED'], [502, 'bad gateway'], [503, 'unavailable'], [504, 'gateway timeout']]) {
        const r = await chain(F.presentation(), { cpStatus, cpAnswer });
        assert.equal(r.port, 1, cpStatus + ': refused');
        assert.equal(r.msg.iamRejected, true, String(cpStatus));
        assert.notEqual(code(r.msg), 'invalid_signature', cpStatus + ': blamed on the caller');
        assert.equal(r.msg.statusCode, 503, String(cpStatus));
    }
});
