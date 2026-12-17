#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Mints SD-JWT VCs for the negative suite: credentials the trusted issuer would
// never issue (expired, not yet valid, vouching for another organisation, ...)
// signed with its real key, and credentials of a foreign issuer.
//
//   mint.js <spec-json>        prints the SD-JWT VC (issuer JWT~disclosures~)
//   mint.js --kb <kb-spec>     prints a presentation: the SD-JWT VC with a key-binding JWT
//
// spec: {
//   holder_jwk:  the holder's public JWK (test-wallet.js key)        required
//   claims:      {org_did, roles, purposes, name, ...}               required
//   disclose:    claim names sent as disclosures (default: all claims; roles per element)
//   roles_whole: true: roles as one disclosure, as the W-Stack issuer does
//   vct, iss, kid                                                     the issuer's values
//   iat, exp, nbf: absolute (unix seconds) or {"offset": seconds from now}
//   status:      {"idx": n, "uri": "..."}  a status list entry (omitted when absent)
//   signer: {"url": ".../v1/sign", "namespace", "group", "key"}   sign with the W-Stack
//                signer (the trusted tenant key; reach it through a port-forward), or
//   local_key:   a private P-256 JWK, or "new": a foreign issuer; iss and kid
//                default to its did:jwk
// }
// kb-spec: {
//   sdjwt:       the SD-JWT VC (issuer JWT~disclosures~)                required
//   keep:        indexes of the disclosures to present (default: all)
//   aud, nonce:  the key binding's audience and nonce                   required
//   iat:         absolute or {"offset": seconds} (default: now)
//   sd_hash:     a value to use instead of the hash of what is presented
//   signer or local_key ("new": a key the credential does not bind): the holder's key
// }
// The trusted signer signs ES256 (P-256): its answer is the raw 64-byte signature.
// Node.js 20+, no dependencies.
'use strict';
const crypto = require('crypto');

const b64u = (b) => Buffer.from(b).toString('base64url');
const sha256 = (s) => crypto.createHash('sha256').update(s, 'ascii').digest('base64url');
const salt = () => crypto.randomBytes(16).toString('base64url');
const pubOf = (jwk) => ({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y });

function time(v, now) {
    if (v === undefined || v === null) return undefined;
    if (typeof v === 'number') return v;
    if (typeof v === 'object' && typeof v.offset === 'number') return now + v.offset;
    throw new Error('times are unix seconds or {"offset": seconds}');
}

// the issuer JWT's payload and the disclosures, before signing
function build(spec, issuer) {
    if (!spec || typeof spec !== 'object') throw new Error('spec must be an object');
    const h = spec.holder_jwk;
    if (!h || h.kty !== 'EC' || !h.crv || typeof h.x !== 'string' || typeof h.y !== 'string') {
        throw new Error('holder_jwk (an EC public key: kty, crv, x, y) is required');
    }
    if (!spec.claims || typeof spec.claims !== 'object') throw new Error('claims are required');
    if (spec.disclose !== undefined && !(Array.isArray(spec.disclose) && spec.disclose.every((x) => typeof x === 'string'))) {
        throw new Error('disclose: an array of claim names');
    }
    if (spec.status && !(Number.isInteger(spec.status.idx) && spec.status.idx >= 0 && typeof spec.status.uri === 'string')) {
        throw new Error('status: {"idx": <integer>, "uri": "<status list>"}');
    }
    const now = Math.floor(Date.now() / 1000);
    const disclose = new Set(spec.disclose || Object.keys(spec.claims));
    const discs = [];
    const sd = [];
    const payload = {};
    for (const [name, value] of Object.entries(spec.claims)) {
        if (!disclose.has(name)) { payload[name] = value; continue; }
        let v = value;
        if (name === 'roles' && Array.isArray(value) && !spec.roles_whole) {
            v = value.map((r) => { const d = b64u(JSON.stringify([salt(), r])); discs.push(d); return { '...': sha256(d) }; });
        }
        const d = b64u(JSON.stringify([salt(), name, v]));
        discs.push(d);
        sd.push(sha256(d));
    }
    Object.assign(payload, {
        iss: spec.iss || issuer.iss,
        vct: spec.vct || 'FapIotAiRoleCredential',
        iat: time(spec.iat, now) ?? now,
        exp: time(spec.exp, now) ?? now + 3600,
        cnf: { jwk: pubOf(spec.holder_jwk) },
        _sd_alg: 'sha-256',
        _sd: sd.sort()
    });
    const nbf = time(spec.nbf, now);
    if (nbf !== undefined) payload.nbf = nbf;
    if (spec.status) payload.status = { status_list: { idx: spec.status.idx, uri: spec.status.uri } };
    const header = { alg: 'ES256', typ: 'dc+sd-jwt', kid: spec.kid || issuer.kid };
    if (!payload.iss || !header.kid) throw new Error('iss and kid are required with a trusted signer');
    return { header, payload, discs };
}

async function signWith(spec, input) {
    if (spec.signer) {
        const s = spec.signer;
        for (const k of ['url', 'namespace', 'group', 'key']) if (!s[k]) throw new Error('signer.' + k + ' is required');
        const r = await fetch(s.url, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(20000),
            body: JSON.stringify({ namespace: s.namespace, group: s.group, key: s.key, data: Buffer.from(input).toString('base64') }) });
        const text = await r.text();
        if (!r.ok) throw new Error('signer: HTTP ' + r.status + ' ' + text.slice(0, 200));
        const sig = Buffer.from(String(JSON.parse(text).signature || ''), 'base64');
        if (sig.length !== 64) throw new Error('signer: not an ES256 signature (' + sig.length + ' bytes)');
        return sig;
    }
    const key = crypto.createPrivateKey({ key: spec.__localKey, format: 'jwk' });
    return crypto.sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' });
}

async function mint(spec) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new Error('spec must be an object');
    let issuer = {};
    if (!spec.signer) {
        if (!spec.local_key) throw new Error('signer or local_key is required');
        const jwk = spec.local_key === 'new'
            ? crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' }) : spec.local_key;
        const id = 'did:jwk:' + b64u(JSON.stringify(pubOf(jwk)));
        issuer = { iss: id, kid: id + '#0' };
        spec = Object.assign({}, spec, { __localKey: jwk });
    }
    const { header, payload, discs } = build(spec, issuer);
    const input = b64u(JSON.stringify(header)) + '.' + b64u(JSON.stringify(payload));
    const sig = await signWith(spec, input);
    return input + '.' + b64u(sig) + '~' + discs.map((d) => d + '~').join('');
}

// a presentation: the credential, the disclosures kept, and a key-binding JWT over them
async function present(spec) {
    if (!spec || typeof spec.sdjwt !== 'string' || !spec.sdjwt.includes('~')) throw new Error('sdjwt is required');
    if (!spec.aud || !spec.nonce) throw new Error('aud and nonce are required');
    const [ijwt, ...rest] = spec.sdjwt.split('~');
    const discs = rest.filter(Boolean);
    if (spec.keep !== undefined && !(Array.isArray(spec.keep) && spec.keep.every((i) => Number.isInteger(i) && i >= 0 && i < discs.length))) {
        throw new Error('keep: indexes of the credential\'s ' + discs.length + ' disclosures');
    }
    const kept = spec.keep ? spec.keep.map((i) => discs[i]) : discs;
    const presented = ijwt + '~' + kept.map((d) => d + '~').join('');
    if (!spec.signer) {
        if (!spec.local_key) throw new Error('signer or local_key is required');
        const jwk = spec.local_key === 'new'
            ? crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' }) : spec.local_key;
        spec = Object.assign({}, spec, { __localKey: jwk });
    }
    const now = Math.floor(Date.now() / 1000);
    const header = { alg: 'ES256', typ: 'kb+jwt' };
    const payload = { aud: spec.aud, nonce: spec.nonce, iat: time(spec.iat, now) ?? now,
        sd_hash: spec.sd_hash || sha256(presented) };
    const input = b64u(JSON.stringify(header)) + '.' + b64u(JSON.stringify(payload));
    return presented + input + '.' + b64u(await signWith(spec, input));
}

module.exports = { mint, build, present };

if (require.main === module) {
    const kb = process.argv[2] === '--kb';
    let spec;
    try { spec = JSON.parse(process.argv[kb ? 3 : 2] || ''); } catch (e) {
        console.error('usage: mint.js <spec-json> | mint.js --kb <kb-spec-json>'); process.exit(2);
    }
    (kb ? present(spec) : mint(spec)).then((s) => console.log(s), (e) => { console.error(e.message); process.exit(1); });
}
