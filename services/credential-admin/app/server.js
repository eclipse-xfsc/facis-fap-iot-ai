// SPDX-License-Identifier: Apache-2.0
// Organisation credential administration for the FAP IoT & AI.
//
// People sign in with their account in the FACIS Keycloak realm. An
// organisation is a Keycloak group whose attribute org_did is its DID; the
// token carries it (user attribute mapper). Credential administrators (client
// role credential_admin) grant roles, purposes and a validity to the members of
// their organisation, and withdraw or revoke them. Members pick up their role
// credential (FapIotAiRoleCredential, SD-JWT VC) into their wallet, by QR code
// or a web wallet link, from their own session: offers are never sent around.
//
// Node.js 20+, no dependencies. Settings: see README.md.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const P = require('./core/policy');
const { Oidc } = require('./core/oidc');
const { Store, correlate, correlationId } = require('./core/store');
const { Keycloak, Issuer, StatusList } = require('./core/clients');
const { Service } = require('./core/service');

const env = (k, d) => (process.env[k] !== undefined && process.env[k] !== '' ? process.env[k] : d);
const secret = (k) => {
    const f = env(k + '_FILE');
    if (!f) { console.error(k + '_FILE is required'); process.exit(2); }
    const v = fs.readFileSync(f, 'utf8').trim();
    // one line, no blank inside: a token with a line break would end up in an error message
    if (!v || /\s/.test(v)) { console.error(k + '_FILE must hold one value on one line'); process.exit(2); }
    return v;
};
function config() {
    const c = {
        port: Number(env('PORT', 8080)),
        publicUrl: String(env('PUBLIC_URL', '')).replace(/\/+$/, ''),
        issuer: env('OIDC_ISSUER'),
        clientId: env('OIDC_CLIENT_ID', 'facis-credential-admin'),
        orgClaim: env('ORG_CLAIM', 'org_did'),
        adminRole: env('ADMIN_ROLE', 'credential_admin'),
        keycloakUrl: env('KEYCLOAK_URL'),
        realm: env('KEYCLOAK_REALM', 'facis'),
        orgAttribute: env('ORG_ATTRIBUTE', 'org_did'),
        issuerUrl: env('ISSUER_URL'),
        issuerOrigin: String(env('ISSUER_ORIGIN', '')).replace(/\/+$/, ''),
        statusUrl: env('STATUS_URL'),
        statusTenant: env('STATUS_TENANT'),
        dataFile: env('DATA_FILE', '/data/credential-admin.json'),
        wallets: JSON.parse(env('WEB_WALLETS', '[]'))
    };
    c.adminRolesClaim = env('ADMIN_ROLES_CLAIM', 'resource_access.' + c.clientId + '.roles');
    const missing = ['publicUrl', 'issuer', 'keycloakUrl', 'issuerUrl', 'issuerOrigin', 'statusUrl', 'statusTenant'].filter((k) => !c[k]);
    if (missing.length) { console.error('missing settings: ' + missing.join(', ')); process.exit(2); }
    if (!/^https?:\/\/[^/]+(\/.*)?$/.test(c.publicUrl)) { console.error('PUBLIC_URL must be an http(s) URL'); process.exit(2); }
    if (!Array.isArray(c.wallets) || !c.wallets.every((w) => w && typeof w.name === 'string' && /^https:\/\/|^http:\/\/localhost[:/]/.test(String(w.url)) && String(w.url).includes('{offer}'))) {
        console.error('WEB_WALLETS: a JSON list of {name, url}; url is https (or http://localhost) and contains {offer}'); process.exit(2);
    }
    c.clientSecret = secret('OIDC_CLIENT_SECRET');
    c.issuerToken = secret('ISSUER_TOKEN');
    return c;
}

// --- sessions ---------------------------------------------------------------------
const IDLE_MS = 30 * 60000;
const ABSOLUTE_MS = 8 * 3600000;
const PENDING_MS = 10 * 60000;          // a sign-in not finished in ten minutes is dropped
// Separate caps: pending sign-ins come from unauthenticated GET /login, so when
// they are full the oldest one is dropped (never a refusal, which would keep
// everyone out); only signed-in sessions are refused past their own cap.
const PENDING_MAX = 5000;
const SESSIONS_MAX = 20000;
class Sessions {
    constructor(secure) { this.map = new Map(); this.name = secure ? '__Host-cadm' : 'cadm'; this.secure = secure; }
    get(req) {
        const m = new RegExp('(?:^|;\\s*)' + this.name + '=([A-Za-z0-9_-]{43})').exec(String(req.headers.cookie || ''));
        const s = m && this.map.get(m[1]);
        if (!s) return null;
        const now = Date.now();
        if (now - s.seen > IDLE_MS || now - s.created > ABSOLUTE_MS) { this.map.delete(m[1]); return null; }
        s.seen = now;
        return s;
    }
    create(res, data) {
        const now = Date.now();
        let oldestPending = null, pending = 0, signedIn = 0;
        for (const [k, s] of this.map) {
            if (now - s.seen > IDLE_MS || (!s.p && now - s.created > PENDING_MS)) { this.map.delete(k); continue; }
            if (s.p) signedIn++;
            else { pending++; if (!oldestPending) oldestPending = k; }   // the map keeps insertion order
        }
        if (data.p && signedIn >= SESSIONS_MAX) throw Object.assign(new Error('too many sessions'), { status: 503 });
        if (!data.p && pending >= PENDING_MAX) this.map.delete(oldestPending);
        const id = crypto.randomBytes(32).toString('base64url');
        const s = Object.assign({ id, created: Date.now(), seen: Date.now(), csrf: crypto.randomBytes(24).toString('base64url') }, data);
        this.map.set(id, s);
        res.setHeader('set-cookie', this.name + '=' + id + '; Path=/; HttpOnly; SameSite=Lax' + (this.secure ? '; Secure' : ''));
        return s;
    }
    drop(res, s) {
        if (s) this.map.delete(s.id);
        res.setHeader('set-cookie', this.name + '=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0' + (this.secure ? '; Secure' : ''));
    }
}

// --- HTTP -------------------------------------------------------------------------
const STATIC = { '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript'], '/app.css': ['app.css', 'text/css'],
    '/facis-logo.svg': ['facis-logo.svg', 'image/svg+xml'] };
const CSP = "default-src 'none'; img-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
function send(res, code, body, headers) {
    res.writeHead(code, Object.assign({ 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }, headers || {}));
    res.end(JSON.stringify(body));
}
// error text for the log: no bearer token or other credential, one line, bounded
const redact = (m) => String(m).replace(/(bearer|basic)\s+\S+/gi, '$1 [redacted]').replace(/\s+/g, ' ').slice(0, 300);
function redirect(res, to) { res.writeHead(303, { location: to, 'cache-control': 'no-store' }); res.end(); }
function readJson(req) {
    return new Promise((resolve, reject) => {
        let b = '';
        let big = false;
        // too large: answered 413 at once, the rest of the body is read and dropped
        req.on('data', (c) => { if (big) return; b += c; if (b.length > 16384) { big = true; b = ''; reject(Object.assign(new Error('body too large'), { status: 413 })); } });
        req.on('end', () => { if (big) return; try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(Object.assign(new Error('invalid JSON'), { status: 400 })); } });
    });
}

function makeServer(c, svc, oidc) {
    const sessions = new Sessions(c.publicUrl.startsWith('https://'));
    const origin = new URL(c.publicUrl).origin;
    const routes = [
        ['GET', /^\/api\/me$/, async (s) => ({ name: s.p.name, email: s.p.email, orgDid: s.p.orgDid, isAdmin: s.p.isAdmin, csrf: s.csrf,
            roles: P.ROLES, purposes: P.PURPOSES, maxValidityDays: P.MAX_VALIDITY_DAYS, wallets: c.wallets.map((w) => ({ name: w.name, url: w.url })) })],
        ['GET', /^\/api\/members$/, (s) => svc.members(s.p)],
        ['PUT', /^\/api\/members\/([^/]+)\/grant$/, (s, m, body) => svc.setGrant(s.p, m[1], body)],
        ['DELETE', /^\/api\/members\/([^/]+)\/grant$/, (s, m) => svc.withdraw(s.p, m[1])],
        ['POST', /^\/api\/members\/([^/]+)\/credentials\/([0-9a-f-]{36})\/revoke$/, (s, m) => svc.revokeOne(s.p, m[1], m[2])],
        ['GET', /^\/api\/history$/, (s) => svc.history(s.p)],
        ['GET', /^\/api\/my$/, (s) => svc.my(s.p)],
        ['POST', /^\/api\/my\/offers$/, (s) => svc.pickUp(s.p)]
    ];
    return http.createServer((req, res) => correlate(async () => {
        const u = new URL(req.url, 'http://x');
        const p = u.pathname;
        try {
            if (req.method === 'GET' && p === '/healthz') return send(res, 200, { ok: true });
            if (req.method === 'GET' && Object.prototype.hasOwnProperty.call(STATIC, p)) {
                const [file, type] = STATIC[p];
                res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
                    'content-security-policy': CSP });
                return res.end(fs.readFileSync(path.join(__dirname, 'public', file)));
            }
            if (req.method === 'GET' && p === '/login') {
                const { url, pending } = await oidc.start();
                sessions.create(res, { pending });   // never refused: past the cap, the oldest pending sign-in goes
                return redirect(res, url);
            }
            if (req.method === 'GET' && p === '/callback') {
                const s = sessions.get(req);
                // already signed in: a callback (from another site, say) does not end the session
                if (s && s.p) return redirect(res, c.publicUrl + '/');
                try {
                    const { claims, idToken } = await oidc.finish(Object.fromEntries(u.searchParams), s && s.pending);
                    const principal = P.principalOf(claims, c);
                    sessions.drop(res, s);
                    if (!principal) {
                        console.log(JSON.stringify({ event: 'credential-admin.login_refused', at: new Date().toISOString(), correlationId: correlationId(), reason: 'no organisation in the token', sub: claims.sub }));
                        return send(res, 403, { error: 'Your account belongs to no organisation known here. Ask your administrator.' });
                    }
                    sessions.create(res, { p: principal, idToken });
                    console.log(JSON.stringify({ event: 'credential-admin.login', at: new Date().toISOString(), correlationId: correlationId(), sub: principal.sub, orgDid: principal.orgDid, admin: principal.isAdmin }));
                    return redirect(res, c.publicUrl + '/');
                } catch (e) {
                    sessions.drop(res, s);
                    console.log(JSON.stringify({ event: 'credential-admin.login_failed', at: new Date().toISOString(), correlationId: correlationId(), reason: e.message }));
                    return send(res, 400, { error: 'Sign-in failed. Start again from the home page.' });
                }
            }
            if (!p.startsWith('/api/') && p !== '/logout') return send(res, 404, { error: 'not found' });
            const s = sessions.get(req);
            if (!s || !s.p) return send(res, 401, { error: 'sign in first' });
            if (req.method !== 'GET') {
                // a state change comes only from this app's own page
                const given = String(req.headers['x-csrf'] || '');
                if (req.headers.origin !== origin || given.length !== s.csrf.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(s.csrf))) {
                    return send(res, 403, { error: 'refused: not from this page' });
                }
            }
            if (req.method === 'POST' && p === '/logout') {
                const to = await oidc.logoutUrl(s.idToken, c.publicUrl + '/');
                sessions.drop(res, s);
                return send(res, 200, { next: to });
            }
            for (const [method, re, fn] of routes) {
                const m = req.method === method && re.exec(p);
                if (!m) continue;
                const body = method === 'PUT' ? await readJson(req) : undefined;
                let args;
                try { args = [null, ...m.slice(1).map(decodeURIComponent)]; } catch (e) { return send(res, 400, { error: 'malformed address' }); }
                return send(res, 200, await fn(s, args, body));
            }
            return send(res, 404, { error: 'not found' });
        } catch (e) {
            // only the app's own refusals (403, 404, 413, 422, 400) keep their status; a failure
            // of a service behind the app is a 502, never a 401 that would sign the person out
            // the reason goes to the log only (with a reference the person can quote), never to the page
            const code = [400, 403, 404, 413, 422].includes(e.status) ? e.status : 502;
            if (code < 500) return send(res, code, { error: e.message });
            const ref = crypto.randomBytes(6).toString('hex');
            console.error(JSON.stringify({ event: 'credential-admin.error', at: new Date().toISOString(), correlationId: correlationId(), ref, path: p, error: redact(e.message) }));
            return send(res, code, { error: 'A service behind this app is unavailable. Try again later (reference ' + ref + ').', ref });
        }
    }));
}

if (require.main === module) {
    const c = config();
    const oidc = new Oidc({ issuer: c.issuer, clientId: c.clientId, clientSecret: c.clientSecret, redirectUri: c.publicUrl + '/callback' });
    const svc = new Service({
        store: new Store(c.dataFile),
        keycloak: new Keycloak({ baseUrl: c.keycloakUrl, realm: c.realm, clientId: c.clientId, clientSecret: c.clientSecret, orgAttribute: c.orgAttribute }),
        issuer: new Issuer({ url: c.issuerUrl, token: c.issuerToken }),
        statusList: new StatusList({ url: c.statusUrl, tenant: c.statusTenant }),
        issuerOrigin: c.issuerOrigin
    });
    const tick = (fn, ms) => { let busy = false; setInterval(async () => { if (busy) return; busy = true; try { await correlate(async () => { try { await fn(); } catch (e) { console.error(JSON.stringify({ event: 'credential-admin.error', at: new Date().toISOString(), correlationId: correlationId(), error: e.message })); } }); } finally { busy = false; } }, ms); };
    tick(() => svc.refresh(), 5000);
    tick(() => svc.expire(), 300000);
    makeServer(c, svc, oidc).listen(c.port, () => console.log('credential administration on :' + c.port + ' for ' + c.publicUrl));
}

module.exports = { makeServer, Sessions, PENDING_MAX, SESSIONS_MAX };
