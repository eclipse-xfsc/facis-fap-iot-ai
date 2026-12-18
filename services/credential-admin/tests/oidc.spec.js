// SPDX-License-Identifier: Apache-2.0
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { Oidc } = require('../app/core/oidc');

const ISS = 'https://kc.example/realms/facis';
function provider() {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = Object.assign(publicKey.export({ format: 'jwk' }), { kid: 'k1', use: 'sig', alg: 'RS256' });
    const sign = (claims, head) => {
        const h = Buffer.from(JSON.stringify(Object.assign({ alg: 'RS256', kid: 'k1', typ: 'JWT' }, head))).toString('base64url');
        const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
        return h + '.' + p + '.' + crypto.sign('RSA-SHA256', Buffer.from(h + '.' + p), privateKey).toString('base64url');
    };
    const state = { idToken: null, tokenRequests: [] };
    const fetch = async (u, opts) => {
        const json = (o, status) => ({ ok: (status || 200) < 300, status: status || 200, json: async () => o });
        if (u === ISS + '/.well-known/openid-configuration') return json({ issuer: ISS, authorization_endpoint: ISS + '/auth', token_endpoint: ISS + '/token', jwks_uri: ISS + '/certs', end_session_endpoint: ISS + '/logout' });
        if (u === ISS + '/certs') return json({ keys: [jwk] });
        if (u === ISS + '/token') { state.tokenRequests.push(opts); return json({ id_token: state.idToken }); }
        return json({}, 404);
    };
    return { sign, fetch, state };
}
const client = (fetch) => new Oidc({ issuer: ISS, clientId: 'facis-credential-admin', clientSecret: 's3cret', redirectUri: 'https://app.example/callback', fetch });

test('login: PKCE and state in the redirect, code exchanged with the verifier, ID token checked', async () => {
    const pv = provider();
    const o = client(pv.fetch);
    const { url, pending } = await o.start();
    const q = new URL(url).searchParams;
    assert.strictEqual(q.get('code_challenge_method'), 'S256');
    assert.strictEqual(q.get('code_challenge'), crypto.createHash('sha256').update(pending.verifier).digest('base64url'));
    assert.strictEqual(q.get('state'), pending.state);
    const now = Math.floor(Date.now() / 1000);
    pv.state.idToken = pv.sign({ iss: ISS, aud: 'facis-credential-admin', exp: now + 300, iat: now, nonce: pending.nonce, sub: 'u1' });
    const { claims } = await o.finish({ code: 'c1', state: pending.state }, pending);
    assert.strictEqual(claims.sub, 'u1');
    const body = new URLSearchParams(pv.state.tokenRequests[0].body);
    assert.strictEqual(body.get('code_verifier'), pending.verifier);
});

test('login refused: wrong state, nonce, audience, issuer, expiry, signature or algorithm', async () => {
    const pv = provider();
    const o = client(pv.fetch);
    const { pending } = await o.start();
    const now = Math.floor(Date.now() / 1000);
    const good = { iss: ISS, aud: 'facis-credential-admin', exp: now + 300, nonce: pending.nonce, sub: 'u1' };
    await assert.rejects(o.finish({ code: 'c', state: 'x'.repeat(pending.state.length) }, pending), /state/);
    const cases = [
        [pv.sign(Object.assign({}, good, { nonce: 'other' })), /nonce/],
        [pv.sign(Object.assign({}, good, { aud: 'another-app' })), /audience/],
        [pv.sign(Object.assign({}, good, { iss: 'https://evil.example' })), /issuer/],
        [pv.sign(Object.assign({}, good, { exp: now - 120 })), /expired/],
        [pv.sign(good, { alg: 'none' }), /algorithm/],
        [pv.sign(good).replace(/\.[^.]+$/, '.' + Buffer.from('forged').toString('base64url')), /signature/],
        [pv.sign(good, { kid: 'unknown' }), /unknown signing key/]
    ];
    for (const [tok, re] of cases) {
        pv.state.idToken = tok;
        await assert.rejects(o.finish({ code: 'c', state: pending.state }, pending), re);
    }
});

test('login refused: an algorithm that is not the key\'s', async () => {
    const pv = provider();
    const o = client(pv.fetch);
    const { pending } = await o.start();
    const now = Math.floor(Date.now() / 1000);
    const good = { iss: ISS, aud: 'facis-credential-admin', exp: now + 300, nonce: pending.nonce, sub: 'u1' };
    // an RS256 signature under alg PS256 or ES256: the RSA key, its alg RS256, accepts neither
    for (const alg of ['ES256', 'PS256']) {
        pv.state.idToken = pv.sign(good, { alg });
        await assert.rejects(o.finish({ code: 'c', state: pending.state }, pending), /does not match its key/);
    }
});
