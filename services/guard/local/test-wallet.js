#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Test wallet for the guard's local checks. Never a real wallet: it keeps its
// key and credentials in a plain file and has no user interface.
//
//   receive <credential-offer-uri>       OID4VCI, pre-authorized code: token,
//        nonce, proof of the holder key (ES256), credential. The credential is
//        stored in the wallet file.
//   present <openid4vp-link> [case-json] OID4VP with DCQL, response mode
//        direct_post: fetches the request object, selects a stored credential
//        matching the query, presents it (SD-JWT VC with a key-binding JWT),
//        posts it to the verifier. Exits 0 once the verifier took it, 4 when the
//        verifier refused it (4xx), 5 when the verifier failed (5xx), 3 for a case
//        it cannot play (see below), 1 on an error.
//   holder                               prints the holder DID (did:jwk).
//   has <roles-json>                     exit 0 if an SD-JWT credential with exactly
//        those roles is stored, 1 otherwise.
//   import <label> <sd-jwt>              stores an SD-JWT VC made elsewhere (the
//        negative suite's minted credentials) under a label.
//   key                                  prints the holder's public JWK.
//
// case-json (the e2e check's cases): {"roles": [...]} selects a credential with
// exactly those roles; {"use": "<label>"} selects an imported one instead;
// {"tamper": "<what>"} makes one part wrong on purpose:
//   nonce, audience        the key-binding JWT's nonce / audience
//   holder                 the key-binding JWT signed by another key
//   no-kb                  no key-binding JWT at all
//   sd-hash                a key-binding JWT over other disclosures
//   extra-disclosure       a disclosure the issuer did not commit to (role administrator)
//   drop-roles             the roles disclosures left out
//   stale-iat, future-iat  the key-binding JWT issued an hour ago / in an hour
//   kb-alg-none, kb-hs256  the key-binding JWT unsigned / signed with a shared secret
//   issuer-signature       one byte of the issuer's signature changed
//   query-id               the presentation under another DCQL query id
//   state                  the response posted with another state
//   replay                 the vp_token of the previous presentation, sent again
// "revoked" and "issuer" are not played (exit 3).
//
// Env: WALLET_FILE   wallet file (default ./.test-wallet.json)
//      WALLET_ORIGIN_MAP  "https://a=https://b,..." rewrites URLs before each
//                     request (a local W-Stack serving its public URLs elsewhere)
//      WALLET_INSECURE=1  do not check TLS certificates (local only)
// Node.js 18+, no dependencies.
'use strict';
const crypto = require('crypto');
const fs = require('fs');

const FILE = process.env.WALLET_FILE || '.test-wallet.json';
if (process.env.WALLET_INSECURE === '1') process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
const originMap = (process.env.WALLET_ORIGIN_MAP || '').split(',').filter(Boolean).map((p) => p.split('='));
const mapUrl = (u) => originMap.reduce((acc, [from, to]) => (acc.startsWith(from) ? to + acc.slice(from.length) : acc), u);

const b64u = (b) => Buffer.from(b).toString('base64url');
const b64json = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
const sha256 = (s) => crypto.createHash('sha256').update(s, 'ascii').digest('base64url');

function load() {
    try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) { /* new wallet */ }
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const w = { key: privateKey.export({ format: 'jwk' }), credentials: [] };
    save(w);
    return w;
}
function save(w) { fs.writeFileSync(FILE, JSON.stringify(w, null, 2), { mode: 0o600 }); }
const pub = (jwk) => ({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y });
const did = (jwk) => 'did:jwk:' + b64u(JSON.stringify(pub(jwk)));
function sign(jwk, header, payload) {
    const input = b64u(JSON.stringify(header)) + '.' + b64u(JSON.stringify(payload));
    const key = crypto.createPrivateKey({ key: jwk, format: 'jwk' });
    return input + '.' + b64u(crypto.sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' }));
}

async function http(method, url, opts) {
    opts = opts || {};
    const r = await fetch(mapUrl(url), { method, headers: opts.headers || {}, body: opts.body, redirect: 'manual' });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch (e) { /* not JSON */ }
    if (!r.ok && !opts.allowError) throw new Error(method + ' ' + url + ': HTTP ' + r.status + ' ' + text.slice(0, 300));
    return { status: r.status, text, json };
}
const form = (o) => new URLSearchParams(o).toString();
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };

async function receive(offerUri) {
    const w = load();
    const q = new URL(offerUri.replace(/^openid-credential-offer:\/\//, 'https://x/')).searchParams;
    const offer = q.get('credential_offer') ? JSON.parse(q.get('credential_offer'))
        : (await http('GET', q.get('credential_offer_uri'))).json;
    const issuer = offer.credential_issuer.replace(/\/$/, '');
    const md = (await http('GET', issuer + '/.well-known/openid-credential-issuer')).json;
    const as = (md.authorization_servers && md.authorization_servers[0]) || issuer;
    let tokenEndpoint = null;
    for (const p of ['/.well-known/oauth-authorization-server', '/.well-known/openid-configuration']) {
        const r = await http('GET', as.replace(/\/$/, '') + p, { allowError: true });
        if (r.json && r.json.token_endpoint) { tokenEndpoint = r.json.token_endpoint; break; }
    }
    if (!tokenEndpoint) throw new Error('no token endpoint for ' + as);
    const grant = offer.grants['urn:ietf:params:oauth:grant-type:pre-authorized_code'];
    const tok = (await http('POST', tokenEndpoint, { headers: FORM, body: form({
        grant_type: 'urn:ietf:params:oauth:grant-type:pre-authorized_code', 'pre-authorized_code': grant['pre-authorized_code'] }) })).json;
    const configId = offer.credential_configuration_ids[0];
    const conf = md.credential_configurations_supported[configId] || {};
    let last = null;
    for (let attempt = 0; attempt < 3; attempt++) {
        let nonce = tok.c_nonce;
        if (md.nonce_endpoint) nonce = (await http('POST', md.nonce_endpoint)).json.c_nonce;
        const proof = sign(w.key, { typ: 'openid4vci-proof+jwt', alg: 'ES256', jwk: pub(w.key) },
            { aud: offer.credential_issuer, iat: Math.floor(Date.now() / 1000), nonce });
        const r = await http('POST', md.credential_endpoint, { allowError: true,
            headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tok.access_token },
            body: JSON.stringify({ credential_configuration_id: configId, proofs: { jwt: [proof] } }) });
        if (r.status === 200 && r.json) {
            const cred = (r.json.credentials && r.json.credentials[0] && r.json.credentials[0].credential) || r.json.credential;
            w.credentials.push({ configuration: configId, format: conf.format, vct: conf.vct, credential: cred, received: new Date().toISOString() });
            save(w);
            const shown = conf.credential_metadata && conf.credential_metadata.display && conf.credential_metadata.display[0];
            console.log(JSON.stringify({ received: configId, title: (shown && shown.name) || undefined, format: conf.format, holder: did(w.key) }));
            return;
        }
        last = r;
        await new Promise((res) => setTimeout(res, 2000));
    }
    throw new Error('credential endpoint: HTTP ' + last.status + ' ' + last.text.slice(0, 300));
}

function sdClaims(compact) {
    const [ijwt, ...rest] = compact.split('~');
    const p = b64json(ijwt.split('.')[1]);
    const out = Object.assign({}, p);
    for (const d of rest.filter(Boolean)) {
        const a = b64json(d);
        if (a.length === 3) out[a[1]] = a[2];
    }
    if (Array.isArray(out.roles)) {
        const vals = {};
        for (const d of rest.filter(Boolean)) { const a = b64json(d); if (a.length === 2) vals[sha256(d)] = a[1]; }
        out.roles = out.roles.map((x) => (x && x['...'] ? vals[x['...']] : x)).filter((x) => x !== undefined);
    }
    return out;
}

async function present(link, caseJson) {
    const c = caseJson ? JSON.parse(caseJson) : {};
    if (c.roles !== undefined && !Array.isArray(c.roles)) throw new Error('case roles must be an array');
    if (c.revoked || c.issuer) { console.error('case not played by this wallet: ' + (c.revoked ? 'revoked' : 'issuer')); process.exit(3); }
    const w = load();
    const q = new URL(link.replace(/^openid4vp:\/\//, 'https://x/')).searchParams;
    const ro = await http('GET', q.get('request_uri'));
    const req = b64json(ro.text.trim().split('.')[1]);
    const query = (req.dcql_query && req.dcql_query.credentials || [])[0];
    if (!query) throw new Error('request has no DCQL credential query');
    const t = c.tamper || '';
    if (t && !TAMPER.includes(t)) throw new Error('unknown tamper: ' + t);
    let vpToken;
    if (t === 'replay') {
        if (!w.lastVpToken) { console.error('no earlier presentation to replay'); process.exit(3); }
        vpToken = w.lastVpToken;
    } else {
        const want = c.roles ? JSON.stringify([...c.roles].sort()) : null;
        const cred = [...w.credentials].reverse().find((x) => x.format === 'dc+sd-jwt' && x.format === query.format &&
            (c.use ? x.label === c.use : !x.label) &&
            (c.use || !query.meta || !query.meta.vct_values || query.meta.vct_values.includes(x.vct)) &&
            (!want || JSON.stringify([...(sdClaims(x.credential).roles || [])].sort()) === want));
        if (!cred) { console.error('no stored credential matches the query' + (want ? ' with roles ' + want : '') + (c.use ? ' labelled ' + c.use : '')); process.exit(3); }
        const presented = tamperCredential(cred.credential.endsWith('~') ? cred.credential : cred.credential + '~', t);
        vpToken = { [t === 'query-id' ? query.id + '-other' : query.id]: [t === 'no-kb' ? presented : presented + keyBinding(w, req, presented, t)] };
    }
    const r = await http('POST', req.response_uri, { allowError: true, headers: FORM,
        body: form({ vp_token: JSON.stringify(vpToken), state: t === 'state' ? 'another-state' : (req.state || '') }) });
    // the replay case sends the last presentation the verifier took: an accepted, ordinary one
    if (!t && !c.use && r.status < 400) { w.lastVpToken = vpToken; save(w); }
    console.log(JSON.stringify({ posted: query.id, http: r.status, holder: did(w.key), tamper: t || undefined,
        refused: r.status >= 400 ? (r.text || '').slice(0, 300) : undefined }));
    // a verifier that refuses the presentation answers 4xx: the login then fails, which is the point.
    // A 5xx is the verifier (or the gateway in front of it) failing, not a refusal
    if (r.status >= 500) process.exit(5);
    if (r.status >= 400) process.exit(4);
}

const TAMPER = ['nonce', 'audience', 'holder', 'no-kb', 'sd-hash', 'extra-disclosure', 'drop-roles', 'stale-iat', 'future-iat',
    'kb-alg-none', 'kb-hs256', 'issuer-signature', 'query-id', 'state', 'replay'];

// the issued SD-JWT (issuer JWT~disclosures~) as the case wants it presented
function tamperCredential(presented, t) {
    const [ijwt, ...rest] = presented.split('~');
    let discs = rest.filter(Boolean);
    let issuerJwt = ijwt;
    if (t === 'extra-disclosure') discs = discs.concat(b64u(JSON.stringify([crypto.randomBytes(16).toString('base64url'), 'roles', ['administrator']])));
    if (t === 'drop-roles') {
        const roleDigests = new Set();
        for (const d of discs) {
            const a = b64json(d);
            if (a.length === 3 && a[1] === 'roles' && Array.isArray(a[2])) a[2].forEach((x) => x && x['...'] && roleDigests.add(x['...']));
        }
        discs = discs.filter((d) => { const a = b64json(d); return !(a.length === 3 && a[1] === 'roles') && !roleDigests.has(sha256(d)); });
    }
    if (t === 'issuer-signature') {
        const [h, p, s] = ijwt.split('.');
        const sig = Buffer.from(s, 'base64url');
        sig[sig.length - 1] ^= 0x01;
        issuerJwt = [h, p, b64u(sig)].join('.');
    }
    return issuerJwt + '~' + discs.map((d) => d + '~').join('');
}

function keyBinding(w, req, presented, t) {
    const now = Math.floor(Date.now() / 1000);
    const payload = {
        nonce: t === 'nonce' ? 'another-nonce' : req.nonce,
        aud: t === 'audience' ? 'did:web:another-verifier.example' : req.client_id,
        iat: t === 'stale-iat' ? now - 3600 : t === 'future-iat' ? now + 3600 : now,
        sd_hash: t === 'sd-hash' ? sha256(presented + 'other~') : sha256(presented) };
    if (t === 'kb-alg-none') return b64u(JSON.stringify({ typ: 'kb+jwt', alg: 'none' })) + '.' + b64u(JSON.stringify(payload)) + '.';
    if (t === 'kb-hs256') {
        const input = b64u(JSON.stringify({ typ: 'kb+jwt', alg: 'HS256' })) + '.' + b64u(JSON.stringify(payload));
        return input + '.' + crypto.createHmac('sha256', 'shared-secret').update(input).digest('base64url');
    }
    const key = t === 'holder' ? crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' }) : w.key;
    return sign(key, { typ: 'kb+jwt', alg: 'ES256' }, payload);
}

function importCredential(label, sdjwt) {
    if (!label || !/^[A-Za-z0-9_.-]{1,64}$/.test(label)) throw new Error('label: letters, digits, _ . - only');
    if (!sdjwt || sdjwt.split('~')[0].split('.').length !== 3) throw new Error('not an SD-JWT');
    const w = load();
    const p = b64json(sdjwt.split('~')[0].split('.')[1]);
    w.credentials = w.credentials.filter((x) => x.label !== label);
    w.credentials.push({ label, format: 'dc+sd-jwt', vct: p.vct, credential: sdjwt, received: new Date().toISOString() });
    save(w);
    console.log(JSON.stringify({ imported: label, vct: p.vct, iss: p.iss }));
}

function has(rolesJson) {
    let roles;
    try { roles = JSON.parse(rolesJson); } catch (e) { roles = null; }
    if (!Array.isArray(roles) || !roles.every((x) => typeof x === 'string')) {
        console.error('has: a JSON array of role names'); process.exit(2);
    }
    const want = JSON.stringify([...roles].sort());
    const ok = load().credentials.some((x) => x.format === 'dc+sd-jwt' && !x.label && JSON.stringify([...(sdClaims(x.credential).roles || [])].sort()) === want);
    process.exit(ok ? 0 : 1);
}

const [cmd, a1, a2] = process.argv.slice(2);
if (cmd === 'has') has(a1);
const run = cmd === 'receive' ? receive(a1) : cmd === 'present' ? present(a1, a2)
    : cmd === 'holder' ? Promise.resolve(console.log(did(load().key)))
        : cmd === 'key' ? Promise.resolve(console.log(JSON.stringify(pub(load().key))))
            : cmd === 'import' ? Promise.resolve().then(() => importCredential(a1, a2)) : null;
if (!run) { console.error('usage: test-wallet.js receive <offer-uri> | present <openid4vp-link> [case-json] | holder | key | has <roles-json> | import <label> <sd-jwt>'); process.exit(2); }
run.catch((e) => { console.error(e.message); process.exit(1); });
