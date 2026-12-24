// SPDX-License-Identifier: Apache-2.0
// 55-lib.js: shared by 55-criteria.js and 56-resilience.js. Prints no token, offer or credential.
'use strict';
const fs = require('fs'), crypto = require('crypto'), { execFile } = require('child_process');
const E = process.env, started = new Date(), results = [];
const RUN = E.RUN_ID || 'acc-' + started.toISOString().replace(/\D/g, '').slice(0, 14);
const rec = (ok, what, detail) => { results.push({ ok: !!ok, what, detail: String(detail === undefined ? '' : detail) }); console.log((ok ? 'ok    ' : 'FAIL  ') + what + (detail ? '  [' + detail + ']' : '')); return !!ok; };
const note = (s) => { results.push({ note: s }); console.log('      ' + s); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const json = (t) => { try { return JSON.parse(t); } catch (e) { return null; } };
const read = (f) => fs.readFileSync(f, 'utf8').trim();
const payload = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url'));
const b64 = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
const sha = (s) => crypto.createHash('sha256').update(s).digest('base64url');
const plain = (t) => String(t || '').replace(/<(script|style)[\s\S]*?<\/\1>/g, ' ').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
const call = async (url, o = {}) => {
    const h = { ...(o.token ? { authorization: 'Bearer ' + o.token } : {}), ...(o.json !== undefined ? { 'content-type': 'application/json' } : {}), ...o.headers };
    const r = await fetch(url, { method: o.method || (o.json !== undefined || o.form ? 'POST' : 'GET'), headers: h, body: o.json !== undefined ? JSON.stringify(o.json) : o.form ? new URLSearchParams(o.form) : undefined, redirect: 'manual', signal: AbortSignal.timeout(o.timeout || 60000) });
    const t = await r.text(); return { status: r.status, j: json(t), t };
};

// the claims of an SD-JWT VC: which the issuer left readable, and which the holder may keep back
function claimsOf(cred) {
    const [ijwt, ...ds] = cred.split('~'), all = payload(ijwt), hidden = [], values = {};
    const open = Object.keys(all).filter((k) => !k.startsWith('_'));
    for (const d of ds.filter(Boolean)) { const a = JSON.parse(Buffer.from(d, 'base64url')); if (a.length === 3) { all[a[1]] = a[2]; hidden.push(a[1]); } else values[sha(d)] = a[1]; }
    if (Array.isArray(all.roles)) all.roles = all.roles.map((x) => (x && x['...'] ? values[x['...']] : x)).filter((x) => x !== undefined);
    return { all, open, hidden };
}

class Browser {   // cookies per host, redirects followed
    constructor() { this.jar = {}; }
    async open(url, o = {}) {
        for (let i = 0; i < 20; i++) {
            if (o.stop && url.startsWith(o.stop)) return { callback: new URL(url), url };
            const host = new URL(url).hostname, jar = (this.jar[host] = this.jar[host] || {});
            const r = await fetch(url, { method: o.form ? 'POST' : 'GET', body: o.form ? new URLSearchParams(o.form) : undefined, redirect: 'manual', signal: AbortSignal.timeout(60000),
                headers: { cookie: Object.entries(jar).map(([k, v]) => k + '=' + v).join('; '), accept: 'text/html,application/json' } });
            for (const c of r.headers.getSetCookie()) { const [p] = c.split(';'), j = p.indexOf('='); if (/max-age=0(;|$)/i.test(c)) delete jar[p.slice(0, j)]; else jar[p.slice(0, j)] = p.slice(j + 1); }
            if (r.status >= 300 && r.status < 400) { url = new URL(r.headers.get('location'), url).href; o = { stop: o.stop }; continue; }
            return { status: r.status, text: await r.text(), url };
        }
        throw new Error('too many redirects at ' + url.split('?')[0]);
    }
}
const wallet = (file, ...a) => new Promise((res) => execFile('node', [E.WALLET, ...a], { env: { ...E, WALLET_FILE: file }, timeout: 60000 }, (e, out, err) => res({ code: e ? e.code || 1 : 0, out: (out || '').trim(), err: (err || '').trim().slice(-300) })));

// The FAP's web applications, as a browser opens them. finish(): what the browser holds after the login.
const AI = E.APP + '/orce/aiInsight/';
const apps = {
    'AI Insight': { start() { this.v = crypto.randomBytes(32).toString('base64url'); return E.KC + '/protocol/openid-connect/auth?' + new URLSearchParams({ client_id: 'facis-ai-insight-ui', redirect_uri: AI, response_type: 'code', scope: 'openid', state: crypto.randomUUID(), nonce: crypto.randomUUID(), code_challenge: sha(this.v), code_challenge_method: 'S256' }); }, stop: AI,
        async inside(b, page) { const code = page && page.callback && page.callback.searchParams.get('code'); if (!code) return null; const t = (await call(E.KC + '/protocol/openid-connect/token', { form: { grant_type: 'authorization_code', code, redirect_uri: AI, client_id: 'facis-ai-insight-ui', code_verifier: this.v } })).j; return t && t.access_token ? { token: t.access_token, claims: payload(t.access_token), refresh: !!t.refresh_token } : null; } },
    Superset: { start: () => E.SUPERSET + '/login/facis-guard', async inside(b) { const r = await b.open(E.SUPERSET + '/api/v1/me/roles/'), me = r.status === 200 && json(r.text); return me && me.result && me.result.username ? { user: me.result.username, roles: Object.keys(me.result.roles) } : null; } },
    NiFi: { start: () => E.NIFI + '/nifi-api/oauth2/authorization/consumer', async inside(b) { const r = await b.open(E.NIFI + '/nifi-api/flow/current-user'), me = r.status === 200 && json(r.text); return me && !me.anonymous ? { user: me.identity } : null; } },
    // a SQL client's login at Trino (client facis-trino), as in 53; Trino's own web page logs in through realm facis
    Trino: { start: () => E.KC + '/protocol/openid-connect/auth?' + new URLSearchParams({ client_id: 'facis-trino', redirect_uri: E.TRINO + '/oauth2/callback', response_type: 'code', scope: 'openid', state: crypto.randomUUID() }), get stop() { return E.TRINO + '/oauth2/callback'; },
        async inside(b, page) { const code = page && page.callback && page.callback.searchParams.get('code'); if (!code) return null; const t = (await call(E.KC + '/protocol/openid-connect/token', { form: { grant_type: 'authorization_code', code, redirect_uri: E.TRINO + '/oauth2/callback', client_id: 'facis-trino', client_secret: read(E.TRINO_SECRET_FILE) } })).j; return t && t.access_token ? { token: t.access_token, claims: payload(t.access_token) } : null; } }
};
// opens one application up to the wallet page
async function atWallet(name) {
    const app = Object.create(apps[name]), b = new Browser(), page = await b.open(app.start(), { stop: app.stop });
    const link = ((/openid4vp:\/\/[^"]+/.exec(page.text || '') || [])[0] || '').replace(/&amp;/g, '&');
    if (!link) throw new Error(`${name}: no wallet login page, HTTP ${page.status} at ${new URL(page.url).host}`);
    const attempt = (/attempt["'=:\s]+([A-Za-z0-9_-]{16,})/.exec(page.text) || /\bid\s*=\s*["']([A-Za-z0-9_-]{16,})["']/.exec(page.text) || [])[1];
    if (!attempt) throw new Error(name + ': no attempt id on the wallet page');
    return { name, app, b, link, attempt };
}
const stateOf = async (l) => (await call(`${E.LOGIN}/guard/login/status?attempt=${l.attempt}`)).j || {};
// waits for the login page's verdict, then goes on as the browser does
async function finish(l, wait = 60000) {
    let s; const end = Date.now() + wait;
    do { s = await stateOf(l); if (['done', 'refused', 'error', 'expired'].includes(s.state)) break; await sleep(600); } while (Date.now() < end);
    if (s.state !== 'done') return { refused: `${s.state}: ${s.message || ''}`, inside: await l.app.inside(l.b) };
    const page = await l.b.open(s.redirect_to, { stop: l.app.stop }), no = /Your (role|organisation) does not[^.]*\./.exec(plain(page.text));
    const inside = await l.app.inside(l.b, page);
    return inside ? { inside } : { refused: no ? no[0] : `HTTP ${page.status} ${plain(page.text).slice(0, 160)}`, inside: null };
}
// nobody is logged in: no session at the application, none at Keycloak
async function nobody(l) {
    const inside = await l.app.inside(l.b);
    const q = await l.b.open(E.KC + '/protocol/openid-connect/auth?' + new URLSearchParams({ client_id: 'facis-ai-insight-ui', redirect_uri: AI, response_type: 'code', scope: 'openid', prompt: 'none', state: 'x', nonce: 'x', code_challenge: sha('x'), code_challenge_method: 'S256' }), { stop: AI });
    const err = q.callback && q.callback.searchParams.get('error'), code = q.callback && q.callback.searchParams.get('code');
    return { ok: !inside && !code && !!err, detail: `application session: ${inside ? 'YES' : 'none'}, Keycloak session: ${code ? 'YES' : err || 'HTTP ' + q.status}` };
}

// role credentials through the connector's administration API (FR-IAM-005), and directly from the issuer as 52 and 53 do
const admin = (path, body, id) => call(E.IAM_ADMIN + path, { token: read(E.IAM_ADMIN_TOKEN_FILE), json: body, headers: { 'x-correlation-id': id } });
const person = (name, roles, more = {}) => ({ name: 'Acceptance ' + name, email: name + '@example.org', org_did: E.ORG_DID, roles, purposes: ['analytics', 'ai_insight', 'operations'], ...more });
async function offer(name, roles, id, more) {
    const b = (more || {}).org_did && more.org_did !== E.ORG_DID;   // organisation B's people hold a credential of its own issuer
    const r = await call(b ? E.OFFERS_B : E.OFFERS, { token: read(b ? E.TOKEN_FILE_B : E.TOKEN_FILE), json: { roles, claims: person(name, roles, more) }, headers: { 'x-correlation-id': id } });
    if (!r.j || !r.j.offer) throw new Error(`role offer for ${roles}: HTTP ${r.status} ${(r.j && r.j.error) || ''}`);
    return r.j;
}
const adminOffer = (name, roles, id, more) => admin('/iam/admin/role-offers', person(name, roles, more), id);
const statusOf = (cred) => { const s = payload(cred.split('~')[0]).status.status_list; return { statusListUri: s.uri, index: s.idx }; };
const revoke = (cred, id) => admin('/iam/admin/credentials/revoke', statusOf(cred), id);

function run(tests) {
    const test = process.argv[2];
    if (!tests[test]) { console.error('unknown test ' + test); process.exit(2); }
    return tests[test]().catch((e) => rec(false, 'stopped', (e.stack || e.message || e).toString().slice(0, 500))).then(() => {
        const checks = results.filter((x) => 'ok' in x), passed = checks.length > 0 && checks.every((x) => x.ok);
        fs.writeFileSync(`${E.OUT}/${test}.json`, JSON.stringify({ test, run: RUN, at: started.toISOString(), seconds: Math.round((Date.now() - started) / 1000), passed, results }, null, 1));
        process.exit(passed ? 0 : 1);
    });
}
module.exports = { E, RUN, AI, rec, note, sleep, json, read, payload, b64, sha, plain, call, claimsOf, Browser, wallet, apps, atWallet, stateOf, finish, nobody, admin, offer, adminOffer, statusOf, revoke, run };
