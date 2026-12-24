// SPDX-License-Identifier: Apache-2.0
/* eslint-disable */
//
// guard-login.spec.js — tests the guard's login provider by executing the
// real `func` of each function node of facis-guard-login.json (run-node.js,
// shared with the DSP connector tests). A login is driven node by node: the
// test plays the HTTP request nodes (authorization server, verifier, status
// list, policy engine) by feeding each node the reply the next hop would get.
//
const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const path = require('node:path');
const { runNode } = require('../../../../dsp-connector/orce/tests/harness/run-node.js');

const FLOW = path.join(__dirname, '../../flows/facis-guard-login.json');
// values built inside the sandbox have the sandbox's prototypes: compare plain copies
const deq = (actual, expected, message) => assert.deepEqual(JSON.parse(JSON.stringify(actual === undefined ? null : actual)), expected, message);
const qrcode = { toString: async (text) => '<svg data-qr="' + encodeURIComponent(text) + '"></svg>' };

const ENV = {
    GUARD_HYDRA_ADMIN_URL: 'http://guard-hydra-admin:4445',
    GUARD_POLICY_URL: 'http://policy-engine:8181/v1/data/facis/login/allow',
    GUARD_VERIFIER_URL: 'http://credential-verification-service:8080',
    GUARD_VERIFIER_TENANT: 'fap',
    GUARD_VERIFIER_PERMISSION_SET: 'facis-login',
    GUARD_FIRST_PARTY_CLIENTS: 'facis-ai-insight-ui,facis-dashboard',
    GUARD_STATUS_LIST_ORIGINS: 'https://status.example.org',
    GUARD_ISSUER_DID_ORIGINS: 'https://issuer.example.org',
    GUARD_WEB_WALLETS: JSON.stringify([{ name: 'Cloud wallet', url: 'https://wallet.example.org/present?request={openid4vp}' }])
};
// the status lists of the test issuer are signed by its key
const crypto = require('node:crypto');
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
// Not the key objects of generateKeyPairSync: on Node 20, exporting one as JWK can
// block for ever when the garbage collector runs during the export.
const newKeys = () => {
    const der = crypto.generateKeyPairSync('ec', {
        namedCurve: 'P-256',
        privateKeyEncoding: { type: 'pkcs8', format: 'der' },
        publicKeyEncoding: { type: 'spki', format: 'der' }
    });
    const privateKey = crypto.createPrivateKey({ key: der.privateKey, type: 'pkcs8', format: 'der' });
    return { privateKey, publicKey: crypto.createPublicKey(privateKey) };
};
const ISSUER_KEYS = newKeys();
const OTHER_KEYS = newKeys();
const HOLDER = 'did:key:z6MkHolder';
const ORG = 'did:web:org-a.example.org';
const ISSUER = 'did:web:issuer.example.org';
const VERIFIER_CLIENT = 'x509_san_dns:verifier.example.org';

const jwt = (payload) => b64u({ alg: 'ES256', typ: 'JWT' }) + '.' + b64u(payload) + '.c2ln';

function ctx(env) {
    return { env: Object.assign({}, ENV, env || {}), globalCtx: new Map(), flowCtx: new Map() };
}
async function run(c, id, msg, libs) {
    return runNode(FLOW, id, { msg, env: c.env, globalCtx: c.globalCtx, flowCtx: c.flowCtx, libs: Object.assign({ qrcode }, libs || {}) });
}
const req = (query, headers) => ({ req: { query: query || {}, headers: headers || {}, ip: '10.0.0.9', method: 'GET' } });

async function configured(env) {
    const c = ctx(env);
    await run(c, 'guard-config', {});
    return c;
}

// Drives a login up to the login page; returns the attempt id.
async function startLogin(c, opts) {
    opts = opts || {};
    let r = await run(c, 'guard-login-start', req({ login_challenge: 'chal-1' }, { 'x-forwarded-for': '203.0.113.7' }));
    assert.ok(r.result[0], 'login start passes');
    let m = r.result[0];
    m.statusCode = 200;
    m.payload = { challenge: 'chal-1', client: { client_id: opts.client || 'facis-ai-insight-ui' }, skip: false, session_id: opts.sid };
    r = await run(c, 'guard-login-request', m);
    if (!r.result[0]) return { refused: r.result[1] };
    m = r.result[0];
    m.statusCode = 201;
    m.payload = { presentationId: 'state-1', requestId: 'req-1', authorizationUrl: 'openid4vp://?request_uri=https%3A%2F%2Fverifier.example.org%2Fro&client_id=' + encodeURIComponent(VERIFIER_CLIENT), requestUri: 'https://verifier.example.org/ro' };
    r = await run(c, 'guard-verifier-created', m);
    m = r.result[0];
    m.statusCode = 200;
    m.payload = jwt({ nonce: 'nonce-1', client_id: VERIFIER_CLIENT, dcql_query: { credentials: [{ id: 'role' }] } });
    r = await run(c, 'guard-attempt-create', m);
    const page = r.sent[0][0];
    const attempts = c.flowCtx.get('guardAttempts');
    const id = Object.keys(attempts).find((k) => attempts[k].challenge === 'chal-1' && attempts[k].status === 'pending');
    return { page, id, attempt: attempts[id] };
}

function roleVcJwt(over) {
    const o = Object.assign({ iss: ISSUER, sub: HOLDER, exp: Math.floor(Date.now() / 1000) + 3600 }, over || {});
    return jwt(Object.assign({
        vc: {
            type: ['VerifiableCredential', 'FapIotAiRoleCredential'],
            issuer: ISSUER,
            credentialSubject: { id: HOLDER, name: 'Test Person', email: 'person@example.org', org_did: ORG, roles: ['data_analyst'], purposes: ['analytics'] },
            credentialStatus: { type: 'BitstringStatusListEntry', statusPurpose: 'revocation', statusListIndex: '5', statusListCredential: 'https://status.example.org/v1/tenants/fap/status/list-1' }
        }
    }, o));
}
function record(vp, over) {
    return Object.assign({ status: 'presentation-received', requestId: 'req-1', presentation: { role: [vp] } }, over || {});
}
function vpJwt(over) {
    return jwt(Object.assign({ iss: HOLDER, aud: VERIFIER_CLIENT, nonce: 'nonce-1', vp: { holder: HOLDER, verifiableCredential: [roleVcJwt()] } }, over || {}));
}

async function poll(c, id, rec, code) {
    let r = await run(c, 'guard-status-start', req({ attempt: id }));
    if (!r.result[0]) return { answer: r.result[1] };
    const m = r.result[0];
    m.statusCode = code || 200;
    m.payload = rec;
    r = await run(c, 'guard-status-record', m);
    return { next: r.result[0], refused: r.result[1], answer: r.result[2] };
}
const LIST_URI = 'https://status.example.org/v1/tenants/fap/status/list-1';
function signed(payload, head, key) {
    const input = b64u(Object.assign({ alg: 'ES256', typ: 'statuslist+jwt', kid: ISSUER + '#key-1' }, head)) + '.' + b64u(payload);
    return input + '.' + crypto.sign('sha256', Buffer.from(input), { key: key || ISSUER_KEYS.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
}
function bitmap(bitIndex, lsb) {
    const bytes = Buffer.alloc(16);
    if (bitIndex !== undefined) bytes[Math.floor(bitIndex / 8)] |= 1 << (lsb ? bitIndex % 8 : 7 - (bitIndex % 8));
    return bytes;
}
function statusList(bitIndex, over) {
    return signed(Object.assign({ sub: LIST_URI, status_list: { bits: 1, lst: zlib.deflateSync(bitmap(bitIndex)).toString('base64url') } }, over));
}
const didDoc = () => JSON.stringify({ id: ISSUER, verificationMethod: [{ id: '#key-1', publicKeyJwk: ISSUER_KEYS.publicKey.export({ format: 'jwk' }) }] });
// status list answer, then the issuer's DID document, up to the decision
async function checkList(c, m, list, doc) {
    m.statusCode = m.statusCode || 200;
    m.payload = list;
    const r = await run(c, 'guard-issuer-did', m);
    if (!r.result[0]) return r;
    const d = r.result[0];
    d.statusCode = 200;
    d.payload = doc === undefined ? didDoc() : doc;
    return run(c, 'guard-status-list', d);
}

// --- configuration ---------------------------------------------------------------

test('config: valid environment is published as guardConfig, verifier 1.3 body', async () => {
    const c = await configured();
    const cfg = c.globalCtx.get('guardConfig');
    assert.equal(cfg.ok, true, cfg.errors.join('; '));
    deq(cfg.verifier.createBody, { permissionSet: 'facis-login', ttl: 300 });
    assert.equal(cfg.verifier.createPath, '/v1/tenants/fap/internal/presentations/authorization');
    deq(cfg.statusListOrigins, ['https://status.example.org']);
});

test('config: verifier 1.2 profile sends the policy id and the client id', async () => {
    const c = await configured({ GUARD_VERIFIER_API: 'cvs-1.2', GUARD_VERIFIER_POLICY_ID: 'pol-1', GUARD_VERIFIER_CLIENT_ID: 'did:web:fap.example.org' });
    const cfg = c.globalCtx.get('guardConfig');
    assert.equal(cfg.ok, true, cfg.errors.join('; '));
    deq(cfg.verifier.createBody, { presentationPolicyId: 'pol-1', clientId: 'did:web:fap.example.org', ttl: 300 });
});

test('config: missing and invalid values fail closed, and every node refuses', async () => {
    const c = await configured({ GUARD_HYDRA_ADMIN_URL: '', GUARD_VERIFIER_API: 'cvs-9', GUARD_WEB_WALLETS: '[{"name":"x","url":"http://x"}]', GUARD_STATUS_LIST_ORIGINS: '' });
    const cfg = c.globalCtx.get('guardConfig');
    assert.equal(cfg.ok, false);
    assert.ok(cfg.errors.some((e) => e.includes('GUARD_HYDRA_ADMIN_URL')));
    assert.ok(cfg.errors.some((e) => e.includes('GUARD_VERIFIER_API')));
    assert.ok(cfg.errors.some((e) => e.includes('GUARD_WEB_WALLETS')));
    assert.ok(cfg.errors.some((e) => e.includes('GUARD_STATUS_LIST_ORIGINS')));
    const r = await run(c, 'guard-login-start', req({ login_challenge: 'chal-1' }));
    assert.equal(r.result[1]._guardError.code, 503);
    const h = await run(c, 'guard-health', req());
    assert.equal(h.result.statusCode, 503);
});

// --- login start and page --------------------------------------------------------

test('login start: malformed challenge is refused with a page, not forwarded', async () => {
    const c = await configured();
    const r = await run(c, 'guard-login-start', req({ login_challenge: 'bad challenge<>' }));
    assert.equal(r.result[0], null);
    assert.equal(r.result[1]._guardError.code, 400);
});

test('login start: client address is the right-most forwarded entry (one trusted proxy)', async () => {
    const c = await configured();
    const r = await run(c, 'guard-login-start', req({ login_challenge: 'chal-1' }, { 'x-forwarded-for': '198.51.100.1, 203.0.113.7' }));
    assert.equal(r.result[0]._guard.addr, '203.0.113.7');
    assert.equal(r.result[0].url, 'http://guard-hydra-admin:4445/admin/oauth2/auth/requests/login?login_challenge=chal-1');
});

test('login request: a client that is not first-party is refused', async () => {
    const c = await configured();
    const s = await startLogin(c, { client: 'someone-else' });
    assert.equal(s.refused._guardError.code, 403);
});

test('login page: QR code, same-device link, web wallet, strict CSP with a script nonce', async () => {
    const c = await configured();
    const s = await startLogin(c);
    assert.equal(s.page.statusCode, 200);
    const html = s.page.payload;
    assert.ok(html.includes('data-qr="openid4vp'), 'QR code of the request link');
    assert.ok(html.includes('href="openid4vp://?request_uri='), 'same-device link');
    assert.ok(html.includes('https://wallet.example.org/present?request=openid4vp%3A%2F%2F'), 'web wallet redirect carries the encoded link');
    const csp = s.page.headers['content-security-policy'];
    const nonce = /'nonce-([^']+)'/.exec(csp)[1];
    assert.ok(html.includes('<script nonce="' + nonce + '">'));
    assert.ok(csp.includes("frame-ancestors 'none'"));
    assert.equal(s.attempt.nonce, 'nonce-1');
    deq(s.attempt.dcqlIds, ['role']);
    assert.equal(s.attempt.addr, '203.0.113.7');
});

test('login page: starting again supersedes the pending attempt of the same login request', async () => {
    const c = await configured();
    const first = await startLogin(c);
    const second = await startLogin(c);
    const attempts = c.flowCtx.get('guardAttempts');
    assert.equal(attempts[first.id], undefined);
    assert.ok(attempts[second.id]);
});

test('verifier: an unusable create reply or request object gives an error page', async () => {
    const c = await configured();
    let r = await run(c, 'guard-verifier-created', { _guard: {}, statusCode: 201, payload: { presentationId: 's', requestId: 'r', authorizationUrl: 'https://not-a-wallet-link' } });
    assert.equal(r.result[1]._guardError.code, 502);
    r = await run(c, 'guard-attempt-create', { _guard: { challenge: 'c' }, statusCode: 200, payload: jwt({ client_id: 'x' }) });
    assert.equal(r.sent[0][1]._guardError.code, 502);
});

// --- status: presentation checks ------------------------------------------------

test('status: nothing stored yet (409) answers pending and frees the attempt', async () => {
    const c = await configured();
    const s = await startLogin(c);
    const p = await poll(c, s.id, { error: 'not yet' }, 409);
    deq(p.answer.payload, { state: 'pending' });
    assert.equal(c.flowCtx.get('guardAttempts')[s.id].busy, false);
});

test('status: a valid JWT presentation goes on to the status list of the credential', async () => {
    const c = await configured();
    const s = await startLogin(c);
    const p = await poll(c, s.id, record(vpJwt()));
    assert.ok(p.next, 'not refused: ' + JSON.stringify(p.refused && p.refused._guard.refusal));
    assert.equal(p.next.url, 'https://status.example.org/v1/tenants/fap/status/list-1');
    assert.equal(p.next._guard.holder, HOLDER);
    assert.equal(p.next._guard.statusIndex, 5);
    deq(p.next._guard.credential.roles, ['data_analyst']);
    assert.equal(p.next._guard.credential.issuer, ISSUER);
});

test('status: a valid JSON (ldp) presentation is accepted too', async () => {
    const c = await configured();
    const s = await startLogin(c);
    const vc = { issuer: ISSUER, credentialSubject: { id: HOLDER, org_did: ORG, roles: ['operator'] },
        credentialStatus: { type: 'BitstringStatusListEntry', statusPurpose: 'revocation', statusListIndex: '3', statusListCredential: 'https://status.example.org/l/2' } };
    const vp = { holder: HOLDER, verifiableCredential: [vc], proof: { challenge: 'nonce-1', domain: VERIFIER_CLIENT, verificationMethod: HOLDER + '#key-1' } };
    const p = await poll(c, s.id, record(vp));
    assert.ok(p.next, JSON.stringify(p.refused && p.refused._guard.refusal));
    assert.equal(p.next._guard.statusIndex, 3);
});

const refusals = [
    ['record not verified', () => record(vpJwt(), { status: 'presentation-pending' }), 'not verified'],
    ['record of another request', () => record(vpJwt(), { requestId: 'req-other' }), 'another request'],
    ['query outside the request', () => ({ status: 'presentation-received', requestId: 'req-1', presentation: { other: [vpJwt()] } }), 'outside this request'],
    ['wrong nonce', () => record(vpJwt({ nonce: 'nonce-x' })), 'nonce'],
    ['wrong audience', () => record(vpJwt({ aud: 'did:web:someone-else' })), 'audience'],
    ['credential of another holder', () => record(vpJwt({ vp: { verifiableCredential: [roleVcJwt({ sub: 'did:key:z6MkOther', vc: { issuer: ISSUER, credentialSubject: { id: 'did:key:z6MkOther', org_did: ORG, roles: ['data_analyst'] } } })] } })), 'holder binding'],
    ['expired credential', () => record(vpJwt({ vp: { verifiableCredential: [roleVcJwt({ exp: 1000 })] } })), 'expired'],
    ['no role credential', () => record(vpJwt({ vp: { verifiableCredential: [jwt({ iss: ISSUER, sub: HOLDER, vc: { credentialSubject: { id: HOLDER } } })] } })), 'no role credential'],
    ['unsupported format', () => record('not-a-presentation'), 'format'],
    ['status list on another origin', () => record(vpJwt({ vp: { verifiableCredential: [roleVcJwt({ vc: { issuer: ISSUER, credentialSubject: { id: HOLDER, org_did: ORG, roles: ['data_analyst'] }, credentialStatus: { type: 'BitstringStatusListEntry', statusPurpose: 'revocation', statusListIndex: '1', statusListCredential: 'https://attacker.example.net/list' } } })] } })), 'origin not allowed'],
    ['no status entry', () => record(vpJwt({ vp: { verifiableCredential: [roleVcJwt({ vc: { issuer: ISSUER, credentialSubject: { id: HOLDER, org_did: ORG, roles: ['data_analyst'] } } })] } })), 'status entry'],
    ['several status entries', () => record(vpJwt({ vp: { verifiableCredential: [roleVcJwt({ vc: { issuer: ISSUER, credentialSubject: { id: HOLDER, org_did: ORG, roles: ['data_analyst'] }, credentialStatus: [
        { type: 'BitstringStatusListEntry', statusPurpose: 'revocation', statusListIndex: '5', statusListCredential: LIST_URI },
        { type: 'BitstringStatusListEntry', statusPurpose: 'revocation', statusListIndex: '6', statusListCredential: LIST_URI }] } })] } })), 'status entry']
];
for (const [name, rec, reason] of refusals) {
    test('status: refused — ' + name, async () => {
        const c = await configured();
        const s = await startLogin(c);
        const p = await poll(c, s.id, rec());
        assert.ok(p.refused, 'expected a refusal');
        assert.ok(p.refused._guard.refusal.reason.includes(reason), p.refused._guard.refusal.reason);
    });
}

test('status: an expired attempt answers expired and never reaches the verifier', async () => {
    const c = await configured();
    const s = await startLogin(c);
    c.flowCtx.get('guardAttempts')[s.id].expires = Date.now() - 1;
    const p = await poll(c, s.id, record(vpJwt()));
    deq(p.answer.payload, { state: 'expired' });
});

test('status: unknown or malformed attempt ids', async () => {
    const c = await configured();
    let p = await poll(c, 'f'.repeat(64), {});
    assert.equal(p.answer.statusCode, 404);
    p = await poll(c, '../x', {});
    assert.equal(p.answer.statusCode, 400);
});

test('status: refused — a status entry of null', async () => {
    const c = await configured();
    const s = await startLogin(c);
    const p = await poll(c, s.id, record(vpJwt({ vp: { verifiableCredential: [roleVcJwt({ vc: { issuer: ISSUER, credentialSubject: { id: HOLDER, org_did: ORG, roles: ['data_analyst'] }, credentialStatus: [null] } })] } })));
    assert.ok(p.refused, 'expected a refusal');
    assert.ok(p.refused._guard.refusal.reason.includes('status entry'), p.refused._guard.refusal.reason);
});

test('status: an unreachable verifier record answers an error, not pending', async () => {
    const c = await configured();
    const s = await startLogin(c);
    const p = await poll(c, s.id, 'RequestError: connect ECONNREFUSED', 'ECONNREFUSED');
    const state = p.answer ? p.answer.payload.state : (p.refused ? 'refused' : null);
    assert.equal(state, 'error', 'no answer at all: an error, not pending');
});

test('status: a single 5xx keeps the login polling; consecutive 5xx answer an error', async () => {
    for (const [code, body] of [[502, 'bad gateway'], [503, 'unavailable'], [500, { error: 'internal' }]]) {
        const c = await configured();
        const s = await startLogin(c);
        const first = await poll(c, s.id, body, code);
        assert.equal(first.answer.payload.state, 'pending', code + ': a single 5xx does not end the login');
        const second = await poll(c, s.id, body, code);
        assert.equal(second.answer.payload.state, 'pending', code + ': still polling');
        const third = await poll(c, s.id, body, code);
        assert.equal(third.answer.payload.state, 'error', code + ': consecutive 5xx answer an error');
    }
});

// --- status list, policy, accept --------------------------------------------------

async function toStatusList(c) {
    const s = await startLogin(c);
    const p = await poll(c, s.id, record(vpJwt()));
    return { s, m: p.next };
}

test('status list: bit set (revoked) is refused, bit clear asks the login policy', async () => {
    let c = await configured();
    let { m } = await toStatusList(c);
    let r = await checkList(c, m, statusList(5));
    assert.ok(r.result[1]._guard.refusal.reason.includes('revoked'));

    c = await configured();
    ({ m } = await toStatusList(c));
    r = await checkList(c, m, statusList(4));   // another index revoked, ours clear
    assert.ok(r.result[0]);
    assert.equal(r.result[0].url, ENV.GUARD_POLICY_URL);
    const { correlation_id: cid, ...claims } = JSON.parse(r.result[0].payload).input;
    deq(claims, { org_did: ORG, roles: ['data_analyst'], purpose: ['analytics'], issuer: ISSUER, client_id: 'facis-ai-insight-ui' });    assert.equal(cid, m._guard.cid, 'the decision log finds the login');
    assert.match(cid, /^[0-9a-f-]{36}$/);
});

test('status list: the signer is looked up at the issuer, on an allowed origin only', async () => {
    let c = await configured();
    let { m } = await toStatusList(c);
    m.statusCode = 200; m.payload = statusList();
    let r = await run(c, 'guard-issuer-did', m);
    assert.equal(r.result[0].url, 'https://issuer.example.org/.well-known/did.json');
    c = await configured({ GUARD_ISSUER_DID_ORIGINS: '' });   // defaults to the status list origins
    ({ m } = await toStatusList(c));
    m.statusCode = 200; m.payload = statusList();
    r = await run(c, 'guard-issuer-did', m);
    assert.ok(r.result[1]._guard.refusal.reason.includes('origin not allowed'));
    for (const did of ['did:web:', 'did:web:issuer.example.org%2F..', 'did:web:issuer.example.org:..:x', 'did:web:user%40issuer.example.org', 'did:key:z6Mk', 'did:web:%']) {
        c = await configured();
        ({ m } = await toStatusList(c));
        m._guard.credential.issuer = did; m.statusCode = 200; m.payload = statusList();
        r = await run(c, 'guard-issuer-did', m);
        assert.ok(r.result[1], did);
    }
});

test('status list: only a list signed by the credential issuer counts', async () => {
    const ok = { sub: LIST_URI, status_list: { bits: 1, lst: zlib.deflateSync(bitmap()).toString('base64url') } };
    const tampered = statusList(5).split('.');
    tampered[1] = b64u(ok);
    const cases = [
        ['unsigned JSON list', JSON.stringify({ list: zlib.deflateSync(bitmap()).toString('base64url') }), undefined, 'not signed'],
        ['signed by another key', signed(ok, {}, OTHER_KEYS.privateKey), undefined, 'signature invalid'],
        ['key of another DID', signed(ok, { kid: 'did:web:other.example.org#key-1' }), undefined, 'not signed by the credential issuer'],
        ['alg none', signed(ok, { alg: 'none' }), undefined, 'not signed by the credential issuer'],
        ['bits cleared after signing', tampered.join('.'), undefined, 'signature invalid'],
        ['another list of the issuer', statusList(undefined, { sub: LIST_URI + '2' }), undefined, 'not the one'],
        ['expired', statusList(undefined, { exp: 1000 }), undefined, 'expired'],
        ['wrong type', signed(ok, { typ: 'JWT' }), undefined, 'not readable'],
        ['DID document of someone else', statusList(), JSON.stringify({ id: 'did:web:x', verificationMethod: [] }), 'DID document unavailable'],
        ['DID document unreadable', statusList(), 'nope', 'DID document unavailable']
    ];
    for (const [name, list, doc, reason] of cases) {
        const c = await configured();
        const { m } = await toStatusList(c);
        const r = await checkList(c, m, list, doc);
        assert.ok(r.result[1], name);
        assert.ok(r.result[1]._guard.refusal.reason.includes(reason), name + ': ' + r.result[1]._guard.refusal.reason);
        assert.equal(r.result[1]._guard.refusal.countsAsFailure, false, name);
    }
});

test('status list: W3C credential, and the bit order of token status lists', async () => {
    let c = await configured();
    let { m } = await toStatusList(c);
    let r = await checkList(c, m, signed({ vc: { id: LIST_URI, credentialSubject: { encodedList: 'u' + zlib.gzipSync(bitmap(5)).toString('base64url') } } }, { typ: 'JWT' }));
    assert.ok(r.result[1]._guard.refusal.reason.includes('revoked'), 'W3C list: index 5 revoked');

    const lsb = statusList(undefined, { status_list: { bits: 1, lst: zlib.deflateSync(bitmap(5, true)).toString('base64url') } });
    c = await configured({ GUARD_STATUS_LIST_BIT_ORDER: 'lsb' });
    ({ m } = await toStatusList(c));
    r = await checkList(c, m, lsb);
    assert.ok(r.result[1]._guard.refusal.reason.includes('revoked'), 'lsb: index 5 revoked');

    c = await configured();   // msb: those bits revoke index 2, not 5
    ({ m } = await toStatusList(c));
    r = await checkList(c, m, lsb);
    assert.ok(r.result[0]);
});

test('status list: unavailable or unreadable is refused without counting as a failure', async () => {
    const c = await configured();
    const { m } = await toStatusList(c);
    m.statusCode = 503;
    const r = await run(c, 'guard-issuer-did', m);
    assert.equal(r.result[1]._guard.refusal.countsAsFailure, false);
});

test('status list: refused — status index outside the list', async () => {
    const c = await configured();
    const s = await startLogin(c);
    const vc = roleVcJwt({ vc: { issuer: ISSUER, credentialSubject: { id: HOLDER, org_did: ORG, roles: ['data_analyst'] },
        credentialStatus: { type: 'BitstringStatusListEntry', statusPurpose: 'revocation', statusListIndex: '500', statusListCredential: LIST_URI } } });
    const p = await poll(c, s.id, record(vpJwt({ vp: { verifiableCredential: [vc] } })));
    assert.ok(p.next, JSON.stringify(p.refused && p.refused._guard.refusal));
    const r = await checkList(c, p.next, statusList());   // 16 bytes: indexes 0 to 127
    assert.ok(r.result[1], 'expected a refusal');
    assert.ok(r.result[1]._guard.refusal.reason.includes('outside the list'), r.result[1]._guard.refusal.reason);
});

test('config: https is required for status lists and web wallets, http only in development mode', async () => {
    const http = { GUARD_STATUS_LIST_ORIGINS: 'http://status.example.org', GUARD_WEB_WALLETS: JSON.stringify([{ name: 'w', url: 'http://localhost:7101/?r={openid4vp}' }]) };
    let c = await configured(http);
    assert.equal(c.globalCtx.get('guardConfig').ok, false);
    assert.equal(c.globalCtx.get('guardConfig').errors.length, 3);
    c = await configured(Object.assign({ GUARD_DEV: 'true' }, http));
    assert.equal(c.globalCtx.get('guardConfig').ok, true);
    c = await configured({ GUARD_DEV: 'true', GUARD_WEB_WALLETS: JSON.stringify([{ name: 'w', url: 'javascript:alert(1)//{openid4vp}' }]) });
    assert.equal(c.globalCtx.get('guardConfig').ok, false);
    assert.equal((await configured({ GUARD_STATUS_LIST_BIT_ORDER: 'x' })).globalCtx.get('guardConfig').ok, false);
});

test('login page: web wallets open in a new tab, so the page that polls stays', async () => {
    const s = await startLogin(await configured());
    assert.match(s.page.payload, /target="_blank" rel="noopener noreferrer" href="https:\/\/wallet\.example\.org/);
});

test('status: nested or repeated SD-JWT disclosures are refused at once', async () => {
    const sha = (x) => crypto.createHash('sha256').update(x, 'ascii').digest('base64url');
    const chain = (n, refs) => {
        const discs = [];
        let inner = 'x';
        for (let i = 0; i < n; i++) {
            const d = b64u(['salt' + i, inner]);
            discs.push(d);
            inner = Array(refs).fill({ '...': sha(d) });
        }
        const ijwt = jwt({ iss: ISSUER, a: inner, cnf: { jwk: ISSUER_KEYS.publicKey.export({ format: 'jwk' }) } });
        const body = ijwt + '~' + discs.map((d) => d + '~').join('');
        return body + jwt({ nonce: 'nonce-1', aud: VERIFIER_CLIENT, iat: Math.floor(Date.now() / 1000), sd_hash: sha(body) });
    };
    for (const [name, token, reason] of [['repeated digest', chain(30, 2), 'not acceptable'], ['deep nesting', chain(60, 1), 'not acceptable'], ['too many disclosures', chain(65, 1), 'too large']]) {
        const c = await configured();
        const s = await startLogin(c);
        const t0 = Date.now();
        const p = await poll(c, s.id, record(token));
        assert.ok(p.refused && p.refused._guard.refusal.reason.includes(reason), name + ': ' + (p.refused && p.refused._guard.refusal.reason));
        assert.ok(Date.now() - t0 < 1000, name + ' took too long');
    }
});

test('policy: deny refuses; allow accepts the login with the holder as subject and the claims in the context', async () => {
    const c = await configured();
    const { m } = await toStatusList(c);
    const pm = (await checkList(c, m, statusList())).result[0];

    const deny = Object.assign({}, pm, { _guard: Object.assign({}, pm._guard), statusCode: 200, payload: { result: { allow: false, reason: 'issuer not trusted for this organisation' } } });
    let r = await run(c, 'guard-policy-decision', deny);
    assert.ok(r.result[1]._guard.refusal.reason.includes('issuer not trusted'));

    pm.statusCode = 200; pm.payload = { result: { allow: true, reason: 'ok' } };
    r = await run(c, 'guard-policy-decision', pm);
    const acc = r.result[0];
    assert.equal(acc.method, 'PUT');
    assert.ok(acc.url.endsWith('/admin/oauth2/auth/requests/login/accept?login_challenge=chal-1'));
    const body = JSON.parse(acc.payload);
    assert.equal(body.subject, HOLDER);
    assert.equal(body.remember, false);
    deq(body.context.claims, { org_did: ORG, roles: ['data_analyst'], purpose: ['analytics'] });
    deq(body.context.display, { name: 'Test Person', email: 'person@example.org' });

    acc.statusCode = 200; acc.payload = { redirect_to: 'https://login.example.org/oauth2/auth?login_verifier=v' };
    r = await run(c, 'guard-login-accepted', acc);
    deq(r.result[0].payload, { state: 'done', redirect_to: 'https://login.example.org/oauth2/auth?login_verifier=v' });
    // the attempt is over: a further poll answers from the attempt, not the verifier
    const again = await poll(c, pm._guard.attemptId, record(vpJwt()));
    assert.equal(again.answer.payload.state, 'done');
});

test('policy engine unavailable: refused, not counted as a failure', async () => {
    const c = await configured();
    const { m } = await toStatusList(c);
    const pm = (await checkList(c, m, statusList())).result[0];
    pm.statusCode = 502; pm.payload = 'bad gateway';
    const r = await run(c, 'guard-policy-decision', pm);
    assert.equal(r.result[1]._guard.refusal.countsAsFailure, false);
});

test('policy: the login policy input carries the purposes of the credential', async () => {
    const c = await configured();
    const { m } = await toStatusList(c);
    const pm = (await checkList(c, m, statusList())).result[0];
    assert.ok(pm, 'goes on to the login policy');
    deq(JSON.parse(pm.payload).input.purpose, ['analytics']);
});

test('refusal: the login request is rejected at the authorization server', { todo: 'NEG-GUARD-039: after a refusal the guard does not reject the login request at the authorization server, which keeps it open until it expires' }, async () => {
    // rejecting the challenge breaks "start again": the renew link reuses the
    // same challenge, which then answers 410, so the case stays open
    const c = await configured();
    const s = await startLogin(c);
    const p = await poll(c, s.id, record(vpJwt({ nonce: 'wrong' })));
    const r = await run(c, 'guard-refuse', p.refused);
    const out = [].concat(r.result, ...r.sent).flat(Infinity).filter(Boolean);
    const reject = out.find((x) => typeof x.url === 'string' && x.url.includes('/admin/oauth2/auth/requests/login/reject'));
    assert.ok(reject, 'no reject request to the authorization server');
});

// --- refusals and lockout --------------------------------------------------------

test('lockout: five counted refusals lock the address and the holder; the next start is paused', async () => {
    const c = await configured();
    for (let i = 0; i < 5; i++) {
        const s = await startLogin(c);
        const p = await poll(c, s.id, record(vpJwt({ nonce: 'wrong' })));
        p.refused._guard.holder = HOLDER;
        const r = await run(c, 'guard-refuse', p.refused);
        assert.equal(r.result[0].payload.state, 'refused');
    }
    const locks = c.flowCtx.get('guardLockouts');
    assert.ok(locks['addr:203.0.113.7'].until > Date.now());
    assert.ok(locks['holder:' + HOLDER].until > Date.now());
    const r = await run(c, 'guard-login-start', req({ login_challenge: 'chal-2' }, { 'x-forwarded-for': '203.0.113.7' }));
    assert.equal(r.result[1]._guardError.code, 429);
});

test('lockout: platform failures are not counted', async () => {
    const c = await configured();
    for (let i = 0; i < 6; i++) {
        const s = await startLogin(c);
        const r = await run(c, 'guard-refuse', { _guard: { attemptId: s.id, refusal: { reason: 'policy engine unavailable', countsAsFailure: false } } });
        assert.match(r.result[0].payload.message, /temporarily unavailable/);
        assert.doesNotMatch(r.result[0].payload.message, /valid role credential/, 'the user is not blamed');
    }
    deq(c.flowCtx.get('guardLockouts') || {}, {});
});

test('lockout: a locked holder is told so, not that the service is down', async () => {
    const c = await configured();
    c.flowCtx.set('guardLockouts', { ['holder:' + HOLDER]: { failures: [], until: Date.now() + 60000 } });
    const s = await startLogin(c);
    const r = await run(c, 'guard-refuse', { _guard: { attemptId: s.id, holder: HOLDER, refusal: { reason: 'holder locked out after repeated failures', countsAsFailure: false } } });
    assert.match(r.result[0].payload.message, /Too many failed attempts/);
});

test('admin lockouts: disabled without a token, bearer required, list and lift', async () => {
    let c = await configured();
    let r = await run(c, 'guard-admin-lockouts', req());
    assert.equal(r.result.statusCode, 503);

    c = await configured({ GUARD_ADMIN_TOKEN: 't0ken' });
    c.flowCtx.set('guardLockouts', { 'addr:203.0.113.7': { failures: [], until: Date.now() + 60000 } });
    r = await run(c, 'guard-admin-lockouts', req({}, { authorization: 'Bearer wrong' }));
    assert.equal(r.result.statusCode, 401);
    r = await run(c, 'guard-admin-lockouts', req({}, { authorization: 'Bearer t0ken' }));
    assert.equal(r.result.payload.lockouts.length, 1);
    const del = req({ key: 'addr:203.0.113.7' }, { authorization: 'Bearer t0ken' });
    del.req.method = 'DELETE';
    r = await run(c, 'guard-admin-lockouts', del);
    assert.equal(r.result.payload.lifted, true);
    deq(c.flowCtx.get('guardLockouts'), {});
});

// --- consent and logout ------------------------------------------------------------

test('consent: first-party client gets the verified claims in its tokens, without a page', async () => {
    const c = await configured();
    let r = await run(c, 'guard-consent-start', req({ consent_challenge: 'cons-1' }));
    const m = r.result[0];
    m.statusCode = 200;
    m.payload = { subject: HOLDER, client: { client_id: 'facis-ai-insight-ui' }, requested_scope: ['openid'], requested_access_token_audience: ['facis-ai-insight'],
        context: { claims: { org_did: ORG, roles: ['data_analyst'], purpose: ['analytics'] }, display: { name: 'Test Person' } } };
    r = await run(c, 'guard-consent-accept', m);
    const acc = r.result[0];
    assert.ok(acc.url.endsWith('/consent/accept?consent_challenge=cons-1'));
    const body = JSON.parse(acc.payload);
    deq(body.session.access_token, { org_did: ORG, roles: ['data_analyst'], purpose: ['analytics'], lakehouse_user: `${HOLDER}|${ORG}|data_analyst|analytics` });
    assert.equal(body.session.id_token.name, 'Test Person');
    assert.equal(body.session.access_token.name, undefined, 'display claims stay out of the access token');
    deq(body.grant_access_token_audience, ['facis-ai-insight']);

    acc.statusCode = 200; acc.payload = { redirect_to: 'https://app.example.org/cb?code=x' };
    r = await run(c, 'guard-redirect', acc);
    assert.equal(r.result[0].statusCode, 302);
    assert.equal(r.result[0].headers.location, 'https://app.example.org/cb?code=x');
});

test('consent: a value that holds a separator gives no lakehouse user: it would read as another role', async () => {
    const c = await configured();
    for (const claims of [{ org_did: ORG, roles: ['data_analyst,administrator'], purpose: ['analytics'] }, { org_did: ORG, roles: ['data_analyst|x'], purpose: ['analytics'] },
        { org_did: ORG, roles: ['data_analyst'], purpose: [] }, { org_did: ORG, roles: ['data_analyst'] }]) {
        const r = await run(c, 'guard-consent-accept', { _guard: { consentChallenge: 'cons-3' }, statusCode: 200, payload: { subject: HOLDER, client: { client_id: 'facis-ai-insight-ui' }, context: { claims } } });
        assert.equal(JSON.parse(r.result[0].payload).session.access_token.lakehouse_user, undefined, JSON.stringify(claims));
    }
});

test('consent: another client, or no verified claims, is rejected', async () => {
    const c = await configured();
    for (const payload of [
        { client: { client_id: 'third-party' }, context: { claims: { org_did: ORG, roles: [] } } },
        { client: { client_id: 'facis-ai-insight-ui' }, context: {} }
    ]) {
        const r = await run(c, 'guard-consent-accept', { _guard: { consentChallenge: 'cons-2' }, statusCode: 200, payload });
        assert.ok(r.result[0].url.endsWith('/consent/reject?consent_challenge=cons-2'));
    }
});

test('logout: the logout request is accepted and the browser redirected', async () => {
    const c = await configured();
    const r = await run(c, 'guard-logout-start', req({ logout_challenge: 'out-1' }));
    assert.equal(r.result[0].method, 'PUT');
    assert.ok(r.result[0].url.endsWith('/logout/accept?logout_challenge=out-1'));
});

test('error landing: the authorization server error is shown escaped, never as markup', async () => {
    const c = await configured();
    let r = await run(c, 'guard-error-landing', req({ error: 'access_denied', error_description: '<script>x</script> refused' }));
    r = await run(c, 'guard-error-page', r.result);
    assert.equal(r.result.statusCode, 400);
    assert.ok(r.result.payload.includes('&lt;script&gt;x&lt;/script&gt; refused (access_denied)'));
    assert.ok(!r.result.payload.includes('<script>x'));
});

test('challenges: the authorization server\'s long challenges are accepted, the alphabet is still checked', async () => {
    const c = await configured();
    const long = 'A'.repeat(560) + '-_' + 'b'.repeat(566);   // 1128 characters, as Hydra v26 issues them
    let r = await run(c, 'guard-login-start', req({ login_challenge: long }));
    assert.ok(r.result[0], 'long login challenge forwarded');
    assert.ok(r.result[0].url.endsWith('login_challenge=' + long));
    r = await run(c, 'guard-consent-start', req({ consent_challenge: long }));
    assert.ok(r.result[0], 'long consent challenge forwarded');
    r = await run(c, 'guard-logout-start', req({ logout_challenge: long }));
    assert.ok(r.result[0], 'long logout challenge forwarded');
    r = await run(c, 'guard-login-start', req({ login_challenge: 'x'.repeat(4097) }));
    assert.equal(r.result[1]._guardError.code, 400, 'beyond the upper bound');
    r = await run(c, 'guard-login-start', req({ login_challenge: long + '"><' }));
    assert.equal(r.result[1]._guardError.code, 400, 'outside the alphabet');
});

test('lockout: a successful login clears the failure counts of its address and holder', async () => {
    const c = await configured();
    async function refusal() {
        const s = await startLogin(c);
        const p = await poll(c, s.id, record(vpJwt({ nonce: 'wrong' })));
        p.refused._guard.holder = HOLDER;
        await run(c, 'guard-refuse', p.refused);
    }
    for (let i = 0; i < 4; i++) await refusal();
    assert.equal(c.flowCtx.get('guardLockouts')['addr:203.0.113.7'].failures.length, 4);
    // a successful login
    const { m } = await toStatusList(c);
    const pm = (await checkList(c, m, statusList())).result[0];
    pm.statusCode = 200; pm.payload = { result: { allow: true } };
    const acc = (await run(c, 'guard-policy-decision', pm)).result[0];
    acc.statusCode = 200; acc.payload = { redirect_to: 'https://login.example.org/oauth2/auth?login_verifier=v' };
    await run(c, 'guard-login-accepted', acc);
    const locks = c.flowCtx.get('guardLockouts');
    assert.equal(locks['addr:203.0.113.7'], undefined, 'address counts cleared');
    assert.equal(locks['holder:' + HOLDER], undefined, 'holder counts cleared');
    // one more refusal does not lock: the count starts again
    await refusal();
    assert.ok(!(c.flowCtx.get('guardLockouts')['addr:203.0.113.7'].until > Date.now()));
});

test('lockout: a lockout in force is not lifted by a login of another attempt', async () => {
    const c = await configured();
    const s = await startLogin(c);
    c.flowCtx.set('guardLockouts', { ['holder:' + HOLDER]: { failures: [], until: Date.now() + 60000 } });
    const acc = { _guard: { attemptId: s.id, holder: HOLDER, credential: { org_did: ORG } }, statusCode: 200, payload: { redirect_to: 'https://x.example.org/' } };
    await run(c, 'guard-login-accepted', acc);
    assert.ok(c.flowCtx.get('guardLockouts')['holder:' + HOLDER].until > Date.now());
});

// --- SD-JWT VC presentations (dc+sd-jwt, with key binding) -------------------------

const nodeCrypto = require('node:crypto');
function sdJwtPresentation(opts) {
    opts = opts || {};
    const holderKey = newKeys();
    const jwk = holderKey.publicKey.export({ format: 'jwk' });
    const signKey = opts.kbKey || holderKey.privateKey;
    const disc = (arr) => Buffer.from(JSON.stringify(arr)).toString('base64url');
    const dig = (d) => nodeCrypto.createHash('sha256').update(d, 'ascii').digest('base64url');
    const roles = opts.roles || ['data_analyst'];
    const roleDiscs = roles.map((r) => disc([nodeCrypto.randomBytes(8).toString('hex'), r]));
    const claimDiscs = {
        org_did: disc(['s1', 'org_did', ORG]),
        roles: disc(['s2', 'roles', roleDiscs.map((d) => ({ '...': dig(d) }))]),
        name: disc(['s3', 'name', 'Test Person']),
        email: disc(['s4', 'email', 'person@example.org']),
        purposes: disc(['s5', 'purposes', ['analytics']])
    };
    const issuerPayload = Object.assign({
        iss: ISSUER, vct: 'FapIotAiRoleCredential', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600,
        cnf: { jwk }, _sd_alg: 'sha-256', _sd: Object.values(claimDiscs).map(dig),
        status: { status_list: { idx: 5, uri: 'https://status.example.org/v1/tenants/fap/status/list-1' } }
    }, opts.issuer || {});
    const ijwt = jwt(issuerPayload);
    const discs = Object.values(claimDiscs).concat(roleDiscs).concat(opts.extraDisclosures || []);
    const presented = ijwt + '~' + discs.map((d) => d + '~').join('');
    const kbPayload = Object.assign({ nonce: 'nonce-1', aud: VERIFIER_CLIENT, iat: Math.floor(Date.now() / 1000), sd_hash: dig(presented) }, opts.kb || {});
    const head = b64u(Object.assign({ alg: 'ES256', typ: 'kb+jwt' }, opts.kbHeader || {})) + '.' + b64u(kbPayload);
    const sig = opts.kbSign ? opts.kbSign(head) : nodeCrypto.sign('sha256', Buffer.from(head), { key: signKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    const holder = 'did:jwk:' + Buffer.from(JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y })).toString('base64url');
    return { compact: presented + head + '.' + sig, holder };
}

test('SD-JWT VC: a valid presentation gives the disclosed claims and the bound key as holder', async () => {
    const c = await configured();
    const s = await startLogin(c);
    const sd = sdJwtPresentation({ roles: ['data_analyst', 'operator'] });
    const p = await poll(c, s.id, record(sd.compact));
    assert.ok(p.next, JSON.stringify(p.refused && p.refused._guard.refusal));
    assert.equal(p.next._guard.holder, sd.holder);
    deq(p.next._guard.credential.roles, ['data_analyst', 'operator']);
    assert.equal(p.next._guard.credential.org_did, ORG);
    assert.equal(p.next._guard.credential.issuer, ISSUER);
    assert.equal(p.next._guard.credential.name, 'Test Person');
    assert.equal(p.next._guard.statusIndex, 5);
    assert.equal(p.next.url, 'https://status.example.org/v1/tenants/fap/status/list-1');
});

const sdRefusals = [
    ['wrong nonce in the key binding', { kb: { nonce: 'other' } }, 'nonce'],
    ['wrong audience in the key binding', { kb: { aud: 'did:web:someone-else' } }, 'audience'],
    ['key binding over other disclosures', { kb: { sd_hash: 'AAAA' } }, 'cover the presented disclosures'],
    ['key binding signed by another key', { kbKey: newKeys().privateKey }, 'not signed by the holder key'],
    ['a disclosure the issuer did not commit to', { extraDisclosures: [Buffer.from(JSON.stringify(['x', 'roles', ['administrator']])).toString('base64url')] }, 'not committed'],
    ['no bound holder key', { issuer: { cnf: undefined } }, 'binds no holder key'],
    ['expired credential', { issuer: { exp: 1000 } }, 'expired'],
    ['subject that is not the bound key', { issuer: { sub: 'did:key:z6MkSomeoneElse' } }, 'not the bound key'],
    ['key binding with alg none', { kbHeader: { alg: 'none' }, kbSign: () => '' }, 'key binding algorithm'],
    ['key binding signed with a shared secret (HS256)', { kbHeader: { alg: 'HS256' }, kbSign: (h) => nodeCrypto.createHmac('sha256', 'shared-secret').update(h).digest('base64url') }, 'key binding algorithm'],
    ['credential not yet valid', { issuer: { nbf: Math.floor(Date.now() / 1000) + 3600 } }, 'not yet valid'],
    // neither the guard nor the verifier checks when the key binding was issued (found live)
    ['key binding issued an hour ago', { kb: { iat: Math.floor(Date.now() / 1000) - 3600 } }, 'too old'],
    ['key binding issued in an hour', { kb: { iat: Math.floor(Date.now() / 1000) + 3600 } }, 'issued in the future']
];
for (const [name, opts, reason, known = {}] of sdRefusals) {
    test('SD-JWT VC: refused — ' + name, known, async () => {
        const c = await configured();
        const s = await startLogin(c);
        const p = await poll(c, s.id, record(sdJwtPresentation(opts).compact));
        assert.ok(p.refused, 'expected a refusal');
        assert.ok(p.refused._guard.refusal.reason.includes(reason), p.refused._guard.refusal.reason);
    });
}

test('SD-JWT VC: no key-binding JWT is refused', async () => {
    const c = await configured();
    const s = await startLogin(c);
    const compact = sdJwtPresentation().compact;
    const p = await poll(c, s.id, record(compact.slice(0, compact.lastIndexOf('~') + 1)));
    assert.ok(p.refused._guard.refusal.reason.includes('no key binding'));
});

test('status: a presentation the verifier rejected ends the attempt at once', async () => {
    const c = await configured();
    const s = await startLogin(c);
    const p = await poll(c, s.id, { status: 'presentation-rejected', error: 'verified presentation not yet available' }, 409);
    assert.ok(p.refused, 'refused');
    assert.ok(p.refused._guard.refusal.reason.includes('rejected by the verifier'));
});

test('status list: one media type is asked, the configured one', async () => {
    let c = await configured();
    let s = await startLogin(c);
    let p = await poll(c, s.id, record(vpJwt()));
    assert.equal(p.next.headers.accept, 'application/statuslist+jwt');
    c = await configured({ GUARD_STATUS_LIST_ACCEPT: 'application/vc+jwt' });
    s = await startLogin(c);
    p = await poll(c, s.id, record(vpJwt()));
    assert.equal(p.next.headers.accept, 'application/vc+jwt');
});

test('look: the login and error pages carry the FACIS logo and the shared styles', async () => {
    const c = await configured();
    await run(c, 'guard-brand', {});
    const brand = c.globalCtx.get('guardBrand');
    assert.ok(brand.logo.startsWith('data:image/svg+xml;base64,'), 'logo embedded');
    assert.ok(brand.css.includes('--primary:#005FFF'));
    const s = await startLogin(c);
    assert.ok(s.page.payload.includes('<img class="logo" src="data:image/svg+xml;base64,'));
    assert.ok(s.page.payload.includes('<main class="card">'));
    assert.ok(s.page.payload.includes('class="button secondary"'));
    let r = await run(c, 'guard-error-landing', req({ error: 'access_denied' }));
    r = await run(c, 'guard-error-page', r.result);
    assert.ok(r.result.payload.includes('<img class="logo"'));
    assert.ok(r.result.headers['content-security-policy'].includes('img-src data:'));
});

test('an expired, unknown or used challenge says so; another 401 is an unavailable server', async () => {
    const c = await configured();
    for (const node of ['guard-login-request', 'guard-consent-accept']) {
        const answer = async (statusCode, payload) => {
            const r = await run(c, node, { _guard: { challenge: 'x', consentChallenge: 'x' }, statusCode, payload });
            return r.result[1]._guardError;
        };
        for (const [code, body] of [[401, { error: 'request_unauthorized', error_hint: 'The login request has expired, please try again.' }], [404, {}], [410, {}]]) {
            assert.deepEqual([(await answer(code, body)).code, (await answer(code, body)).title], [410, 'Login request expired'], node + ' ' + code);
        }
        for (const [code, body] of [[401, {}], [401, 'x'], [401, null], [500, { error: 'request_unauthorized' }], ['ECONNREFUSED', 'x']]) {
            assert.equal((await answer(code, body)).code, 502, node + ' ' + code);
        }
    }
});

test('status: a disclosure neither replaces a claim the issuer signed nor sets a prototype', async () => {
    const sha = (x) => crypto.createHash('sha256').update(x, 'ascii').digest('base64url');
    for (const [name, value] of [['roles', ['administrator']], ['__proto__', { roles: ['administrator'] }], [5, 'x']]) {
        const d = b64u(['salt', name, value]);
        const ijwt = jwt({ iss: ISSUER, roles: ['data_analyst'], _sd: [sha(d)], cnf: { jwk: ISSUER_KEYS.publicKey.export({ format: 'jwk' }) } });
        const body = ijwt + '~' + d + '~';
        const c = await configured();
        const s = await startLogin(c);
        const p = await poll(c, s.id, record(body + jwt({ nonce: 'nonce-1', aud: VERIFIER_CLIENT, iat: Math.floor(Date.now() / 1000), sd_hash: sha(body) })));
        const reason = p.refused && p.refused._guard.refusal.reason;
        assert.ok(reason && /not acceptable|not readable/.test(reason), String(name) + ': ' + reason);
    }
});

// --- remembered login (single sign-on across the applications) ---------------------

const REMEMBER = { GUARD_REMEMBER_FOR_SECONDS: '900' };
const REQUEST_URL = 'https://login.example.org/oauth2/auth?client_id=facis-dashboard&state=abc';

// A presented login up to the accept reply; returns the accept body.
async function presentedLogin(c, opts) {
    opts = opts || {};
    const s = await startLogin(c, { sid: opts.sid === undefined ? 'sid-1' : opts.sid });
    const p = await poll(c, s.id, record(opts.vp || vpJwt()));
    const pm = (await checkList(c, p.next, statusList())).result[0];
    pm.statusCode = 200; pm.payload = { result: { allow: true } };
    const acc = (await run(c, 'guard-policy-decision', pm)).result[0];
    const body = JSON.parse(acc.payload);
    acc.statusCode = 200; acc.payload = { redirect_to: 'https://login.example.org/oauth2/auth?login_verifier=v' };
    const r = await run(c, 'guard-login-accepted', acc);
    return { body, answer: r.result[0] };
}
// The authorization server comes back with skip: the browser has a login session.
async function remembered(c, over) {
    let r = await run(c, 'guard-login-start', req({ login_challenge: 'chal-2' }, { 'x-forwarded-for': '203.0.113.7' }));
    const m = r.result[0];
    m.statusCode = 200;
    m.payload = Object.assign({ challenge: 'chal-2', client: { client_id: 'facis-dashboard' }, skip: true, subject: HOLDER,
        session_id: 'sid-1', request_url: REQUEST_URL }, over || {});
    r = await run(c, 'guard-login-request', m);
    return { create: r.result[0], error: r.result[1], status: r.result[2], end: r.result[3] };
}

test('remember: off by default, a login presents again and nothing is kept', async () => {
    const c = await configured();
    assert.equal(c.globalCtx.get('guardConfig').rememberFor, 0);
    const { body } = await presentedLogin(c);
    assert.equal(body.remember, false);
    assert.equal(body.remember_for, undefined);
    deq(c.flowCtx.get('guardSessions') || {}, {});
    // a login session left from before (remembering switched off) asks the wallet again
    const r = await remembered(c);
    assert.equal(r.status, null);
    assert.equal(r.end.method, 'DELETE');
    assert.ok(r.end.url.endsWith('/admin/oauth2/auth/sessions/login?sid=sid-1'));
});

test('remember: an invalid setting fails closed', async () => {
    for (const v of ['-1', 'x', '43201']) {
        const c = await configured({ GUARD_REMEMBER_FOR_SECONDS: v });
        assert.equal(c.globalCtx.get('guardConfig').ok, false, v);
    }
});

test('remember: a presented login keeps the session, never beyond the credential', async () => {
    let c = await configured(REMEMBER);
    let { body, answer } = await presentedLogin(c);
    assert.equal(body.remember, true);
    assert.equal(body.remember_for, 900);
    assert.equal(answer.payload.state, 'done');
    const s = c.flowCtx.get('guardSessions')['sid-1'];
    assert.equal(s.subject, HOLDER);
    deq(s.credential.roles, ['data_analyst']);
    assert.equal(s.statusUri, LIST_URI);
    assert.equal(s.statusIndex, 5);
    assert.ok(s.expires > Date.now() + 890000 && s.expires <= Date.now() + 900000);

    // a credential that expires in two minutes is remembered for two minutes at most
    c = await configured(REMEMBER);
    const exp = Math.floor(Date.now() / 1000) + 120;
    ({ body } = await presentedLogin(c, { vp: vpJwt({ vp: { holder: HOLDER, verifiableCredential: [roleVcJwt({ exp })] } }) }));
    assert.ok(body.remember_for > 100 && body.remember_for <= 120, String(body.remember_for));

    // no login session id from the authorization server: nothing to remember
    c = await configured(REMEMBER);
    ({ body } = await presentedLogin(c, { sid: '' }));
    assert.equal(body.remember, false);
    deq(c.flowCtx.get('guardSessions') || {}, {});
});

test('remember: the next application logs in without a presentation, checked again', async () => {
    const c = await configured(REMEMBER);
    await presentedLogin(c);
    const r = await remembered(c);
    assert.equal(r.create, null, 'no presentation request');
    assert.equal(r.status.url, LIST_URI, 'the status list is read again');
    // status list still clear, then the policy for this application
    const pm = (await checkList(c, r.status, statusList())).result[0];
    const input = JSON.parse(pm.payload).input;
    assert.equal(input.client_id, 'facis-dashboard');
    deq(input.roles, ['data_analyst']);
    pm.statusCode = 200; pm.payload = { result: { allow: true } };
    const acc = (await run(c, 'guard-policy-decision', pm)).result[0];
    assert.ok(acc.url.endsWith('/login/accept?login_challenge=chal-2'));
    const body = JSON.parse(acc.payload);
    assert.equal(body.subject, HOLDER);
    assert.equal(body.remember, true);
    assert.equal(body.remember_for, undefined, 'the session is not extended');
    deq(body.context.claims, { org_did: ORG, roles: ['data_analyst'], purpose: ['analytics'] });
    acc.statusCode = 200; acc.payload = { redirect_to: 'https://login.example.org/oauth2/auth?login_verifier=w' };
    const done = await run(c, 'guard-login-accepted', acc);
    assert.equal(done.result[1].statusCode, 302);
    assert.equal(done.result[1].headers.location, 'https://login.example.org/oauth2/auth?login_verifier=w');
    assert.equal(c.flowCtx.get('guardAttempts')[pm._guard.attemptId], undefined, 'the remembered attempt is gone');
    // still one session, with its first end
    assert.equal(Object.keys(c.flowCtx.get('guardSessions')).length, 1);
});

async function restarted(c, refused) {
    const r = await run(c, 'guard-refuse', refused);
    assert.equal(r.result[0], null);
    const end = r.result[1];
    assert.equal(end.method, 'DELETE');
    assert.ok(end.url.endsWith('/admin/oauth2/auth/sessions/login?sid=sid-1'));
    end.statusCode = 204; end.payload = '';
    const back = await run(c, 'guard-session-restart', end);
    assert.equal(back.result[0].statusCode, 302);
    assert.equal(back.result[0].headers.location, REQUEST_URL);
    deq(c.flowCtx.get('guardSessions'), {});
    deq(c.flowCtx.get('guardLockouts') || {}, {}, 'a remembered login is not counted as a failure');
}

test('remember: a role this application does not allow ends the session and asks the wallet', async () => {
    const c = await configured(REMEMBER);
    await presentedLogin(c);
    const r = await remembered(c);
    const pm = (await checkList(c, r.status, statusList())).result[0];
    pm.statusCode = 200; pm.payload = { result: { allow: false, reason: 'role not allowed for this client' } };
    const d = await run(c, 'guard-policy-decision', pm);
    await restarted(c, d.result[1]);
});

test('remember: a credential revoked since the first login is refused at the next application', async () => {
    const c = await configured(REMEMBER);
    await presentedLogin(c);
    const r = await remembered(c);
    const d = await checkList(c, r.status, statusList(5));
    assert.ok(d.result[1]._guard.refusal.reason.includes('revoked'));
    await restarted(c, d.result[1]);
});

test('remember: an expired, unknown or another subject\'s session asks the wallet again', async () => {
    for (const [name, setup, over] of [
        ['expired', (c) => { const s = c.flowCtx.get('guardSessions'); s['sid-1'].expires = Date.now() - 1; }, {}],
        ['unknown (login provider restarted)', (c) => c.flowCtx.set('guardSessions', {}), {}],
        ['another subject', () => {}, { subject: 'did:key:z6MkOther' }],
        ['another session', () => {}, { session_id: 'sid-2' }]
    ]) {
        const c = await configured(REMEMBER);
        await presentedLogin(c);
        setup(c);
        const r = await remembered(c, over);
        assert.equal(r.status, null, name);
        assert.equal(r.end.method, 'DELETE', name);
        assert.equal(r.end._guard.restartUrl, REQUEST_URL, name);
        // the stored session is dropped, except another browser's (sid-2 names none)
        assert.equal((c.flowCtx.get('guardSessions') || {})['sid-1'] !== undefined, name === 'another session', name);
    }
});

test('remember: a holder locked out since the first login is sent back to the wallet', async () => {
    const c = await configured(REMEMBER);
    await presentedLogin(c);
    // five refusals for the same holder from another browser
    c.flowCtx.set('guardLockouts', { ['holder:' + HOLDER]: { failures: [], until: Date.now() + 60000 } });
    const r = await remembered(c);
    assert.equal(r.status, null, 'no remembered login');
    assert.equal(r.end.method, 'DELETE');
    assert.equal(r.end._guard.restartUrl, REQUEST_URL);
    deq(c.flowCtx.get('guardSessions'), {}, 'the stored session is dropped');
    // a lockout that has ended does not stop it
    const c2 = await configured(REMEMBER);
    await presentedLogin(c2);
    c2.flowCtx.set('guardLockouts', { ['holder:' + HOLDER]: { failures: [], until: Date.now() - 1 } });
    assert.equal((await remembered(c2)).status.url, LIST_URI);
});

test('remember: the stored session ends with the credential, to the millisecond', async () => {
    const c = await configured(REMEMBER);
    const exp = Math.floor(Date.now() / 1000) + 120;
    await presentedLogin(c, { vp: vpJwt({ vp: { holder: HOLDER, verifiableCredential: [roleVcJwt({ exp })] } }) });
    assert.ok(c.flowCtx.get('guardSessions')['sid-1'].expires <= exp * 1000);
});

test('remember: a restart goes only to the authorization endpoint, and fails closed', async () => {
    const c = await configured(REMEMBER);
    await presentedLogin(c);
    c.flowCtx.set('guardSessions', {});
    let r = await remembered(c, { request_url: 'https://evil.example.org/elsewhere' });
    assert.equal(r.error._guardError.code, 502);
    r = await remembered(c, { request_url: REQUEST_URL });
    r.end.statusCode = 500; r.end.payload = {};
    const back = await run(c, 'guard-session-restart', r.end);
    assert.equal(back.result[1]._guardError.code, 502);
});

test('audit: one correlation id per login, in every event, down to the consent', async () => {
    const c = await configured();
    const s = await startLogin(c);
    const cid = c.flowCtx.get('guardAttempts')[s.id].cid;
    assert.match(cid, /^[0-9a-f-]{36}$/);
    const p = await poll(c, s.id, { status: 'presentation-rejected' }, 409);
    assert.equal(p.refused._guard.cid, cid);
    const r = await run(c, 'guard-refuse', p.refused);
    const e = r.logs.map((l) => JSON.parse(l)).find((x) => x.event === 'guard.login.refused');
    assert.equal(e.correlationId, cid);
    assert.ok(!Number.isNaN(Date.parse(e.at)));
});

test('audit: every event of the guard carries a time and a correlation id', () => {
    const nodes = require(FLOW).filter((n) => n.type === 'function');
    const events = nodes.flatMap((n) => n.func.match(/\{ event: 'guard\.[^']+',[^\n]*/g) || []);
    assert.ok(events.length > 10);
    for (const e of events) assert.match(e, /^\{ event: '[^']+', at: new Date\(\)\.toISOString\(\), correlationId: /, e);
});

test('audit: a login that ends without a verdict is logged when it expires', async () => {
    const c = await configured();
    const s = await startLogin(c);
    const a = c.flowCtx.get('guardAttempts')[s.id];
    a.expires = Date.now() - 1;
    const r = await run(c, 'guard-status-start', req({ attempt: s.id }));
    const e = r.logs.map((l) => JSON.parse(l)).find((x) => x.event === 'guard.login.unfinished');
    deq([e.correlationId, e.reason], [a.cid, 'expired']);
    // the page keeps polling: the event is not repeated
    const again = await run(c, 'guard-status-start', req({ attempt: s.id }));
    deq(again.logs, []);
    deq(again.result[1].payload, { state: 'expired' });});

test('login page: the hint about a refusal only the wallet saw starts hidden', async () => {
    const s = await startLogin(await configured());
    assert.match(s.page.payload, /<p id="hint" hidden>/);
});
