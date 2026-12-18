// SPDX-License-Identifier: Apache-2.0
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
//   4. POST it form-encoded to the verifier (internal path, the same one the
//      public gateway rewrites /api/verifier/presentation/proof/ to),
//   5. poll the stored record on the internal API until it is verified.
// The timed leg (custom metric vp_verify_ms) is steps 4+5 wall-clock: what the
// verifier charges for one verification.
//
// Requires k6 v2 (tested with v2.4.0; v2 provides the WebCrypto global
// crypto.subtle used for ES256 signing, and async VU functions) and the env vars
// documented in perf/env.example (VERIFIER_* internal API, PERF_VP_* holder
// material, PERF_TLS_INSECURE for local CAs).
import http from 'k6/http';
import crypto from 'k6/crypto';
import { check, sleep } from 'k6';
import { Rate, Trend } from 'k6/metrics';

const VERIFIER = __ENV.VERIFIER_BASE_URL;               // verifier base URL; the script appends the internal API paths, so point it at the internal endpoint (in-cluster service or exposed internal port), e.g. http://127.0.0.1:28083 locally, not the public gateway
const TENANT = __ENV.VERIFIER_TENANT || 'fap';
const GROUP = __ENV.VERIFIER_GROUP || 'default';
const PERMISSION_SET = __ENV.PERF_PERMISSION_SET || 'facis-login';
const TLS_INSECURE = __ENV.PERF_TLS_INSECURE === '1';
// poll the record up to this long after the POST (well above the 500 ms
// target, so a slow verification is timed, not counted as a failure)
const VERIFY_TIMEOUT_MS = Number(__ENV.PERF_VERIFY_TIMEOUT_MS || 5000);
const HOLDER_JWK = JSON.parse(__ENV.PERF_VP_HOLDER_JWK || '{}'); // private JWK, P-256
const CREDENTIAL = __ENV.PERF_VP_CREDENTIAL || '';               // SD-JWT VC issued to the test holder

// fail at start, not mid-run: without holder material every iteration throws
// after the first checks, no VP is ever posted, and the run must not be able
// to report PASS on it
if (!HOLDER_JWK.d || !HOLDER_JWK.x || !HOLDER_JWK.y || !CREDENTIAL) {
    throw new Error('PERF_VP_HOLDER_JWK (P-256 private JWK with d/x/y) and PERF_VP_CREDENTIAL are required; see perf/env.example');
}

const vpVerifyMs = new Trend('vp_verify_ms', true);
const vpVerified = new Rate('vp_verified');

export const options = {
    vus: Number(__ENV.PERF_VUS || 50),
    duration: __ENV.PERF_DURATION || '60s',
    thresholds: {
        vp_verify_ms: ['p(95)<500'],
        vp_verified: ['rate>0.99'],
        checks: ['rate>0.99'],
    },
    insecureSkipTLSVerify: TLS_INSECURE,
};

// base64url without btoa/atob (not available at module scope in k6 v2)
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function b64uEncode(str) {
    let out = '';
    for (let i = 0; i < str.length; i += 3) {
        const a = str.charCodeAt(i), b = i + 1 < str.length ? str.charCodeAt(i + 1) : NaN, c = i + 2 < str.length ? str.charCodeAt(i + 2) : NaN;
        out += B64[a >> 2] + B64[((a & 3) << 4) | (isNaN(b) ? 0 : b >> 4)]
            + (isNaN(b) ? '=' : B64[((b & 15) << 2) | (isNaN(c) ? 0 : c >> 6)])
            + (isNaN(c) ? '=' : B64[c & 63]);
    }
    return out.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64uDecode(s) {
    const t = s.replace(/-/g, '+').replace(/_/g, '/');
    let out = '';
    for (let i = 0; i < t.length; i += 4) {
        const n = [0, 1, 2, 3].map((k) => B64.indexOf(t[i + k] || '')).reduce((acc, v, k) => acc | (Math.max(v, 0) << (6 * (3 - k))), 0);
        out += String.fromCharCode((n >> 16) & 255) + String.fromCharCode((n >> 8) & 255) + String.fromCharCode(n & 255);
    }
    // keep every decoded byte, including trailing 0x00: drop only the bytes
    // the missing padding implies
    const rem = t.length % 4;
    const lastBytes = rem === 2 ? 1 : rem === 3 ? 2 : 3;
    return out.slice(0, Math.floor(t.length / 4) * 3 + (rem ? lastBytes : 0));
}
const b64u = b64uEncode;
// RFC 9901 sd_hash is base64url WITHOUT padding: k6's 'base64url' keeps the
// '=' padding and CVS compares with base64.RawURLEncoding, so use 'base64rawurl'
const sha256b64u = (s) => crypto.sha256(s, 'base64rawurl');

// ES256 (P-256) JWT signer via k6 v2's WebCrypto global (crypto.subtle on
// globalThis): ~0.1 ms per signature, so the load generator's CPU no longer
// distorts the run (a pure-JS BigInt signer costs ~20 ms per signature).
// subtle.sign returns the IEEE P1363 r||s encoding, which is exactly the ES256
// JWT signature format.
let holderKey = null;
async function signES256(header, payload) {
    if (!holderKey) {
        holderKey = await globalThis.crypto.subtle.importKey(
            'jwk', HOLDER_JWK, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'],
        );
    }
    const input = b64u(JSON.stringify(header)) + '.' + b64u(JSON.stringify(payload));
    const sig = await globalThis.crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' }, holderKey, new TextEncoder().encode(input),
    );
    let bin = '';
    for (const b of new Uint8Array(sig)) bin += String.fromCharCode(b);
    return input + '.' + b64uEncode(bin);
}

export default async function () {
    // a thrown iteration must count as not verified, or an empty vp_verified
    // Rate would let the run pass its thresholds without posting any VP
    try {
    const h = {
        'content-type': 'application/json',
        accept: 'application/json',
        'x-tenantId': TENANT,
        'x-groupid': GROUP,
    };

    // 1. create the presentation request (verifier release 1.3.x body)
    // (static `name` tags: a per-request URL would create one k6 time series
    // per state and inflate memory/CPU of the load generator)
    const create = http.post(
        `${VERIFIER}/v1/tenants/${TENANT}/internal/presentations/authorization`,
        JSON.stringify({ permissionSet: PERMISSION_SET, ttl: 60 }),
        { headers: h, tags: { name: 'vp-create' } },
    );
    if (!check(create, { 'create 200/201': (r) => r.status === 200 || r.status === 201 })) { vpVerified.add(0); return; }
    const state = create.json('presentationId');

    // 2. fetch the request object on the internal API
    const reqObj = http.get(
        `${VERIFIER}/v1/tenants/${TENANT}/presentation/proof/${state}/request-object/request.jwt`,
        { headers: { accept: 'application/oauth-authz-req+jwt, application/jwt', 'x-tenantId': TENANT, 'x-groupid': GROUP }, tags: { name: 'vp-request-object' } },
    );
    if (!check(reqObj, { 'request object 200': (r) => r.status === 200 })) { vpVerified.add(0); return; }
    const ro = JSON.parse(b64uDecode(String(reqObj.body).trim().split('.')[1]));
    // this W-Stack release serializes dcql_query as a string on the internal
    // API; accept both shapes and just take the first credential query's id
    let dcql = ro.dcql_query;
    if (typeof dcql === 'string') {
        try { dcql = JSON.parse(dcql); } catch (e) { dcql = null; }
    }
    const creds = (dcql && dcql.credentials) || [];
    const query = creds[0] || {};
    let queryId = query.id;
    if (!queryId && typeof ro.dcql_query === 'string') {
        queryId = (ro.dcql_query.match(/["']id["']\s*:\s*["']([^"']+)["']/) || [])[1];
    }
    // a missing query id is a harness failure, not a silently skipped iteration
    if (!check(queryId, { 'dcql query id present': (v) => !!v })) { vpVerified.add(0); return; }

    // 3. mint the VP for THIS request (DCQL response shape, as the test wallet does)
    const now = Math.floor(Date.now() / 1000);
    const presented = CREDENTIAL.endsWith('~') ? CREDENTIAL : CREDENTIAL + '~';
    const kb = await signES256({ typ: 'kb+jwt', alg: 'ES256' }, {
        nonce: ro.nonce,
        aud: ro.client_id,
        iat: now,
        sd_hash: sha256b64u(presented),
    });
    const vpToken = JSON.stringify({ [queryId]: [presented + kb] });

    // 4+5. the measured leg: post the presentation, then poll the record until
    // it is verified, and time the whole leg wall-clock (Date.now() moves in
    // k6 v2, so the sleep between polls is included). The verifier may answer
    // the post before the record turns presentation-received (the guard treats
    // 404/409 on the record as "not yet", see
    // services/guard/orce/src/guard-config.js), so a single read could miss the
    // verification; polling until the verified status times exactly what the
    // verifier charges for one verification.
    const t0 = Date.now();
    const post = http.post(`${VERIFIER}/v1/tenants/${TENANT}/presentation/proof/${state}`, `vp_token=${encodeURIComponent(vpToken)}&state=${encodeURIComponent(ro.state || '')}`, {
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        tags: { leg: 'vp-post', name: 'vp-post' },
    });
    const postOk = post.status === 200 || post.status === 202 || post.status === 204;
    let record = null;
    let verified = false;
    // poll only when the POST was accepted: after a refused post there is
    // nothing to verify, and polling the pending record for the full timeout
    // would just load the verifier
    if (postOk) {
        // poll until verified, rejected, or the deadline: a verification
        // slower than the 500 ms target must still be timed, not silently failed
        while (!verified && Date.now() - t0 < VERIFY_TIMEOUT_MS) {
            record = http.get(
                `${VERIFIER}/v1/tenants/${TENANT}/internal/presentations/${state}`,
                { headers: h, tags: { leg: 'vp-record', name: 'vp-record' } },
            );
            // read the status from the body on any HTTP code: a 409 can carry
            // presentation-rejected (definitive), not only presentation-pending
            let status = null;
            try { status = record.json('status'); } catch (e) { status = null; }
            if (status === 'presentation-received') {
                verified = true;
            } else if (status === 'presentation-rejected') {
                break; // definitive rejection: stop polling
            } else if (record.status === 404 || record.status === 409) {
                sleep(0.05); // record not ready yet; keep polling
            } else {
                break;
            }
        }
    }
    // count the time only when the whole leg succeeded: a quick refusal must
    // not lower the p95 (report.py also fails the run on any failed check or
    // a vp_verified rate under 0.99)
    if (postOk && verified) vpVerifyMs.add(Date.now() - t0);
    vpVerified.add(postOk && verified ? 1 : 0);

    check(post, { 'post accepted': (r) => r.status === 200 || r.status === 202 || r.status === 204 });
    if (record) check(record, {
        'record 200': (r) => r.status === 200,
        'presentation verified': (r) => r.status === 200 && r.json('status') === 'presentation-received',
    });
    } catch (e) {
        vpVerified.add(0);
        throw e;
    }
}
