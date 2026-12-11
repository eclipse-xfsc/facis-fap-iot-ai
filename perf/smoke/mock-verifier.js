// Mock W-Stack CVS (cvs-1.3 internal API shape) for smoke-testing perf/k6/vp-verify.js.
// NOT a verifier: it does no cryptographic verification, but it serves the same
// paths vp-verify.js calls and refuses a presentation whose key-binding JWT does
// not carry the nonce issued for that state, so the smoke test proves the harness
// end to end (create, request object, nonce-bound post, record read).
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
            const vpToken = params.get('vp_token') || '';
            // vp_token is {"<queryId>": ["<sd-jwt>~<kb-jwt>"]}: the key-binding
            // JWT is the segment after the last '~'; its payload must carry the
            // nonce issued with the request object for this state
            const kbJwt = vpToken.split('~').pop() || '';
            let kbNonce = null;
            try { kbNonce = JSON.parse(Buffer.from(kbJwt.split('.')[1] || '', 'base64url').toString()).nonce || null; } catch (e) { kbNonce = null; }
            if (!kbNonce || kbNonce !== st.nonce) return json(400, { error: 'missing or wrong nonce in key-binding JWT' });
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
