// QA test NFR-ICAM-02: VP verification p95 < 500 ms at 50 concurrent requests.
// Target: the OCM W-Stack credential verifier (cvs-1.3 API) used by the guard
// login and the DSP negotiation gate.
//
// Per iteration (same flow as services/guard/local/test-wallet.js present):
//   1. POST create a presentation request on the verifier's internal API
//      (fresh nonce per request; the nonce replay cache rejects replays, so a
//      canned VP cannot measure verification),
//   2. GET the request object (internal API), read nonce/client_id/DCQL/response_uri,
//   3. mint the OID4VP presentation: the SD-JWT credential plus a key-binding
//      JWT (ES256, holder key) carrying this request's nonce and audience,
//   4. POST it form-encoded to response_uri (the public verifier route),
//   5. GET the stored record on the internal API and check it is verified.
// The timed leg (custom metric vp_verify_ms) is steps 4+5: what the verifier
// charges for one verification.
//
// Requires k6 >= 0.52 (ECDSA signing in k6/crypto) and the env vars documented
// in perf/env.example (VERIFIER_* internal API, PERF_VP_* holder material,
// PERF_PUBLIC_ORIGIN to rewrite response_uri when needed, PERF_TLS_INSECURE
// for local CAs).
import http from 'k6/http';
import crypto from 'k6/crypto';
import { check } from 'k6';
import { Trend } from 'k6/metrics';

const VERIFIER = __ENV.VERIFIER_BASE_URL;               // internal CVS API, e.g. http://127.0.0.1:28083
const TENANT = __ENV.VERIFIER_TENANT || 'connector';
const GROUP = __ENV.VERIFIER_GROUP || 'default';
const PERMISSION_SET = __ENV.PERF_PERMISSION_SET || 'facis-login';
const PUBLIC_ORIGIN = (__ENV.PERF_PUBLIC_ORIGIN || '').replace(/\/+$/, ''); // rewrite host for response_uri
const TLS_INSECURE = __ENV.PERF_TLS_INSECURE === '1';
const HOLDER_JWK = JSON.parse(__ENV.PERF_VP_HOLDER_JWK || '{}'); // private JWK, P-256
const CREDENTIAL = __ENV.PERF_VP_CREDENTIAL || '';               // SD-JWT VC issued to the test holder

const vpVerifyMs = new Trend('vp_verify_ms', true);

export const options = {
    vus: Number(__ENV.PERF_VUS || 50),
    duration: __ENV.PERF_DURATION || '60s',
    thresholds: {
        vp_verify_ms: ['p(95)<500'],
        checks: ['rate>0.99'],
    },
    insecureSkipTLSVerify: TLS_INSECURE,
};

const b64u = (s) => btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sha256b64u = (s) => b64u(crypto.hash('sha256', s, 'binary'));

function signES256(jwk, header, payload) {
    const input = b64u(JSON.stringify(header)) + '.' + b64u(JSON.stringify(payload));
    const key = crypto.createPrivateKey({ key: jwk, format: 'jwk' });
    const sig = crypto.sign('sha256', input, { key, dsaEncoding: 'ieee-p1363' });
    return input + '.' + b64u(String.fromCharCode(...new Uint8Array(sig)));
}

function publicJwk(jwk) {
    const { d, ...pub } = jwk;
    return pub;
}

const holderDid = 'did:jwk:' + b64u(JSON.stringify(publicJwk(HOLDER_JWK)));

function rewrite(url) {
    if (!PUBLIC_ORIGIN) return url;
    return url.replace(/^https?:\/\/[^/]+/, PUBLIC_ORIGIN);
}

export default function () {
    const h = {
        'content-type': 'application/json',
        accept: 'application/json',
        'x-tenantId': TENANT,
        'x-groupid': GROUP,
    };

    // 1. create the presentation request (verifier release 1.3.x body)
    const create = http.post(
        `${VERIFIER}/v1/tenants/${TENANT}/internal/presentations/authorization`,
        JSON.stringify({ permissionSet: PERMISSION_SET, ttl: 60 }),
        { headers: h },
    );
    if (!check(create, { 'create 200/201': (r) => r.status === 200 || r.status === 201 })) return;
    const state = create.json('presentationId');

    // 2. fetch the request object on the internal API
    const reqObj = http.get(
        `${VERIFIER}/v1/tenants/${TENANT}/presentation/proof/${state}/request-object/request.jwt`,
        { headers: { accept: 'application/oauth-authz-req+jwt, application/jwt', 'x-tenantId': TENANT, 'x-groupid': GROUP } },
    );
    if (!check(reqObj, { 'request object 200': (r) => r.status === 200 })) return;
    const ro = JSON.parse(atob(String(reqObj.body).trim().split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    const query = (ro.dcql_query && ro.dcql_query.credentials || [])[0];
    if (!query) return;

    // 3. mint the VP for THIS request (DCQL response shape, as the test wallet does)
    const now = Math.floor(Date.now() / 1000);
    const presented = CREDENTIAL.endsWith('~') ? CREDENTIAL : CREDENTIAL + '~';
    const kb = signES256(HOLDER_JWK, { typ: 'kb+jwt', alg: 'ES256' }, {
        nonce: ro.nonce,
        aud: ro.client_id,
        iat: now,
        sd_hash: sha256b64u(presented),
    });
    const vpToken = JSON.stringify({ [query.id]: [presented + kb] });

    // 4+5. the measured leg: post the presentation, then read the verified record
    const t0 = Date.now();
    const post = http.post(rewrite(ro.response_uri), `vp_token=${encodeURIComponent(vpToken)}&state=${encodeURIComponent(ro.state || '')}`, {
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        tags: { leg: 'vp-post' },
    });
    const record = http.get(
        `${VERIFIER}/v1/tenants/${TENANT}/internal/presentations/${state}`,
        { headers: h, tags: { leg: 'vp-record' } },
    );
    vpVerifyMs.add(Date.now() - t0);

    check(post, { 'post accepted': (r) => r.status === 200 || r.status === 202 || r.status === 204 });
    check(record, {
        'record 200': (r) => r.status === 200,
        'presentation verified': (r) => r.json('status') === 'presentation-received',
    });
}
