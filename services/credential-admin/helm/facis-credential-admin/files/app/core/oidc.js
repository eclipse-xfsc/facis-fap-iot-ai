// SPDX-License-Identifier: Apache-2.0
// OpenID Connect login against a Keycloak realm (the FACIS realm): authorization
// code with PKCE, as a confidential client, and verification of the ID token
// (issuer, audience, expiry, nonce, signature from the realm's JWKS).
'use strict';
const crypto = require('crypto');

const b64url = (b) => Buffer.from(b).toString('base64url');
const ALGS = { RS256: 'RSA-SHA256', RS384: 'RSA-SHA384', RS512: 'RSA-SHA512', ES256: 'SHA256', ES384: 'SHA384', PS256: 'RSA-SHA256' };

class Oidc {
    // cfg: {issuer, clientId, clientSecret, redirectUri, scope, fetch}
    constructor(cfg) {
        this.cfg = cfg;
        this.fetch = cfg.fetch || fetch;
        this.meta = null;
        this.jwks = null;
        this.jwksAt = 0;
    }
    async metadata() {
        if (this.meta) return this.meta;
        const r = await this.fetch(this.cfg.issuer.replace(/\/+$/, '') + '/.well-known/openid-configuration', { signal: AbortSignal.timeout(10000) });
        if (!r.ok) throw new Error('OIDC discovery: HTTP ' + r.status);
        const m = await r.json();
        if (m.issuer !== this.cfg.issuer) throw new Error('OIDC discovery: issuer mismatch');
        this.meta = m;
        return m;
    }
    // The login redirect, and what the callback needs to check.
    async start() {
        const m = await this.metadata();
        const verifier = b64url(crypto.randomBytes(32));
        const state = b64url(crypto.randomBytes(24));
        const nonce = b64url(crypto.randomBytes(24));
        const u = new URL(m.authorization_endpoint);
        u.search = new URLSearchParams({
            response_type: 'code', client_id: this.cfg.clientId, redirect_uri: this.cfg.redirectUri,
            scope: this.cfg.scope || 'openid profile email', state, nonce,
            code_challenge: b64url(crypto.createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256'
        }).toString();
        return { url: u.toString(), pending: { state, nonce, verifier, at: Date.now() } };
    }
    async finish(params, pending) {
        if (!pending || typeof params.state !== 'string' || params.state.length !== pending.state.length ||
            !crypto.timingSafeEqual(Buffer.from(params.state), Buffer.from(pending.state))) throw new Error('state mismatch');
        if (Date.now() - pending.at > 600000) throw new Error('login took too long');
        if (params.error) throw new Error('the identity provider refused: ' + String(params.error).slice(0, 60));
        if (typeof params.code !== 'string' || !params.code) throw new Error('no code');
        const m = await this.metadata();
        const r = await this.fetch(m.token_endpoint, {
            method: 'POST', signal: AbortSignal.timeout(10000),
            headers: { 'content-type': 'application/x-www-form-urlencoded',
                authorization: 'Basic ' + Buffer.from(encodeURIComponent(this.cfg.clientId) + ':' + encodeURIComponent(this.cfg.clientSecret)).toString('base64') },
            body: new URLSearchParams({ grant_type: 'authorization_code', code: params.code, redirect_uri: this.cfg.redirectUri, code_verifier: pending.verifier }).toString()
        });
        const t = await r.json().catch(() => ({}));
        if (!r.ok || typeof t.id_token !== 'string') throw new Error('token endpoint: HTTP ' + r.status);
        const claims = await this.verify(t.id_token, pending.nonce);
        return { claims, idToken: t.id_token };
    }
    async key(kid, refresh) {
        if (!this.jwks || refresh || Date.now() - this.jwksAt > 3600000) {
            const m = await this.metadata();
            const r = await this.fetch(m.jwks_uri, { signal: AbortSignal.timeout(10000) });
            if (!r.ok) throw new Error('JWKS: HTTP ' + r.status);
            this.jwks = (await r.json()).keys || [];
            this.jwksAt = Date.now();
        }
        return this.jwks.find((k) => k.kid === kid && (!k.use || k.use === 'sig'));
    }
    async verify(jwt, nonce) {
        const parts = String(jwt).split('.');
        if (parts.length !== 3) throw new Error('malformed ID token');
        const head = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
        const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
        if (!Object.prototype.hasOwnProperty.call(ALGS, head.alg)) throw new Error('ID token algorithm not accepted: ' + head.alg);
        let jwk = await this.key(head.kid, false);
        if (!jwk) jwk = await this.key(head.kid, true);          // key rotation
        if (!jwk) throw new Error('unknown signing key');
        // the algorithm must be the key's: an RSA key verifies RS/PS only, an EC key its own curve
        const kty = { RS: 'RSA', PS: 'RSA', ES: 'EC' }[head.alg.slice(0, 2)];
        const crv = { ES256: 'P-256', ES384: 'P-384' }[head.alg];
        if (jwk.kty !== kty || (crv && jwk.crv !== crv) || (jwk.alg && jwk.alg !== head.alg)) throw new Error('ID token algorithm does not match its key');
        const pub = crypto.createPublicKey({ key: jwk, format: 'jwk' });
        const data = Buffer.from(parts[0] + '.' + parts[1]);
        const sig = Buffer.from(parts[2], 'base64url');
        const opts = head.alg.startsWith('ES') ? { key: pub, dsaEncoding: 'ieee-p1363' }
            : head.alg.startsWith('PS') ? { key: pub, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 } : pub;
        if (!crypto.verify(ALGS[head.alg], data, opts, sig)) throw new Error('bad ID token signature');
        const now = Math.floor(Date.now() / 1000);
        const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
        if (claims.iss !== this.cfg.issuer) throw new Error('ID token issuer mismatch');
        if (!aud.includes(this.cfg.clientId)) throw new Error('ID token audience mismatch');
        if (aud.length > 1 && claims.azp !== this.cfg.clientId) throw new Error('ID token azp mismatch');
        if (typeof claims.exp !== 'number' || claims.exp < now - 30) throw new Error('ID token expired');
        if (claims.nonce !== nonce) throw new Error('ID token nonce mismatch');
        return claims;
    }
    async logoutUrl(idToken, postLogout) {
        const m = await this.metadata();
        if (!m.end_session_endpoint) return postLogout;
        const u = new URL(m.end_session_endpoint);
        u.search = new URLSearchParams({ id_token_hint: idToken, post_logout_redirect_uri: postLogout, client_id: this.cfg.clientId }).toString();
        return u.toString();
    }
}

module.exports = { Oidc };
