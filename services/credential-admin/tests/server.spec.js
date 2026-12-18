// SPDX-License-Identifier: Apache-2.0
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { makeServer, Sessions, PENDING_MAX } = require('../app/server');
const { Service } = require('../app/core/service');
const { Store } = require('../app/core/store');
const { fakes, ADMIN, ADA } = require('./fakes');

const cfg = { publicUrl: 'http://localhost:8099', orgClaim: 'org_did', adminRolesClaim: 'resource_access.facis-credential-admin.roles', adminRole: 'credential_admin', wallets: [] };
// The identity provider stand-in: /login then /callback signs in whoever `next` names.
function fakeOidc() {
    const o = { next: null };
    o.start = async () => ({ url: 'https://kc.example/auth?x', pending: { state: 's' } });
    o.finish = async (params, pending) => { if (!pending || params.state !== 's') throw new Error('state mismatch'); return { claims: o.next, idToken: 'id' }; };
    o.logoutUrl = async (id, back) => 'https://kc.example/logout?back=' + encodeURIComponent(back);
    return o;
}
const claimsOf = (p) => ({ sub: p.sub, org_did: p.orgDid, name: p.name, email: p.email, email_verified: true,
    resource_access: p.isAdmin ? { 'facis-credential-admin': { roles: ['credential_admin'] } } : {} });

async function start() {
    const f = fakes();
    const svc = new Service({ store: new Store(null), keycloak: f.keycloak, issuer: f.issuer, statusList: f.statusList, issuerOrigin: 'https://tenant.example' });
    const oidc = fakeOidc();
    const srv = makeServer(cfg, svc, oidc);
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + srv.address().port;
    const signIn = async (p) => {
        oidc.next = claimsOf(p);
        const a = await fetch(base + '/login', { redirect: 'manual' });
        const pre = a.headers.get('set-cookie').split(';')[0];
        const b = await fetch(base + '/callback?code=c&state=s', { redirect: 'manual', headers: { cookie: pre } });
        assert.strictEqual(b.status, 303);
        const cookie = b.headers.get('set-cookie').split(';')[0];
        const me = await (await fetch(base + '/api/me', { headers: { cookie } })).json();
        return { cookie, csrf: me.csrf, me };
    };
    return { srv, base, signIn, f };
}

test('pages are served with a strict content security policy; the API needs a session', async (t) => {
    const { srv, base } = await start();
    t.after(() => srv.close());
    const page = await fetch(base + '/');
    assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
    assert.strictEqual((await fetch(base + '/api/me')).status, 401);
    assert.strictEqual((await fetch(base + '/api/members')).status, 401);
});

test('a callback without the login\'s own session fails', async (t) => {
    const { srv, base } = await start();
    t.after(() => srv.close());
    const r = await fetch(base + '/callback?code=c&state=s', { redirect: 'manual' });
    assert.strictEqual(r.status, 400);
});

test('an account without an organisation is refused at sign-in', async (t) => {
    const { srv, base, signIn } = await start();
    t.after(() => srv.close());
    await assert.rejects(signIn(Object.assign({}, ADA, { orgDid: 'not-a-did' })));
});

test('admin flow over HTTP; state changes need the page\'s origin and CSRF token', async (t) => {
    const { srv, base, signIn } = await start();
    t.after(() => srv.close());
    const admin = await signIn(ADMIN);
    assert.strictEqual(admin.me.isAdmin, true);
    const members = await (await fetch(base + '/api/members', { headers: { cookie: admin.cookie } })).json();
    assert.strictEqual(members.length, 2);
    const body = JSON.stringify({ roles: ['data_scientist'], validUntil: new Date(Date.now() + 864e5 * 10).toISOString() });
    const url = base + '/api/members/' + ADA.sub + '/grant';
    const h = { cookie: admin.cookie, 'content-type': 'application/json' };
    assert.strictEqual((await fetch(url, { method: 'PUT', headers: h, body })).status, 403);
    assert.strictEqual((await fetch(url, { method: 'PUT', headers: Object.assign({ 'x-csrf': admin.csrf, origin: 'https://evil.example' }, h), body })).status, 403);
    const ok = await fetch(url, { method: 'PUT', headers: Object.assign({ 'x-csrf': admin.csrf, origin: cfg.publicUrl }, h), body });
    assert.strictEqual(ok.status, 200);
    // the member signs in and picks up the credential
    const ada = await signIn(ADA);
    assert.strictEqual(ada.me.isAdmin, false);
    assert.strictEqual((await fetch(base + '/api/members', { headers: { cookie: ada.cookie } })).status, 403);
    const offer = await fetch(base + '/api/my/offers', { method: 'POST', headers: { cookie: ada.cookie, 'x-csrf': ada.csrf, origin: cfg.publicUrl } });
    assert.strictEqual(offer.status, 200);
    assert.match((await offer.json()).offer, /^openid-credential-offer:/);
    // sign out ends the session
    const out = await fetch(base + '/logout', { method: 'POST', headers: { cookie: ada.cookie, 'x-csrf': ada.csrf, origin: cfg.publicUrl } });
    assert.match((await out.json()).next, /kc\.example\/logout/);
    assert.strictEqual((await fetch(base + '/api/my', { headers: { cookie: ada.cookie } })).status, 401);
});

test('a refusal by the issuer is a 502, never a 401 that signs the person out', async (t) => {
    const { srv, base, signIn, f } = await start();
    t.after(() => srv.close());
    const admin = await signIn(ADMIN);
    await fetch(base + '/api/members/' + ADA.sub + '/grant', { method: 'PUT', body: JSON.stringify({ roles: ['operator'], validUntil: new Date(Date.now() + 864e6).toISOString() }),
        headers: { cookie: admin.cookie, 'content-type': 'application/json', 'x-csrf': admin.csrf, origin: cfg.publicUrl } });
    f.issuer.offer = async () => { throw Object.assign(new Error('issuer: HTTP 401 Bearer token required'), { upstreamStatus: 401 }); };
    const ada = await signIn(ADA);
    const r = await fetch(base + '/api/my/offers', { method: 'POST', headers: { cookie: ada.cookie, 'x-csrf': ada.csrf, origin: cfg.publicUrl } });
    assert.strictEqual(r.status, 502);
    // the reason stays in the log: the page gets a reference only
    const body = await r.json();
    assert.doesNotMatch(body.error, /issuer|HTTP|Bearer/);
    assert.match(body.error, new RegExp('reference ' + body.ref));
    assert.strictEqual((await fetch(base + '/api/my', { headers: { cookie: ada.cookie } })).status, 200);
});

test('a callback while signed in keeps the session (no sign-out from another site)', async (t) => {
    const { srv, base, signIn } = await start();
    t.after(() => srv.close());
    const ada = await signIn(ADA);
    const r = await fetch(base + '/callback?code=x&state=y', { redirect: 'manual', headers: { cookie: ada.cookie } });
    assert.strictEqual(r.status, 303);
    assert.strictEqual(r.headers.get('set-cookie'), null);
    assert.strictEqual((await fetch(base + '/api/my', { headers: { cookie: ada.cookie } })).status, 200);
});

test('an oversized body is answered 413', async (t) => {
    const { srv, base, signIn } = await start();
    t.after(() => srv.close());
    const admin = await signIn(ADMIN);
    const r = await fetch(base + '/api/members/' + ADA.sub + '/grant', { method: 'PUT', body: JSON.stringify({ roles: ['operator'], pad: 'x'.repeat(40000) }),
        headers: { cookie: admin.cookie, 'content-type': 'application/json', 'x-csrf': admin.csrf, origin: cfg.publicUrl } });
    assert.strictEqual(r.status, 413);
});

test('a flood of unfinished sign-ins drops the oldest one, and never stops a sign-in or a signed-in session', () => {
    const sessions = new Sessions(false);
    const res = () => { const r = { setHeader: (k, v) => { r.cookie = v; } }; return r; };
    const first = sessions.create(res(), { pending: { state: 'first' } });
    for (let i = 1; i < PENDING_MAX; i++) sessions.create(res(), { pending: { state: 's' + i } });
    assert.strictEqual(sessions.map.size, PENDING_MAX);
    const last = sessions.create(res(), { pending: { state: 'last' } });   // past the cap: no refusal
    assert.strictEqual(sessions.map.size, PENDING_MAX);
    assert.ok(!sessions.map.has(first.id), 'the oldest pending sign-in is dropped');
    assert.ok(sessions.map.has(last.id));
    const signedIn = sessions.create(res(), { p: { sub: 'did:example:ada' } });   // finishing a sign-in still works
    assert.ok(sessions.map.has(signedIn.id));
});

test('audit: the events of one request share a correlation id, and a credential keeps the one of its offer', async () => {
    const { correlate, correlationId } = require('../app/core/store');
    const store = new Store(null);
    const [a, b] = await correlate(async () => { const x = store.record({ action: 'a' }); await null; return [x, store.record({ action: 'b' })]; });
    assert.match(a.correlationId, /^[0-9a-f-]{36}$/);
    assert.strictEqual(a.correlationId, b.correlationId);
    assert.notStrictEqual(await correlate(async () => correlationId()), a.correlationId);
    assert.strictEqual(store.record({ action: 'c', correlationId: 'of-the-offer' }).correlationId, 'of-the-offer');
});
