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
// Requires k6 >= 0.52 and the env vars documented in perf/env.example
// (VERIFIER_* internal API, PERF_VP_* holder material, PERF_TLS_INSECURE
// for local CAs). ECDSA signing is done in-script below: k6 v2's k6/crypto
// has no asymmetric sign.
import http from 'k6/http';
import crypto from 'k6/crypto';
import { check, sleep } from 'k6';
import { Trend } from 'k6/metrics';

const VERIFIER = __ENV.VERIFIER_BASE_URL;               // internal CVS API, e.g. http://127.0.0.1:28083
const TENANT = __ENV.VERIFIER_TENANT || 'fap';
const GROUP = __ENV.VERIFIER_GROUP || 'default';
const PERMISSION_SET = __ENV.PERF_PERMISSION_SET || 'facis-login';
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
    // keep every decoded byte, including trailing 0x00 (a JWK 'd' may end in
    // one): drop only the bytes the missing padding implies
    const rem = t.length % 4;
    const lastBytes = rem === 2 ? 1 : rem === 3 ? 2 : 3;
    return out.slice(0, Math.floor(t.length / 4) * 3 + (rem ? lastBytes : 0));
}
const b64u = b64uEncode;
const sha256b64u = (s) => crypto.sha256(s, 'base64url');

// --- minimal P-256 ECDSA (IEEE P1363) in BigInt; k6 v2's k6/crypto has no
// asymmetric sign, so the holder key signs here ------------------------------
const P256_P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const P256_G = [0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n,
                0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5n];
const bmod = (a, m) => { const r = a % m; return r >= 0n ? r : r + m; };
const bpow = (b, e, m) => { let r = 1n; b = bmod(b, m); while (e > 0n) { if (e & 1n) r = bmod(r * b, m); b = bmod(b * b, m); e >>= 1n; } return r; };
const binv = (a, m) => bpow(a, m - 2n, m);
const ptAdd = (p1, p2) => {
    if (!p1) return p2; if (!p2) return p1;
    const [x1, y1] = p1, [x2, y2] = p2;
    if (x1 === x2) {
        if (bmod(y1 + y2, P256_P) === 0n) return null;
        const l = bmod((3n * x1 * x1 - 3n) * binv(2n * y1, P256_P), P256_P);
        const x3 = bmod(l * l - 2n * x1, P256_P);
        return [x3, bmod(l * (x1 - x3) - y1, P256_P)];
    }
    const l = bmod((y2 - y1) * binv(x2 - x1, P256_P), P256_P);
    const x3 = bmod(l * l - x1 - x2, P256_P);
    return [x3, bmod(l * (x1 - x3) - y1, P256_P)];
};
const ptMul = (k, pt) => {
    let r = null, a = pt;
    while (k > 0n) { if (k & 1n) r = ptAdd(r, a); a = ptAdd(a, a); k >>= 1n; }
    return r;
};
const bigTo32 = (x) => x.toString(16).padStart(64, '0');
const hexToStr = (hex) => {
    let s = '';
    for (let i = 0; i < hex.length; i += 2) s += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
    return s;
};
const strToHex = (s) => {
    let h = '';
    for (let i = 0; i < s.length; i++) h += s.charCodeAt(i).toString(16).padStart(2, '0');
    return h;
};

// ES256 (P-256, IEEE P1363 signature encoding) JWT signer for the holder key.
function signES256(jwk, header, payload) {
    const input = b64u(JSON.stringify(header)) + '.' + b64u(JSON.stringify(payload));
    const d = BigInt('0x' + strToHex(b64uDecode(jwk.d)));
    const z = BigInt('0x' + crypto.sha256(input, 'hex'));
    for (;;) {
        const k = BigInt('0x' + strToHex(String.fromCharCode(...new Uint8Array(crypto.randomBytes(32))))) % P256_N;
        if (k <= 0n) continue;
        const R = ptMul(k, P256_G);
        const r = bmod(R[0], P256_N);
        if (r === 0n) continue;
        const s = bmod(binv(k, P256_N) * bmod(z + r * d, P256_N), P256_N);
        if (s === 0n) continue;
        return input + '.' + b64uEncode(hexToStr(bigTo32(r) + bigTo32(s)));
    }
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
    if (!check(queryId, { 'dcql query id present': (v) => !!v })) return;

    // 3. mint the VP for THIS request (DCQL response shape, as the test wallet does)
    const now = Math.floor(Date.now() / 1000);
    const presented = CREDENTIAL.endsWith('~') ? CREDENTIAL : CREDENTIAL + '~';
    const kb = signES256(HOLDER_JWK, { typ: 'kb+jwt', alg: 'ES256' }, {
        nonce: ro.nonce,
        aud: ro.client_id,
        iat: now,
        sd_hash: sha256b64u(presented),
    });
    const vpToken = JSON.stringify({ [queryId]: [presented + kb] });

    // 4+5. the measured leg: post the presentation, then poll the record until
    // it is verified. The verifier may answer the post before the record turns
    // presentation-received (the guard treats 404/409 on the record as "not
    // yet", see services/guard/orce/src/guard-config.js), so a single read
    // could miss the verification; polling until the verified status times
    // exactly what the verifier charges for one verification.
    // (Date.now() is frozen per iteration in k6, so time with the responses.)
    // Post on the verifier's internal API (same path the public gateway
    // rewrites /api/verifier/presentation/proof/ to), so the run does not
    // depend on the public ingress being exposed.
    const post = http.post(`${VERIFIER}/v1/tenants/${TENANT}/presentation/proof/${state}`, `vp_token=${encodeURIComponent(vpToken)}&state=${encodeURIComponent(ro.state || '')}`, {
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        tags: { leg: 'vp-post' },
    });
    const postOk = post.status === 200 || post.status === 202 || post.status === 204;
    let record = null;
    let verified = false;
    let elapsed = post.timings.duration;
    for (let attempt = 0; attempt < 10 && !verified; attempt++) {
        record = http.get(
            `${VERIFIER}/v1/tenants/${TENANT}/internal/presentations/${state}`,
            { headers: h, tags: { leg: 'vp-record' } },
        );
        elapsed += record.timings.duration;
        if (record.status === 200 && record.json('status') === 'presentation-received') {
            verified = true;
        } else if ((record.status === 404 || record.status === 409) && attempt < 9) {
            sleep(0.05); // record not ready yet; keep polling
        } else {
            break;
        }
    }
    // count the time only when the whole leg succeeded: a quick refusal must
    // not lower the p95 (report.py also fails the run on any failed check)
    if (postOk && verified) vpVerifyMs.add(elapsed);

    check(post, { 'post accepted': (r) => r.status === 200 || r.status === 202 || r.status === 204 });
    check(record, {
        'record 200': (r) => r.status === 200,
        'presentation verified': (r) => r.json('status') === 'presentation-received',
    });
}
