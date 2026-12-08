// QA test NFR-ICAM-02: VP verification p95 < 500 ms at 50 concurrent requests.
// Target: the OCM W-Stack credential verifier used by the guard login and the
// DSP negotiation gate.
//
// Per iteration: create a presentation request (fresh nonce), sign an OID4VP
// presentation with the test holder key, direct_post it, then read the stored
// record and check it came back verified. The nonce replay cache makes every
// VP single-use, so each iteration must mint a fresh presentation: a replayed
// VP is rejected by design and would not measure verification.
//
// The timed leg (custom metric vp_verify_ms) is the direct_post plus the
// record read, i.e. what the verifier charges for one verification.
//
// Requires k6 >= 0.52 (ECDSA signing in k6/crypto) and the env vars documented
// in perf/env.example (VERIFIER_*, PERF_VP_*).
import http from 'k6/http';
import crypto from 'k6/crypto';
import { check } from 'k6';
import { Trend } from 'k6/metrics';

const VERIFIER = __ENV.VERIFIER_BASE_URL;
const TENANT = __ENV.VERIFIER_TENANT || 'fap';
const GROUP = __ENV.VERIFIER_GROUP || 'default';
const PERMISSION_SET = __ENV.PERF_PERMISSION_SET || 'facis-login';
const HOLDER_JWK = JSON.parse(__ENV.PERF_VP_HOLDER_JWK || '{}'); // private JWK, P-256
const CREDENTIAL = __ENV.PERF_VP_CREDENTIAL || ''; // SD-JWT VC issued to the test holder

const vpVerifyMs = new Trend('vp_verify_ms', true);

export const options = {
    vus: Number(__ENV.PERF_VUS || 50),
    duration: __ENV.PERF_DURATION || '60s',
    thresholds: {
        vp_verify_ms: ['p(95)<500'],
        http_req_duration: ['p(95)<500'],
        checks: ['rate>0.99'],
    },
};

const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// ES256 (P-256, IEEE P1363 signature encoding) JWT signer for the holder key.
function signES256(jwk, header, payload) {
    const input = b64u(JSON.stringify(header)) + '.' + b64u(JSON.stringify(payload));
    const key = crypto.createPrivateKey({ key: jwk, format: 'jwk' });
    const sig = crypto.sign('sha256', input, { key, dsaEncoding: 'ieee-p1363' });
    return input + '.' + b64u(sig);
}

function publicJwk(jwk) {
    const { d, ...pub } = jwk;
    return pub;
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
    const requestId = create.json('requestId');

    // 2. fetch the request object: carries the nonce, the verifier client id
    //    and the DCQL query the presentation is checked against
    const reqObj = http.get(
        `${VERIFIER}/v1/tenants/${TENANT}/presentation/proof/${state}/request-object/request.jwt`,
        { headers: { accept: 'application/oauth-authz-req+jwt, application/jwt', 'x-tenantId': TENANT, 'x-groupid': GROUP } },
    );
    if (!check(reqObj, { 'request object 200': (r) => r.status === 200 })) return;
    const parts = String(reqObj.body).trim().split('.');
    const ro = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));

    // 3. mint the VP for THIS request: fresh nonce, correct audience, holder
    //    binding over exactly the presented credential
    const now = Math.floor(Date.now() / 1000);
    const kb = signES256(HOLDER_JWK, { typ: 'kb+jwt', alg: 'ES256' }, {
        nonce: ro.nonce,
        aud: ro.client_id,
        iat: now,
    });
    const vpToken = {
        '@context': ['https://www.w3.org/ns/did/v1'],
        type: 'VerifiablePresentation',
        verifiableCredential: [CREDENTIAL],
        proof: {
            type: 'DataIntegrityProof',
            cryptosuite: 'ecdsa-sd-2023',
            proofPurpose: 'authentication',
            verificationMethod: 'did:jwk:' + b64u(JSON.stringify(publicJwk(HOLDER_JWK))),
            proofValue: kb,
        },
    };
    const vpJwt = signES256(HOLDER_JWK, { typ: 'VP+JWT', alg: 'ES256' }, {
        iss: 'did:jwk:' + b64u(JSON.stringify(publicJwk(HOLDER_JWK))),
        aud: ro.client_id,
        iat: now,
        nonce: ro.nonce,
        vp: vpToken,
    });

    // 4. the measured leg: direct_post the presentation, then read the record
    const t0 = Date.now();
    const post = http.post(
        `${VERIFIER}/v1/tenants/${TENANT}/internal/presentations/${state}`,
        JSON.stringify({ vp_token: vpJwt, state: state, requestId: requestId }),
        { headers: h, tags: { leg: 'vp-post' } },
    );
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
