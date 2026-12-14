// SPDX-License-Identifier: Apache-2.0
// Test issuer of the local W-Stack: an issuing plugin with named credential
// types. Local tests only.
//
// The W-Stack's dummy content signer issues one fixed type under one fixed name
// ("SDJWT Credential"). This plugin adds the project's types, FapIotAiRoleCredential
// and FacisParticipantCredential, as SD-JWT VCs. The role credential has one
// configuration per role, so a wallet offers it under the role's title; its type
// (vct) is the same for all of them, and the role is in its claims. It registers them
// next to the dummy signer's and has the W-Stack issue and sign them, the way
// any issuing plugin does:
//   <- wellknown.issuer.registration   registers its credential configurations
//   -> credential.offer.url            asks the issuance service for an offer
//   <- facis.local.issuer.issue        is asked for the credential of an offer
//   -> signer /v1/credential           the tenant's key signs it
// HTTP (cluster-internal): POST /offers {roles, claims} or {configuration, claims}
//   returns {id, offer, qr, configuration, title}; GET /offers the recent ones and
//   what became of them; GET / a page that does both (ui.sh opens it on
//   localhost); GET /api/schema/<type> the SD-JWT VC type metadata; GET /types;
//   GET /healthz. GET /offers/<id> one offer, with the status list entry of its
//   credential once issued ({statusListUri, index}), for revoking it later.
//   With API_TOKEN set (from a Secret), the offer routes answer only callers that
//   send it as a Bearer token (the organisation credential administration app),
//   and the page can no longer issue. Without it, whoever reaches the issuer
//   issues credentials: it is only ever port-forwarded. GET /wallet/issuer-metadata,
//   GET /wallet/oauth-metadata and POST /wallet/token, GET /wallet/request/<state>/request-object/request.jwt:
//   the W-Stack's own answers, corrected where strict wallets refuse them (see
//   strictIssuerMetadata and requestObject below). Offers and token checks: offers.js.
// Node.js 18+, no dependencies.
'use strict';
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const fs = require('fs');
const qrcode = require('./qrcode.js');
const { createOffers, statusOf, isSdJwt, apiToken, bearerOk: bearerMatches } = require('./offers.js');

const PORT = Number(process.env.PORT || 8080);
const TENANT = process.env.TENANT || 'connector';
const GROUP = process.env.GROUP || 'default';
const ORIGIN = String(process.env.ORIGIN || '').replace(/\/+$/, '');   // https://<tenant host>
const NATS = new URL(process.env.NATS_URL || 'nats://nats.infrastructure.svc.cluster.local:4222');
const SIGNER = process.env.SIGNER_CREDENTIAL_URL || 'http://signer.ocm-wstack.svc.cluster.local:8080/v1/credential';
const WELL_KNOWN = process.env.WELL_KNOWN_URL || 'http://well-known-service.ocm-wstack.svc.cluster.local:8080';
const BRIDGE = process.env.BRIDGE_URL || 'http://pre-authorization-bridge-service.ocm-wstack.svc.cluster.local:8080';
const VERIFIER = process.env.VERIFIER_URL || 'http://credential-verification-service.ocm-wstack.svc.cluster.local:8080';
const SIGN = process.env.SIGNER_SIGN_URL || 'http://signer.ocm-wstack.svc.cluster.local:8080/v1/sign';
const TOPIC = 'facis.local.issuer';
let API_TOKEN;
try { API_TOKEN = apiToken(process.env); } catch (e) { console.error(e.message); process.exit(2); }
if (!/^https:\/\/[^/]+$/.test(ORIGIN)) { console.error('ORIGIN must be https://<tenant host>'); process.exit(2); }

const ROLES = { administrator: 'Administrator', data_engineer: 'Data engineer', data_scientist: 'Data scientist', data_analyst: 'Data analyst', operator: 'Operator' };
const pascal = (s) => s.split('_').map((w) => w[0].toUpperCase() + w.slice(1)).join('');
const PERSON = { name: 'Name', email: 'E-mail', org_did: 'Organisation', roles: 'Roles', purposes: 'Purposes' };
const TYPES = {};             // credential configurations: id -> {vct, title, ...}; several can share a type
for (const [role, label] of Object.entries(ROLES)) {
    TYPES[pascal(role) + 'RoleCredential'] = { vct: 'FapIotAiRoleCredential', title: label + ' role credential', role, claims: PERSON };
}
TYPES.FapIotAiRoleCredential = { vct: 'FapIotAiRoleCredential', title: 'IoT & AI role credential (several roles)', claims: PERSON };
TYPES.FacisParticipantCredential = { vct: 'FacisParticipantCredential', title: 'FACIS participant credential',
    claims: { legalName: 'Legal name', participantRoles: 'Participant roles' } };
const vctOf = (id) => ORIGIN + '/api/schema/' + TYPES[id].vct;
// the type metadata names the type, not one of its configurations
const TYPE_NAMES = { FapIotAiRoleCredential: 'IoT & AI role credential', FacisParticipantCredential: 'FACIS participant credential' };
const typeForRoles = (roles) => {
    if (!Array.isArray(roles) || roles.length === 0 || !roles.every((r) => Object.prototype.hasOwnProperty.call(ROLES, r))) return null;
    return roles.length === 1 ? pascal(roles[0]) + 'RoleCredential' : 'FapIotAiRoleCredential';
};

const configuration = (id) => ({
    format: 'dc+sd-jwt',
    cryptographic_binding_methods_supported: ['jwk'],
    credential_signing_alg_values_supported: ['ES256'],
    vct: vctOf(id),
    proof_types_supported: { jwt: { proof_signing_alg_values_supported: ['ES256'] } },
    credential_metadata: {
        display: [{ name: TYPES[id].title, locale: 'en-US', background_color: '#0B3D62', text_color: '#FFFFFF' }],
        claims: Object.entries(TYPES[id].claims).map(([k, name]) => ({ path: [k], display: [{ name, locale: 'en-US' }] }))
    },
    topic: TOPIC
});

// --- NATS: the few protocol lines this needs -------------------------------------
let sock = null;
let up = false;
let buf = Buffer.alloc(0);
const subs = new Map();        // subject -> {sid, handler}
const INBOX = '_INBOX.' + crypto.randomBytes(8).toString('hex');
const waiting = new Map();     // reply subject -> resolve
const raw = (s) => { if (sock && !sock.destroyed) sock.write(s); };
const publish = (subject, data, reply) => {
    const b = Buffer.from(data);
    raw('PUB ' + subject + (reply ? ' ' + reply : '') + ' ' + b.length + '\r\n');
    raw(b); raw('\r\n');
};
const request = (subject, data, timeout) => new Promise((resolve, reject) => {
    const reply = INBOX + '.' + crypto.randomBytes(6).toString('hex');
    const t = setTimeout(() => { waiting.delete(reply); reject(new Error('no answer on ' + subject)); }, timeout);
    waiting.set(reply, (d) => { clearTimeout(t); waiting.delete(reply); resolve(d); });
    publish(subject, data, reply);
});
function onMessage(subject, reply, data) {
    if (waiting.has(subject)) return waiting.get(subject)(data);
    const s = subs.get(subject);
    if (s) s.handler(data, reply);
}
function feed(chunk) {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
        const eol = buf.indexOf('\r\n');
        if (eol < 0) return;
        const line = buf.toString('utf8', 0, eol);
        if (line.startsWith('MSG ')) {
            const f = line.split(' ');                       // MSG <subject> <sid> [reply] <bytes>
            const size = Number(f[f.length - 1]);
            if (buf.length < eol + 2 + size + 2) return;
            const data = buf.subarray(eol + 2, eol + 2 + size);
            const reply = f.length === 5 ? f[3] : null;
            buf = buf.subarray(eol + 2 + size + 2);
            onMessage(f[1], reply, data);
            continue;
        }
        buf = buf.subarray(eol + 2);
        if (line.startsWith('PING')) raw('PONG\r\n');
        else if (line.startsWith('INFO')) {
            raw('CONNECT {"verbose":false,"pedantic":false,"name":"facis-local-issuer","lang":"node","version":"1"}\r\n');
            raw('SUB ' + INBOX + '.* 1\r\n');
            let sid = 2;
            for (const subject of subs.keys()) raw('SUB ' + subject + ' ' + (sid++) + '\r\n');
            up = true;
            register();
        } else if (line.startsWith('-ERR')) console.error('nats: ' + line);
    }
}
function connect() {
    buf = Buffer.alloc(0);
    sock = net.connect({ host: NATS.hostname, port: Number(NATS.port || 4222) });
    sock.setKeepAlive(true, 15000);
    sock.on('data', feed);
    sock.on('error', (e) => console.error('nats: ' + e.message));
    sock.on('close', () => { up = false; setTimeout(connect, 2000); });
}
const event = (type, data) => JSON.stringify({ specversion: '1.0', id: crypto.randomUUID(), source: 'facis-local-issuer',
    type, datacontenttype: 'application/json', time: new Date().toISOString(), data });
const dataOf = (b) => JSON.parse(b.toString('utf8')).data || {};

// --- registration, offers, issuance ----------------------------------------------
let registering = false;
async function register() {
    if (!up || registering) return;
    registering = true;
    // one by one: the well-known service rewrites the tenant's list at each event
    for (const id of Object.keys(TYPES)) {
        publish('wellknown.issuer.registration', event('wellknown.issuer.credential.registration',
            { tenant_id: TENANT, request_id: crypto.randomUUID(), issuer: ORIGIN, ConfigurationId: id, CredentialConfiguration: configuration(id) }));
        await new Promise((r) => setTimeout(r, 200));
    }
    registering = false;
}

const offers = createOffers();
// the key a wallet asked the credential for (thumbprint of the proof's jwk, or its DID), for display
function holderOf(proof) {
    try {
        const head = JSON.parse(Buffer.from(String(proof).split('.')[0], 'base64url').toString('utf8'));
        const j = head.jwk;
        if (!j && typeof head.kid === 'string') return head.kid.slice(0, 80);
        const m = j.kty === 'EC' ? { crv: j.crv, kty: j.kty, x: j.x, y: j.y } : j.kty === 'OKP' ? { crv: j.crv, kty: j.kty, x: j.x } : { e: j.e, kty: j.kty, n: j.n };
        return crypto.createHash('sha256').update(JSON.stringify(m)).digest('base64url');
    } catch (e) {
        return null;
    }
}
async function offer(id, claims) {
    const rep = dataOf(await request('credential.offer.url', event('credential.offer.url.v1', {
        tenant_id: TENANT, request_id: crypto.randomUUID(), group_id: GROUP,
        Params: { credentialConfiguration: [{ configuration_id: id }], grantType: 'urn:ietf:params:oauth:grant-type:pre-authorized_code',
            twoFactor: { enabled: false }, nonce: crypto.randomUUID() } }), 30000));
    const link = rep.CredentialOffer && rep.CredentialOffer.credential_offer;
    if (!link || !rep.Code) throw new Error('the issuance service returned no offer: ' + JSON.stringify(rep.error || rep).slice(0, 200));
    const entry = offers.add(rep.Code, id, claims);
    return { id: entry.offerId, offer: link, qr: await qrcode.toString(link, { type: 'svg', errorCorrectionLevel: 'M', margin: 1 }) };
}
async function issue(req) {
<<<<<<< HEAD
    // taken out before signing: one redemption per offer, and a failure is final
    const p = offers.take(req.Code);
    if (!p) throw new Error('no offer with this code (used, expired, or the issuer restarted)');
    let r;
    try {
        r = await fetch(SIGNER, { method: 'POST', signal: AbortSignal.timeout(20000),
            headers: { 'content-type': 'application/json', 'x-origin': ORIGIN + '/api/status', 'x-tenantid': req.tenant_id, 'x-groupid': req.group_id || GROUP },
            body: JSON.stringify({
                '@context': ['https://www.w3.org/2018/credentials/v1', 'https://w3id.org/security/suites/jws-2020/v1'],
                type: ['VerifiableCredential', TYPES[p.id].vct], issuer: 'did:web:' + new URL(ORIGIN).hostname, issuanceDate: new Date().toISOString(),
                format: 'dc+sd-jwt', credentialSubject: buildCredentialSubject(p.id, p.claims), holder: req.Holder || undefined,
                namespace: req.Namespace, group: req.Group, key: req.SignerKey, status: true, statuslisttype: 'application/statuslist+jwt', nonce: req.Code }) });
    } catch (e) {
        offers.failed(p, 'the signer did not answer: ' + e.message);
        throw e;
    }
    let text;
    try {
        text = await r.text();
    } catch (e) {
        // a reply cut off mid-body (connection dropped, or the timeout firing during
        // the read) is a failure, even after a 200
        offers.failed(p, 'the signer reply was cut off: ' + e.message);
        throw e;
    }
=======
    const p = pending.get(req.Code);
    if (!p) throw new Error('no offer with this code (the issuer restarted?)');
    const r = await fetch(SIGNER, { method: 'POST', signal: AbortSignal.timeout(20000),
        headers: { 'content-type': 'application/json', 'x-origin': ORIGIN + '/api/status', 'x-tenantid': req.tenant_id, 'x-groupid': req.group_id || GROUP },
        body: JSON.stringify({
            '@context': ['https://www.w3.org/2018/credentials/v1', 'https://w3id.org/security/suites/jws-2020/v1'],
            type: ['VerifiableCredential', TYPES[p.id].vct], issuer: 'did:web:' + new URL(ORIGIN).hostname, issuanceDate: new Date().toISOString(),
            format: 'dc+sd-jwt', credentialSubject: buildCredentialSubject(p.id, p.claims), holder: req.Holder || undefined,
            namespace: req.Namespace, group: req.Group, key: req.SignerKey, status: true, statuslisttype: 'application/statuslist+jwt', nonce: req.Code }) });
    const text = await r.text();
>>>>>>> 2a3cb1b (qa: address second review of PR 46)
    if (!r.ok) {
        offers.failed(p, 'the signer answered HTTP ' + r.status);
        throw new Error('signer: HTTP ' + r.status + ' ' + text.slice(0, 200));
    }
    const credential = text.replace(/"/g, '').trim();
    if (!isSdJwt(credential)) {
        offers.failed(p, 'the signer answered 200 without an SD-JWT VC');
        throw new Error('signer: no SD-JWT VC in the reply');
    }
    offers.issued(p, { holder: holderOf(req.Holder), status: statusOf(credential) });
    console.log('issued: ' + TYPES[p.id].title);
    return credential;
}
subs.set(TOPIC + '.issue', { handler: async (data, reply) => {
    let req = {};
    const out = {};
    try {
        req = dataOf(data);
        out.Credential = await issue(req);
        out.Format = 'dc+sd-jwt';
    } catch (e) {
        console.error('issue: ' + e.message);
        out.error = { id: 'credential-issue-error', status: 400, msg: e.message };
    }
    if (reply) publish(reply, event('facis.local.issuer', Object.assign({ tenant_id: req.tenant_id, request_id: req.request_id, group_id: req.group_id }, out)));
} });

// --- corrections for strict wallets --------------------------------------------
// Answers of the pinned W-Stack release that wallets refuse (seen with walt.id).
// 1 and 3 are faults, to fix upstream; then these can go.
//   1. The dummy content signer's DeveloperCredential declares the binding method
//      "did" (OpenID4VCI: "did:<method>") and a JOSE algorithm for ldp_vc: one bad
//      entry and the wallet refuses the whole issuer metadata. Dropped. SD-JWT VC
//      entries carry a credential_definition without type. Removed.
//   2. The authorization server metadata lacks response_types_supported. OpenID4VCI
//      (12.2.4) allows that for an issuer with the pre-authorized grant only, but
//      wallets that apply RFC 8414 as it is refuse it (walt.id before 1.3.0). Added.
//   3. The token answer carries authorization_details without
//      credential_identifiers, which OpenID4VCI requires there. Removed, and no
//      longer advertised: the wallet then names the configuration.
function strictIssuerMetadata(m) {
    const out = {};
    for (const [id, c] of Object.entries(m.credential_configurations_supported || {})) {
        const methods = c.cryptographic_binding_methods_supported || [];
        if (!methods.every((b) => b === 'jwk' || b === 'cose_key' || /^did:[a-z0-9]+$/.test(b)) || c.format === 'ldp_vc') continue;
        out[id] = Object.assign({}, c);
        if (c.format === 'dc+sd-jwt') delete out[id].credential_definition;
    }
    return Object.assign({}, m, { credential_configurations_supported: out });
}
function strictOauthMetadata(m) {
    const out = Object.assign({ response_types_supported: ['code'] }, m);
    delete out.authorization_details_types_supported;
    return out;
}
function strictToken(t) {
    const out = Object.assign({}, t);
    const complete = Array.isArray(t.authorization_details) && t.authorization_details.every((d) => d && Array.isArray(d.credential_identifiers) && d.credential_identifiers.length);
    if (!complete) delete out.authorization_details;
    return out;
}
const WALLET = {
    'GET /wallet/issuer-metadata': [() => WELL_KNOWN + '/v1/tenants/' + encodeURIComponent(TENANT) + '/.well-known/openid-credential-issuer', strictIssuerMetadata],
    'GET /wallet/oauth-metadata': [() => BRIDGE + '/.well-known/oauth-authorization-server', strictOauthMetadata],
    'POST /wallet/token': [() => BRIDGE + '/token', strictToken]
};
// the tenant gateway's own headers (x-did, x-key, ...) and the wallet's go along
function relay(req, res, [target, correct]) {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size > 65536) req.destroy(); else chunks.push(c); });
    req.on('end', async () => {
        try {
            const headers = {};
            for (const [k, v] of Object.entries(req.headers)) {
                if ((k.startsWith('x-') || ['content-type', 'accept', 'authorization', 'dpop'].includes(k)) && typeof v === 'string') headers[k] = v;
            }
            const r = await fetch(target(), { method: req.method, headers, body: req.method === 'POST' ? Buffer.concat(chunks) : undefined, signal: AbortSignal.timeout(20000), redirect: 'error' });
            const text = await r.text();
            let body = null;
            try { body = JSON.parse(text); } catch (e) { body = null; }
            if (!body || typeof body !== 'object') return send(res, 502, { error: 'the W-Stack answered HTTP ' + r.status + ' without JSON' });
            res.writeHead(r.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
            res.end(JSON.stringify(r.ok ? correct(body) : body));
        } catch (e) {
            console.error('relay: ' + e.message);
            send(res, 502, { error: 'the W-Stack does not answer' });
        }
    });
}

//   4. The verifier's signed request object (OpenID4VP) is served as application/jwt
//      instead of application/oauth-authz-req+jwt, has no aud
//      ("https://self-issued.me/v2"), and no client_metadata with the formats the
//      verifier accepts. All three are required, and walt.id refuses each. The
//      claims are completed and the object is signed again, with the same key (the
//      tenant's), by the W-Stack's own signer. Nothing else in it changes: the
//      nonce, the response_uri and the query stay the verifier's.
async function requestObject(req, res, state) {
    try {
        const h = (k) => (typeof req.headers[k] === 'string' ? req.headers[k] : '');
        const did = 'did:web:' + new URL(ORIGIN).hostname;
        const r = await fetch(VERIFIER + '/v1/tenants/' + encodeURIComponent(TENANT) + '/presentation/proof/' + state + '/request-object/request.jwt',
            { headers: Object.fromEntries(Object.entries(req.headers).filter(([k, v]) => k.startsWith('x-') && typeof v === 'string')), signal: AbortSignal.timeout(20000), redirect: 'error' });
        const text = (await r.text()).trim();
        if (r.status !== 200) { res.writeHead(r.status, { 'content-type': 'text/plain' }); return res.end('request object not available'); }
        const [h64, p64] = text.split('.');
        const head = JSON.parse(Buffer.from(h64, 'base64url').toString('utf8'));
        const claims = JSON.parse(Buffer.from(p64, 'base64url').toString('utf8'));
        if (text.split('.').length !== 3 || head.alg !== 'ES256' || String(head.kid).split('#')[0] !== did || claims.client_id !== 'decentralized_identifier:' + did) {
            throw new Error('not a request object of ' + did);
        }
        // a request object that is complete already passes unchanged
        let jwt = text;
        if (!claims.aud || !claims.client_metadata) {
            const full = Object.assign({ aud: 'https://self-issued.me/v2', client_metadata: {
                vp_formats_supported: { 'dc+sd-jwt': { 'sd-jwt_alg_values': ['ES256'], 'kb-jwt_alg_values': ['ES256'] } } } }, claims);
            const input = h64 + '.' + Buffer.from(JSON.stringify(full)).toString('base64url');
            const s = await fetch(SIGN, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(20000),
                body: JSON.stringify({ namespace: h('x-namespace'), group: h('x-group'), key: h('x-key'), data: Buffer.from(input).toString('base64') }) });
            const sig = s.ok ? Buffer.from(String((await s.json()).signature), 'base64') : null;
            if (!sig || sig.length !== 64) throw new Error('the signer answered HTTP ' + s.status);
            jwt = input + '.' + sig.toString('base64url');
        }
        res.writeHead(200, { 'content-type': 'application/oauth-authz-req+jwt', 'cache-control': 'no-store' });
        res.end(jwt);
    } catch (e) {
        console.error('request object: ' + e.message);
        send(res, 502, { error: 'the request object cannot be prepared' });
    }
}

const FILES = { '/': ['page.html', 'text/html; charset=utf-8'], '/page.css': ['page.css', 'text/css'], '/page.js': ['page.js', 'text/javascript'],
    '/facis-logo.svg': ['facis-logo.svg', 'image/svg+xml'] };
// A browser may only use this from the page itself: another site (Origin) or a
// name rebound to this address (Host) is refused.
function foreign(req) {
    const host = String(req.headers.host || '');
    if (!/^(localhost|127\.0\.0\.1|local-issuer(\.[a-z0-9.-]+)?)(:\d+)?$/.test(host) && host !== new URL(ORIGIN).host) return true;
    const site = req.headers['sec-fetch-site'];
    return (req.headers.origin !== undefined && req.headers.origin !== 'http://' + host) || (site !== undefined && !['same-origin', 'none'].includes(site));
}
const bearerOk = (req) => bearerMatches(API_TOKEN, req.headers.authorization);
const send = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
// NFR-ICAM-04: a role credential carries no personal data beyond name, email,
// organisation DID and roles (purposes are not personal data). Drop anything
// else the caller sends, so a stray claim can never reach an issued VC.
const ROLE_SUBJECT_CLAIMS = ['name', 'email', 'org_did', 'roles', 'purposes'];
const filterRoleClaims = (claims) => Object.fromEntries(Object.entries(claims || {}).filter(([k]) => ROLE_SUBJECT_CLAIMS.includes(k)));
// the credentialSubject issue() sends to the signer: filtered for role
// credentials, copied (never the stored object) for the other types
const buildCredentialSubject = (typeId, claims) => Object.assign({}, TYPES[typeId].vct === 'FapIotAiRoleCredential' ? filterRoleClaims(claims) : claims, { vct: vctOf(typeId) });

const server = http.createServer((req, res) => {
    const path = new URL(req.url, 'http://issuer').pathname;
    if (req.method === 'GET' && path === '/healthz') return send(res, up ? 200 : 503, { up });
    const wallet = Object.prototype.hasOwnProperty.call(WALLET, req.method + ' ' + path) ? WALLET[req.method + ' ' + path] : null;
    if (wallet) return relay(req, res, wallet);
    const ro = req.method === 'GET' && /^\/wallet\/request\/([A-Za-z0-9._~-]{1,512})\/request-object\/request\.jwt$/.exec(path);
    if (ro) return requestObject(req, res, ro[1]);
    if (API_TOKEN && path.startsWith('/offers') && !bearerOk(req)) {
        res.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer' });
        return res.end(JSON.stringify({ error: 'Bearer token required: offers are made through the credential administration app' }));
    }
    if (!path.startsWith('/api/schema/') && !(API_TOKEN && bearerOk(req)) && foreign(req)) return send(res, 403, { error: 'only from the issuing page' });
    if (req.method === 'GET' && Object.prototype.hasOwnProperty.call(FILES, path)) {
        const [file, type] = FILES[path];
        res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
            'content-security-policy': "default-src 'none'; img-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'" });
        return res.end(fs.readFileSync(__dirname + '/' + file));
    }
    const view = (e) => ({ id: e.offerId, title: TYPES[e.id].title, state: e.state, created: e.created, ended: e.ended, holder: e.holder, error: e.error, claims: e.claims, status: e.status || null });
    if (req.method === 'GET' && path === '/offers') return send(res, 200, offers.recent().map(view));
    const one = req.method === 'GET' && /^\/offers\/([0-9a-f-]{36})$/.exec(path);
    if (one) {
        const e = offers.find(one[1]);
        return e ? send(res, 200, view(e)) : send(res, 404, { error: 'no such offer (kept until an hour after it ended or expired)' });
    }
    if (req.method === 'GET' && path === '/types') return send(res, 200, Object.keys(TYPES).map((id) => ({ configuration: id, title: TYPES[id].title, vct: vctOf(id), role: TYPES[id].role })));
    const id = path.replace(/^\/api\/schema\//, '');
    if (req.method === 'GET' && path !== id && Object.prototype.hasOwnProperty.call(TYPE_NAMES, id)) {
        return send(res, 200, { vct: vctOf(id), name: TYPE_NAMES[id], display: [{ locale: 'en-US', name: TYPE_NAMES[id] }],
            claims: Object.entries(TYPES[id].claims).map(([k, label]) => ({ path: [k], display: [{ locale: 'en-US', label }] })) });
    }
    if (req.method !== 'POST' || path !== '/offers') return send(res, 404, { error: 'not found' });
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 65536) req.destroy(); });
    req.on('end', async () => {
        try {
            const b = JSON.parse(body);
            const conf = b.configuration || typeForRoles(b.roles);
            if (!conf || !Object.prototype.hasOwnProperty.call(TYPES, conf)) return send(res, 400, { error: 'unknown role or type; roles: ' + Object.keys(ROLES).join(', ') });
            const claims = Object.assign({}, b.claims, TYPES[conf].claims === PERSON ? { roles: TYPES[conf].role ? [TYPES[conf].role] : b.roles } : {});
            send(res, 200, Object.assign(await offer(conf, claims), { configuration: conf, title: TYPES[conf].title }));
        } catch (e) {
            send(res, 502, { error: e.message });
        }
    });
});

<<<<<<< HEAD
=======
// NFR-ICAM-04: a role credential carries no personal data beyond name, email,
// organisation DID and roles (purposes are not personal data). Drop anything
// else the caller sends, so a stray claim can never reach an issued VC.
const ROLE_SUBJECT_CLAIMS = ['name', 'email', 'org_did', 'roles', 'purposes'];
const filterRoleClaims = (claims) => Object.fromEntries(Object.entries(claims || {}).filter(([k]) => ROLE_SUBJECT_CLAIMS.includes(k)));
// the credentialSubject issue() sends to the signer: filtered for role
// credentials, copied (never the stored object) for the other types
const buildCredentialSubject = (typeId, claims) => Object.assign({}, TYPES[typeId].vct === 'FapIotAiRoleCredential' ? filterRoleClaims(claims) : claims, { vct: vctOf(typeId) });

>>>>>>> b76154f (qa: address Balessan's review of PR 46)
if (require.main === module) {
    server.listen(PORT, () => console.log('local issuer on :' + PORT + ', ' + Object.keys(TYPES).length + ' types for ' + ORIGIN + (API_TOKEN ? ', offers by API token only' : '')));
    connect();
    setInterval(register, 30000);
}
module.exports = { filterRoleClaims, buildCredentialSubject, ROLE_SUBJECT_CLAIMS };
