// SPDX-License-Identifier: Apache-2.0
'use strict';
// node --test ops/negative/tests/*.spec.js
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('http');
const { mint, present } = require('../mint.js');

const b64json = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
const sha256 = (s) => crypto.createHash('sha256').update(s, 'ascii').digest('base64url');
const holder = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' });
const claims = { org_did: 'did:web:org.example', roles: ['data_analyst', 'operator'], name: 'N' };

function parts(sdjwt) {
    const [ijwt, ...rest] = sdjwt.split('~');
    const [h, p, s] = ijwt.split('.');
    return { header: b64json(h), payload: b64json(p), input: h + '.' + p, sig: Buffer.from(s, 'base64url'), discs: rest.filter(Boolean) };
}
const verify = (jwk, input, sig) => crypto.verify('sha256', Buffer.from(input), { key: crypto.createPublicKey({ key: jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, sig);

test('a foreign issuer: did:jwk issuer and kid, signed with its own key, times as asked', async () => {
    const s = await mint({ holder_jwk: holder, claims, local_key: 'new', exp: { offset: -60 }, nbf: { offset: 3600 }, status: { idx: 7, uri: 'https://s.example/l/1' } });
    const { header, payload, input, sig } = parts(s);
    assert.match(payload.iss, /^did:jwk:/);
    assert.equal(header.kid, payload.iss + '#0');
    assert.equal(header.typ, 'dc+sd-jwt');
    const issuerJwk = JSON.parse(Buffer.from(payload.iss.slice('did:jwk:'.length), 'base64url').toString());
    assert.ok(verify(issuerJwk, input, sig), 'signed with the key of its did:jwk');
    const now = Math.floor(Date.now() / 1000);
    assert.ok(payload.exp < now && payload.nbf > now);
    assert.deepEqual(payload.status, { status_list: { idx: 7, uri: 'https://s.example/l/1' } });
    assert.deepEqual(payload.cnf.jwk, { kty: 'EC', crv: 'P-256', x: holder.x, y: holder.y });
});

test('disclosures: every claim committed in _sd, roles per element', async () => {
    const { payload, discs } = parts(await mint({ holder_jwk: holder, claims, local_key: 'new' }));
    const byDigest = Object.fromEntries(discs.map((d) => [sha256(d), b64json(d)]));
    const top = payload._sd.map((d) => byDigest[d]);
    assert.deepEqual(top.map((d) => d[1]).sort(), ['name', 'org_did', 'roles']);
    const roles = top.find((d) => d[1] === 'roles')[2].map((r) => byDigest[r['...']][1]);
    assert.deepEqual(roles, ['data_analyst', 'operator']);
    assert.equal(payload.roles, undefined, 'no claim in clear when it is disclosed');
});

test('the trusted signer: its API is called with the key reference, its raw signature is used', async () => {
    const key = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    let seen = null;
    const srv = http.createServer((req, res) => {
        let b = ''; req.on('data', (c) => { b += c; });
        req.on('end', () => {
            seen = JSON.parse(b);
            const sig = crypto.sign('sha256', Buffer.from(seen.data, 'base64'), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
            res.end(JSON.stringify({ signature: sig.toString('base64') }));
        });
    }).listen(0);
    try {
        const url = 'http://127.0.0.1:' + srv.address().port + '/v1/sign';
        const s = await mint({ holder_jwk: holder, claims, iss: 'did:web:issuer.example', kid: 'did:web:issuer.example#eckey',
            signer: { url, namespace: 'ns', group: 'g', key: 'eckey' }, iat: { offset: -7200 }, exp: { offset: -3600 } });
        const { header, payload, input, sig } = parts(s);
        assert.deepEqual([seen.namespace, seen.group, seen.key], ['ns', 'g', 'eckey']);
        assert.equal(Buffer.from(seen.data, 'base64').toString(), input);
        assert.ok(verify(key.publicKey.export({ format: 'jwk' }), input, sig));
        assert.equal(header.kid, 'did:web:issuer.example#eckey');
        assert.ok(payload.exp < Math.floor(Date.now() / 1000));
    } finally { srv.close(); }
});

test('a signer answer that is not an ES256 signature is an error, not a credential', async () => {
    const srv = http.createServer((req, res) => { req.resume(); req.on('end', () => res.end(JSON.stringify({ signature: Buffer.alloc(10).toString('base64') }))); }).listen(0);
    try {
        const url = 'http://127.0.0.1:' + srv.address().port + '/v1/sign';
        await assert.rejects(mint({ holder_jwk: holder, claims, iss: 'did:web:i', kid: 'did:web:i#k', signer: { url, namespace: 'n', group: 'g', key: 'k' } }), /not an ES256 signature/);
    } finally { srv.close(); }
});

test('missing inputs are refused', async () => {
    await assert.rejects(mint({ claims, local_key: 'new' }), /holder_jwk/);
    await assert.rejects(mint({ holder_jwk: holder, local_key: 'new' }), /claims/);
    await assert.rejects(mint({ holder_jwk: holder, claims }), /signer or local_key/);
    await assert.rejects(mint({ holder_jwk: holder, claims, signer: { url: 'http://x' } }), /iss and kid|signer\./);
    await assert.rejects(mint({ holder_jwk: holder, claims, local_key: 'new', exp: 'tomorrow' }), /unix seconds/);
});

test('a presentation: key binding over the disclosures kept, signed by the holder key, sd_hash as asked', async () => {
    const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const priv = pair.privateKey.export({ format: 'jwk' });
    const sdjwt = await mint({ holder_jwk: priv, claims, local_key: 'new' });
    const all = parts(sdjwt).discs;
    const vp = await present({ sdjwt, keep: [0], aud: 'https://provider.example', nonce: 'n-1', iat: { offset: -600 }, local_key: priv });
    const segs = vp.split('~');
    const kb = segs.pop();
    assert.equal(segs.length, 2, 'the issuer JWT and the one disclosure kept');
    assert.equal(segs[1], all[0]);
    const [h, p, sig] = kb.split('.');
    assert.deepEqual(b64json(h), { alg: 'ES256', typ: 'kb+jwt' });
    const payload = b64json(p);
    assert.equal(payload.aud, 'https://provider.example');
    assert.equal(payload.nonce, 'n-1');
    assert.ok(payload.iat < Math.floor(Date.now() / 1000) - 500);
    assert.equal(payload.sd_hash, sha256(segs.join('~') + '~'));
    assert.ok(verify(pair.publicKey.export({ format: 'jwk' }), h + '.' + p, Buffer.from(sig, 'base64url')));
    const forged = await present({ sdjwt, aud: 'a', nonce: 'n', sd_hash: 'not-the-hash', local_key: 'new' });
    assert.equal(b64json(forged.split('~').pop().split('.')[1]).sd_hash, 'not-the-hash');
    await assert.rejects(present({ sdjwt, aud: 'a', local_key: 'new' }), /aud and nonce/);
});

test('arguments of the wrong shape are refused, not used', async () => {
    const holder = { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' };
    const base = { holder_jwk: holder, local_key: 'new', claims: { roles: ['a'] } };
    await assert.rejects(mint(null), /spec must be an object/);
    await assert.rejects(mint({ ...base, holder_jwk: { kty: 'EC' } }), /holder_jwk/);
    await assert.rejects(mint({ ...base, disclose: 'roles' }), /disclose/);
    await assert.rejects(mint({ ...base, status: { uri: 'https://s' } }), /status/);
});
