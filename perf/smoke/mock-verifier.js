// SPDX-License-Identifier: Apache-2.0
// Mock W-Stack CVS (cvs-1.3 internal API shape) for smoke-testing perf/k6/vp-verify.js.
// NOT a verifier: it serves the same paths vp-verify.js calls and checks the
// presentation's key-binding JWT (nonce issued for that state, RFC 9901
// sd_hash, and the ES256 signature when MOCK_HOLDER_PUBLIC_JWK is set), so the
// smoke test proves the harness end to end (create, request object, signed
// nonce-bound post, record read). It still does no credential verification.
const http = require('http');
const crypto = require('crypto');
const b64u = (b) => Buffer.from(b).toString('base64url');
const PORT = 28099;
const states = new Map();

const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    let body = '';
    req.on('data', (c) => body += c);
    req.on('end', () => {
        const mCreate = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/internal\/presentations\/authorization$/);
        if (req.method === 'POST' && mCreate) {
            const state = crypto.randomBytes(16).toString('hex');
            states.set(state, { status: 'pending', nonce: null });
            return json(201, { presentationId: state, requestId: 'req-' + state, authorizationUrl: 'openid4vp://?request_uri=x', requestUri: '', ttl: 60 });
        }
        const mObj = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/presentation\/proof\/([^/]+)\/request-object\/request.jwt$/);
        if (req.method === 'GET' && mObj) {
            const st = states.get(mObj[2]);
            if (!st) return json(404, { error: 'unknown' });
            const nonce = crypto.randomBytes(16).toString('hex');
            st.nonce = nonce;
            const ro = { nonce, client_id: 'mock-verifier', state: mObj[2],
                response_uri: `http://127.0.0.1:${PORT}/v1/tenants/${mObj[1]}/presentation/proof/${mObj[2]}`,
                dcql_query: { credentials: [{ id: 'role', format: 'dc+sd-jwt' }] } };
            const jwt = b64u(JSON.stringify({ alg: 'none', typ: 'JWT' })) + '.' + b64u(JSON.stringify(ro)) + '.';
            res.writeHead(200, { 'content-type': 'application/oauth-authz-req+jwt' });
            return res.end(jwt);
        }
        // same path vp-verify.js posts to (the public gateway rewrites
        // /api/verifier/presentation/proof/ to this internal one)
        const mPost = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/presentation\/proof\/([^/]+)$/);
        if (req.method === 'POST' && mPost) {
            const st = states.get(mPost[2]);
            if (!st) return json(404, { error: 'unknown' });
            const params = new URLSearchParams(body);
            // vp_token is {"<queryId>": ["<sd-jwt>~<kb-jwt>"]}: parse the JSON,
            // take the first credential string, then split it on the last '~'
            let vp = '';
            try { vp = Object.values(JSON.parse(params.get('vp_token') || '{}'))[0][0] || ''; } catch (e) { vp = ''; }
            const sep = vp.lastIndexOf('~');
            // the presented SD-JWT includes its trailing '~' (that is what the
            // guard hashes: sha256(ijwt + '~' + disclosures...), see
            // services/guard/orce/src/guard-status-record.js)
            const presented = sep >= 0 ? vp.slice(0, sep + 1) : '';
            const kbJwt = sep >= 0 ? vp.slice(sep + 1) : '';
            let kb = null;
            try { kb = JSON.parse(Buffer.from(kbJwt.split('.')[1] || '', 'base64url').toString()); } catch (e) { kb = null; }
            if (!kb || !kb.nonce || kb.nonce !== st.nonce) return json(400, { error: 'missing or wrong nonce in key-binding JWT' });
            // RFC 9901 sd_hash: unpadded base64url of the SHA-256 of the
            // presented SD-JWT including the trailing '~' (Node's
            // 'base64url' is RawURLEncoding)
            const sdHash = crypto.createHash('sha256').update(presented).digest('base64url');
            if (kb.sd_hash !== sdHash) return json(400, { error: 'sd_hash mismatch' });
            // when the holder public JWK is provided, also verify the ES256
            // key-binding signature (IEEE P1363 r||s) over header.payload
            if (process.env.MOCK_HOLDER_PUBLIC_JWK) {
                const pub = crypto.createPublicKey({ key: JSON.parse(process.env.MOCK_HOLDER_PUBLIC_JWK), format: 'jwk' });
                const [h, p, s] = kbJwt.split('.');
                const ok = crypto.verify('sha256', Buffer.from(h + '.' + p), { key: pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(s || '', 'base64url'));
                if (!ok) return json(400, { error: 'invalid key-binding signature' });
            }
            st.status = 'presentation-received';
            return json(200, { ok: true });
        }
        const mRec = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/internal\/presentations\/([^/]+)$/);
        if (req.method === 'GET' && mRec) {
            const st = states.get(mRec[2]);
            if (!st) return json(404, { error: 'unknown' });
            return json(200, { status: st.status });
        }
        json(404, { error: 'not found', path: url.pathname });
    });
});
server.listen(PORT, '127.0.0.1', () => console.log('mock verifier on ' + PORT));
