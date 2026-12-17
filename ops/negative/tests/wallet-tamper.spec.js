// SPDX-License-Identifier: Apache-2.0
'use strict';
// The test wallet's tamper options (services/guard/local/test-wallet.js),
// played against a fake verifier that records what the wallet posts.
// node --test ops/negative/tests/*.spec.js
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { mint } = require('../mint.js');

const WALLET = path.resolve(__dirname, '../../../services/guard/local/test-wallet.js');
const b64u = (b) => Buffer.from(b).toString('base64url');
const b64json = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
const sha256 = (s) => crypto.createHash('sha256').update(s, 'ascii').digest('base64url');

function run(file, args) {
    return new Promise((resolve) => execFile('node', [WALLET, ...args], { env: Object.assign({}, process.env, { WALLET_FILE: file }) },
        (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr })));
}

// a verifier: serves a request object (unsigned is enough for the wallet) and records the response
function verifier() {
    const posts = [];
    let n = 0;
    const srv = http.createServer((req, res) => {
        const base = 'http://127.0.0.1:' + srv.address().port;
        if (req.method === 'GET' && req.url.startsWith('/ro/')) {
            const state = req.url.slice(4);
            const ro = { client_id: 'did:web:verifier.example', nonce: 'nonce-' + state, state, response_uri: base + '/post',
                dcql_query: { credentials: [{ id: 'role', format: 'dc+sd-jwt', meta: { vct_values: ['FapIotAiRoleCredential'] } }] } };
            return res.end(b64u('{"alg":"ES256"}') + '.' + b64u(JSON.stringify(ro)) + '.sig');
        }
        let b = ''; req.on('data', (c) => { b += c; });
        req.on('end', () => { posts.push(Object.fromEntries(new URLSearchParams(b))); res.statusCode = v.postStatus; res.end('{}'); });
    }).listen(0);
    const v = {
        srv, posts, postStatus: 200,
        link: () => { n += 1; return 'openid4vp://?request_uri=' + encodeURIComponent('http://127.0.0.1:' + srv.address().port + '/ro/s' + n); }
    };
    return v;
}

let dir, file, v, sdjwt, holderJwk;
test.before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallet-'));
    file = path.join(dir, 'w.json');
    holderJwk = JSON.parse((await run(file, ['key'])).stdout);
    sdjwt = await mint({ holder_jwk: holderJwk, local_key: 'new', claims: { org_did: 'did:web:o', roles: ['data_analyst'] } });
    // the wallet takes a credential it received; for this test an imported one under no label is enough
    const w = JSON.parse(fs.readFileSync(file, 'utf8'));
    w.credentials.push({ format: 'dc+sd-jwt', vct: 'FapIotAiRoleCredential', credential: sdjwt });
    fs.writeFileSync(file, JSON.stringify(w));
    v = verifier();
});
test.after(() => { v.srv.close(); fs.rmSync(dir, { recursive: true, force: true }); });

async function present(tamper) {
    const before = v.posts.length;
    const r = await run(file, ['present', v.link(), JSON.stringify(tamper ? { roles: ['data_analyst'], tamper } : { roles: ['data_analyst'] })]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(v.posts.length, before + 1);
    const p = v.posts[v.posts.length - 1];
    const token = JSON.parse(p.vp_token);
    const id = Object.keys(token)[0];
    const pres = token[id][0];
    const segs = pres.split('~');
    const kb = segs[segs.length - 1];
    return { p, id, pres, segs, kb: kb ? { h: b64json(kb.split('.')[0]), p: b64json(kb.split('.')[1]), raw: kb } : null };
}

test('untampered: nonce, audience, sd_hash and the holder key are right', async () => {
    const { p, id, pres, kb } = await present();
    assert.equal(id, 'role');
    assert.equal(kb.h.alg, 'ES256');
    assert.equal(kb.p.aud, 'did:web:verifier.example');
    assert.match(kb.p.nonce, /^nonce-s\d+$/);
    assert.equal(kb.p.sd_hash, sha256(pres.slice(0, pres.length - kb.raw.length)));
    assert.equal(p.state, kb.p.nonce.replace('nonce-', ''));
    const [h, pl, s] = kb.raw.split('.');
    assert.ok(crypto.verify('sha256', Buffer.from(h + '.' + pl), { key: crypto.createPublicKey({ key: holderJwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')));
});

test('each tamper changes exactly the part it names', async () => {
    const now = Math.floor(Date.now() / 1000);
    let r = await present('nonce'); assert.equal(r.kb.p.nonce, 'another-nonce');
    r = await present('audience'); assert.equal(r.kb.p.aud, 'did:web:another-verifier.example');
    r = await present('no-kb'); assert.ok(r.pres.endsWith('~'), 'ends after the last disclosure');
    r = await present('sd-hash'); assert.notEqual(r.kb.p.sd_hash, sha256(r.pres.slice(0, r.pres.length - r.kb.raw.length)));
    r = await present('stale-iat'); assert.ok(r.kb.p.iat <= now - 3500);
    r = await present('future-iat'); assert.ok(r.kb.p.iat >= now + 3500);
    r = await present('kb-alg-none'); assert.equal(r.kb.h.alg, 'none'); assert.ok(r.kb.raw.endsWith('.'));
    r = await present('kb-hs256'); assert.equal(r.kb.h.alg, 'HS256');
    r = await present('query-id'); assert.equal(r.id, 'role-other');
    r = await present('state'); assert.equal(r.p.state, 'another-state');
    r = await present('extra-disclosure');
    const added = r.segs.slice(1, -1).map(b64json).find((d) => d[1] === 'roles' && d[2][0] === 'administrator');
    assert.ok(added, 'a roles disclosure with administrator');
    r = await present('drop-roles');
    assert.ok(!r.segs.slice(1, -1).map(b64json).some((d) => d.length === 2 || d[1] === 'roles'), 'no roles disclosure left');
    r = await present('issuer-signature');
    assert.notEqual(r.segs[0].split('.')[2], sdjwt.split('~')[0].split('.')[2]);
    assert.equal(r.segs[0].split('.').slice(0, 2).join('.'), sdjwt.split('~')[0].split('.').slice(0, 2).join('.'));
    r = await present('holder');
    const [h, pl, s] = r.kb.raw.split('.');
    assert.ok(!crypto.verify('sha256', Buffer.from(h + '.' + pl), { key: crypto.createPublicKey({ key: holderJwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')));
});

test('replay sends the last untampered vp_token again, to the new request', async () => {
    const first = await present();
    const again = await present('replay');
    assert.equal(again.p.vp_token, first.p.vp_token);
    assert.notEqual(again.p.state, first.p.state);
});

test('an unknown tamper is an error; an imported credential is selected by its label only', async () => {
    let r = await run(file, ['present', v.link(), JSON.stringify({ tamper: 'everything' })]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /unknown tamper/);
    // another credential than the stored one, so that what is posted shows which was chosen
    const other = await mint({ holder_jwk: holderJwk, local_key: 'new', claims: { org_did: 'did:web:o', roles: ['data_analyst'] } });
    const posted = () => JSON.parse(v.posts[v.posts.length - 1].vp_token).role[0].split('~')[0];
    r = await run(file, ['import', 'minted', other]);
    assert.equal(r.code, 0, r.stderr);
    r = await run(file, ['present', v.link(), JSON.stringify({ use: 'nothing-by-that-label' })]);
    assert.equal(r.code, 3);
    r = await run(file, ['present', v.link(), JSON.stringify({ use: 'minted' })]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(posted(), other.split('~')[0], 'the labelled credential');
    r = await run(file, ['present', v.link(), JSON.stringify({ roles: ['data_analyst'] })]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(posted(), sdjwt.split('~')[0], 'without a label, never an imported one');
    r = await run(file, ['import', '../bad label', sdjwt]);
    assert.equal(r.code, 1);
});

test('has: only unlabelled credentials count; a wrong argument is a usage error', async () => {
    assert.equal((await run(file, ['has', '["data_analyst"]'])).code, 0);
    assert.equal((await run(file, ['has', '["operator"]'])).code, 1);
    for (const bad of [[], ['"data_analyst"'], ['{}'], ['not json']]) {
        assert.equal((await run(file, ['has', ...bad])).code, 2, 'has ' + bad.join(' '));
    }
});

test('a verifier that fails (5xx) is exit 5, one that refuses (4xx) exit 4', async () => {
    try {
        v.postStatus = 502;
        assert.equal((await run(file, ['present', v.link(), JSON.stringify({ roles: ['data_analyst'] })])).code, 5);
        v.postStatus = 400;
        assert.equal((await run(file, ['present', v.link(), JSON.stringify({ roles: ['data_analyst'] })])).code, 4);
    } finally {
        v.postStatus = 200;
    }
});
