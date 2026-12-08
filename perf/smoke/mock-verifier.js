// Mock W-Stack CVS (cvs-1.3 internal API shape) for smoke-testing perf/k6/vp-verify.js.
// NOT a verifier: it accepts any well-formed request and answers presentation-received.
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
            states.set(state, { status: 'pending' });
            return json(201, { presentationId: state, requestId: 'req-' + state, authorizationUrl: 'openid4vp://?request_uri=x', requestUri: '', ttl: 60 });
        }
        const mObj = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/presentation\/proof\/([^/]+)\/request-object\/request.jwt$/);
        if (req.method === 'GET' && mObj) {
            const state = mObj[2];
            if (!states.has(state)) return json(404, { error: 'unknown' });
            const ro = { nonce: crypto.randomBytes(16).toString('hex'), client_id: 'mock-verifier', state,
                response_uri: `http://127.0.0.1:${PORT}/present/${state}`,
                dcql_query: { credentials: [{ id: 'role', format: 'dc+sd-jwt' }] } };
            const jwt = b64u(JSON.stringify({ alg: 'none', typ: 'JWT' })) + '.' + b64u(JSON.stringify(ro)) + '.';
            res.writeHead(200, { 'content-type': 'application/oauth-authz-req+jwt' });
            return res.end(jwt);
        }
        const mPost = url.pathname.match(/^\/present\/([^/]+)$/);
        if (req.method === 'POST' && mPost) {
            const st = states.get(mPost[1]);
            if (!st) return json(404, { error: 'unknown' });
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
