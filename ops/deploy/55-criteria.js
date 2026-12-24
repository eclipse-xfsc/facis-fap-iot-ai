// SPDX-License-Identifier: Apache-2.0
// 55-criteria.js TEST: see 55-criteria.sh. Prints no token, offer, password or credential.
'use strict';
const L = require('./55-lib.js'), crypto = require('crypto'), fs = require('fs');
const { E, RUN, AI, rec, note, sleep, json, read, payload, b64, sha, plain, call, claimsOf, Browser, wallet, atWallet, stateOf, finish, nobody, offer, adminOffer, revoke, statusOf } = L;
const ROLES = ['administrator', 'data_engineer', 'data_scientist', 'data_analyst', 'operator'], did = (s) => String(s || '').slice(0, 24) + '…';

// PCM Cloud as its web page uses it: an account of the realm its Builder step provisioned, then the wallet API
class Pcm {
    async enter(form) {   // form(browser, page) answers the login page
        const v = crypto.randomBytes(32).toString('base64url'), redirect = E.PCM + '/en', b = new Browser(), realm = E.PCM_KC + '/protocol/openid-connect/';
        const page = await b.open(realm + 'auth?' + new URLSearchParams({ client_id: 'wallet-web', redirect_uri: redirect, response_type: 'code', scope: 'openid', state: 'a', nonce: 'a', code_challenge: sha(v), code_challenge_method: 'S256' }));
        const end = await form(b, page, redirect), code = end.callback && end.callback.searchParams.get('code');
        if (!code) throw new Error(`PCM Cloud's realm gave no code: HTTP ${end.status} ${plain(end.text).slice(0, 200)}`);
        this.token = (await call(realm + 'token', { form: { grant_type: 'authorization_code', code, redirect_uri: redirect, client_id: 'wallet-web', code_verifier: v } })).j;
        if (!this.token || !this.token.access_token) throw new Error("PCM Cloud's realm gave no token");
        this.realm = realm; this.at = Date.now(); return this;
    }
    static action(page) { const m = /<form[^>]*action="([^"]+)"/.exec(page.text || ''); if (!m) throw new Error('no form on the page: ' + plain(page.text).slice(0, 160)); return m[1].replace(/&amp;/g, '&'); }
    register(name) {
        const p = crypto.randomBytes(24).toString('base64url') + 'aA1!';   // kept in memory only
        return this.enter(async (b, page, stop) => {
            const m = /href="([^"]*login-actions\/registration[^"]*)"/.exec(page.text || ''); if (!m) throw new Error('the realm offers no registration');
            const reg = await b.open(new URL(m[1].replace(/&amp;/g, '&'), page.url).href);
            return b.open(Pcm.action(reg), { stop, form: { username: name, email: name + '@example.org', firstName: 'Acceptance', lastName: 'Test', password: p, 'password-confirm': p } });
        });
    }
    login(name, file) { return this.enter((b, page, stop) => b.open(Pcm.action(page), { stop, form: { username: name, password: read(file), credentialId: '' } })); }
    async api(path, o = {}) {
        if (Date.now() - this.at > 200000) { const t = (await call(this.realm + 'token', { form: { grant_type: 'refresh_token', refresh_token: this.token.refresh_token, client_id: 'wallet-web' } })).j; if (t && t.access_token) { this.token = t; this.at = Date.now(); } }
        return call(E.PCM + path, { token: this.token.access_token, timeout: 130000, ...o });
    }
    async receive(link) {
        const uri = /credential_offer_uri=/.test(link) ? { credential_offer_uri: link } : { credential_offer: link };
        const r = await this.api('/api/offers', { method: 'PUT', json: uri }), id = typeof r.j === 'string' ? r.j : (r.j && r.j.requestId) || r.t.replace(/["\s]/g, '');
        if (r.status !== 200 || !/^[0-9a-f-]{36}$/i.test(id)) throw new Error('PCM Cloud did not take the offer: HTTP ' + r.status + ' ' + r.t.slice(0, 160));
        // PCM Cloud makes the keys of a new account at its next scan, once a minute
        let a; for (let i = 0; i < 20; i++) { a = await this.api('/api/offers/accept/' + id, { method: 'DELETE', json: { accept: true } }); if (a.status !== 503) break; await sleep(5000); }
        if (a.status !== 200) throw new Error('PCM Cloud did not store the credential: HTTP ' + a.status + ' ' + a.t.slice(0, 160));
    }
    async held() { const r = await this.api('/api/credentials', { json: { credentials: [{ id: 'role', format: 'dc+sd-jwt', meta: { vct_values: E.ROLE_VCTS.split(' ') } }] } }); return { status: r.status, text: r.t }; }
    // the login request in the wallet: its candidates, by role
    async ask(link) {
        const c = await this.api('/api/presentations', { json: { url: link, consentMode: 'manual', ttl: 300 } }); if (c.status !== 201) throw new Error('PCM Cloud did not take the login request: HTTP ' + c.status + ' ' + c.t.slice(0, 200));
        this.asked = c.j.presentationId; const r = await this.api(`/api/presentations/${this.asked}/candidates`); if (r.status !== 200) throw new Error('PCM Cloud found no credential: HTTP ' + r.status + ' ' + r.t.slice(0, 200));
        this.wanted = Object.fromEntries((r.j.dcqlQuery.credentials || []).map((q) => [q.id, (q.claims || []).map((c) => c.path[0])]));   // the web page shows these and sends them as disclosures
        return (r.j.candidates || []).flatMap((g) => Object.entries(g.credentials || {}).map(([credentialId, v]) => { const s = JSON.stringify(v), sd = /[\w-]{20,}\.[\w-]{20,}\.[\w-]{20,}~(?:[\w-]+~)*/.exec(s); return { queryId: g.id || g.Id || (g.description && g.description.id), credentialId, roles: sd ? claimsOf(sd[0]).all.roles : ROLES.filter((x) => s.includes('"' + x + '"')), sd: sd && sd[0] }; }));
    }
    decide(what, c) { return this.api(`/api/presentations/${this.asked}/${what}`, { method: 'POST', json: c ? { selections: [{ queryId: c.queryId, credentialId: c.credentialId, disclosures: this.wanted[c.queryId] }] } : {} }); }
}

function dataLink(from, to, asset = 'dataset:facis:net-grid-hourly') {   // as connector A signs it for a transfer (facis-dsp-data.json)
    const path = '/api/data/' + asset, exp = new Date(Date.now() + 280000).toISOString();
    const m = ['GET:' + path, from, to, exp, encodeURIComponent(E.AGREEMENT), 'data_consumer'].join(':');
    return E.APP + '/lakehouse/data/' + asset + '?' + new URLSearchParams({ from, to, expiresAt: exp, agreementId: E.AGREEMENT, roles: 'data_consumer', token: crypto.createHmac('sha256', read(E.HMAC_FILE)).update(m).digest('hex') });
}

// a scripted wallet that receives role credentials from the administration API
async function holder(name, roles, id, more) {
    const file = `${E.TMP}/wallet-${process.argv[2]}-${name}.json`, h = { file, name };
    h.receive = async (r, i, m) => { const o = await offer(name, r, i, m), got = await wallet(file, 'receive', o.offer); if (got.code) throw new Error('the wallet did not receive the credential: ' + got.err); h.cred = JSON.parse(fs.readFileSync(file, 'utf8')).credentials.at(-1).credential; return h.cred; };
    h.present = (link, how) => wallet(file, 'present', link, ...(how ? [JSON.stringify(how)] : []));
    h.login = async (app, how) => { const l = await atWallet(app), p = await h.present(l.link, how); if (p.code && p.code !== 4) throw new Error('wallet: ' + p.err); return { ...(p.code === 4 ? { refused: 'by the verifier: ' + ((json(p.out) || {}).refused || '').slice(0, 120), inside: await l.app.inside(l.b) } : await finish(l)), l, http: (json(p.out) || {}).http }; };
    await h.receive(roles, id, more); return h;
}

L.run({
    // TC-PCM-001, TC-IAM-005 a, TC-SSO-001 a and c with PCM Cloud itself
    async pcm() {
        const name = RUN.toLowerCase(), pcm = await new Pcm().register(name);
        rec(payload(pcm.token.access_token).iss === E.PCM_KC, 'a new user registers in the realm made for PCM Cloud', `${name}, ${E.PCM_KC}`);
        let acc; for (let i = 0; i < 15; i++) { acc = await pcm.api('/api/account'); if (acc.status === 200) break; await sleep(2000); }
        rec(acc.status === 200, 'PCM Cloud opens the wallet of this user', 'HTTP ' + acc.status); const t0 = Date.now();
        for (const r of ROLES) { try { const o = await offer(name, [r], `${RUN}-pcm-${r}`); await pcm.receive(o.offer); rec(true, r + ': credential delivered to PCM Cloud', o.configuration); } catch (e) { rec(false, r + ': credential delivered to PCM Cloud', e.message); } }
        note(`from the new account to five stored credentials: ${Math.round((Date.now() - t0) / 1000)} s`);
        const held = await pcm.held(); rec(held.status === 200 && (held.text.match(/[\w-]{20,}\.[\w-]{20,}\.[\w-]{20,}~/g) || []).length >= 5, 'the five credentials are visible in PCM Cloud', 'HTTP ' + held.status);
        const enter = async (app, role) => { const l = await atWallet(app), c = (await pcm.ask(l.link)).find((x) => (x.roles || []).join() === role); if (!c) throw new Error(`PCM Cloud does not propose the ${role} credential`); const a = await pcm.decide('approve', c); if (a.status !== 200) throw new Error(`PCM Cloud: HTTP ${a.status} …${a.t.slice(-260)}`); return finish(l); };
        for (const r of ROLES) { try { const x = await enter('Trino', r), c = x.inside && x.inside.claims; rec(c && JSON.stringify(c.roles) === JSON.stringify([r]) && c.org_did === E.ORG_DID && (c.purpose || []).length, r + ': logs in from PCM Cloud, the token holds this role', c ? JSON.stringify({ iss: c.iss, org_did: c.org_did, roles: c.roles, purpose: c.purpose, seconds: c.exp - c.iat }) : x.refused); } catch (e) { rec(false, r + ': logs in from PCM Cloud', e.message); } }
        for (const app of ['AI Insight', 'Superset', 'NiFi']) { try { const x = await enter(app, 'administrator'); rec(x.inside, app + ': login from PCM Cloud', x.inside ? x.inside.user || 'token of ' + x.inside.claims.iss : x.refused); } catch (e) { rec(false, app + ': login from PCM Cloud', e.message); } }
        for (const app of ['AI Insight', 'Superset', 'NiFi']) { const l = await atWallet(app); await pcm.ask(l.link); const d = await pcm.decide('reject'); await sleep(3000); const s = await stateOf(l), n = await nobody(l); rec(d.status === 204 && s.state !== 'done' && n.ok, app + ': declined in PCM Cloud, nobody is logged in', `HTTP ${d.status}, login page: ${s.state}, ${n.detail}`); }
        const ended = []; for (const cred of new Set(held.text.match(/[\w-]{20,}\.[\w-]{20,}\.[\w-]{20,}~(?:[\w-]+~)*/g) || [])) ended.push((await revoke(cred, RUN + '-pcm-end')).status);
        note('test credentials revoked at the end: ' + ended.join(' '));
    },
    // FR-IAM-005: the administration API of the connector: offers, and nothing for who has no token
    async adminapi() {
        const r = await adminOffer('adminapi', ['data_analyst'], RUN + '-adminapi'); rec(r.status === 201 && r.j && r.j.offer, 'role-offers with the administrator token gives an offer', `HTTP ${r.status} ${(r.j && (r.j.error || r.j.configuration)) || ''}`);
        for (const [p, b] of [['/iam/admin/role-offers', { roles: ['administrator'] }], ['/iam/admin/credentials/revoke', { statusListUri: 'x', index: 0 }]]) for (const [w, t] of [['no token', null], ['another token', 'x'.repeat(40)]]) { const x = await call(E.IAM_ADMIN + p, { token: t, json: b }); rec(x.status === 401 || x.status === 403, `${p}: ${w}: refused`, 'HTTP ' + x.status); }
        const o = await call(E.APP + '/iam/admin/role-offers', { json: {} }); rec(o.status !== 200 && o.status !== 201, 'not usable from the internet', 'HTTP ' + o.status);
    },
    // TC-IAM-005 b and c: a changed role, then the revocation, both through Keycloak
    async change() {
        const h = await holder('changed', ['data_analyst'], RUN + '-change-1'), first = h.cred;
        const roles = (x) => x.inside ? JSON.stringify(x.inside.claims.roles) : 'refused: ' + x.refused, one = await h.login('Trino'); rec(roles(one) === '["data_analyst"]', 'first credential: the token holds data_analyst', roles(one));
        const second = await h.receive(['data_engineer'], RUN + '-change-2'); const r1 = await revoke(first, RUN + '-change-3'); rec(r1.status === 200, 'reissued with another role, the first credential revoked', `HTTP ${r1.status}, entry ${statusOf(first).index}`);
        const two = await h.login('Trino'); rec(roles(two) === '["data_engineer"]', 'the new credential: the token holds data_engineer', roles(two));
        const old = await h.login('Trino', { roles: ['data_analyst'] }), n = await nobody(old.l); rec(!old.inside && n.ok, 'the old credential: refused', `${old.refused}; ${n.detail}`);
        const c = two.inside && two.inside.claims; if (c) rec(c.exp - c.iat <= 300, 'a token already given lives 5 minutes at most', `${c.exp - c.iat} s`);
        const r2 = await revoke(second, RUN + '-change-4'), t0 = Date.now(); rec(r2.status === 200, 'the credential in use is revoked after its login', `HTTP ${r2.status}`);
        let last; do { last = await h.login('Trino', { roles: ['data_engineer'] }); if (!last.inside) break; await sleep(5000); } while (Date.now() - t0 < 320000);
        const s = ((Date.now() - t0) / 1000).toFixed(1); rec(!last.inside && s <= 300, 'denied at the next login within 5 minutes (measured)', `${s} s; ${last.refused || 'still accepted'}`);
        const g = await holder('neighbour', ['data_engineer'], RUN + '-change-5'), x = await g.login('Trino'); rec(x.inside, 'another person with this role still logs in', roles(x)); await revoke(g.cred, RUN + '-change-6');
    },
    // TC-SSO-001 c with a wallet that answers "declined" as OpenID4VP says, or not at all
    async declined() {
        await Promise.all(['AI Insight', 'Superset', 'NiFi'].map(async (app) => {
            for (const how of ['answers "access_denied"', 'does not answer']) {
                const l = await atWallet(app); let http = '-';
                if (how !== 'does not answer') { const uri = new URL(l.link.replace('openid4vp://', 'https://x/')).searchParams.get('request_uri'), ro = payload((await call(uri)).t.trim()); http = (await call(ro.response_uri, { form: { error: 'access_denied', error_description: 'declined by the user', state: ro.state || '' } })).status; }
                await sleep(8000); const s = await stateOf(l), n = await nobody(l);
                rec(s.state !== 'done' && n.ok, `${app}: the wallet ${how}, nobody is logged in`, `verifier HTTP ${http}, login page: ${s.state}, ${n.detail}`);
            } }));
    },
    // TC-SSO-001 d on the real path: every application, through Keycloak
    async misuse() {   // one application after the other: a valid login clears the refusals counted before it
        const h = await holder('misuse', ['administrator'], RUN + '-misuse');
        for (const app of ['AI Insight', 'Superset', 'NiFi']) {
            const good = await h.login(app); rec(good.inside, app + ': valid presentation accepted (control)', good.refused || (good.inside && good.inside.user) || 'token');
            for (const [t, what] of [['replay', 'an earlier presentation again'], ['nonce', 'another nonce'], ['audience', 'made for another verifier'], ['holder', 'signed with a key that is not the credential\'s']]) { const x = await h.login(app, { tamper: t }), n = await nobody(x.l); rec(!x.inside && n.ok, `${app}: ${what}: no token, no session`, `${x.refused}; ${n.detail}`); }
        }
        const back = await h.login('AI Insight'); rec(back.inside, 'a valid presentation still works afterwards', back.refused || ''); await revoke(h.cred, RUN + '-misuse-end');
    },
    // TC-ACC-001 c, TC-GOV-001 c: every interface, with tokens that are not good for it
    async tokens() {
        const h = await holder('tokens', ['data_analyst'], RUN + '-tokens'), ai = (await h.login('AI Insight')).inside, tr = (await h.login('Trino')).inside;
        if (!ai || !tr) throw new Error('no valid tokens to start from');
        const link = dataLink('2026-06-01T00:00:00Z', '2026-06-02T00:00:00Z'), sql = 'SELECT hour, net_grid_kw FROM "fap-iotai-stackable".gold.net_grid_hourly LIMIT 3', user = tr.claims.lakehouse_user;
        const doors = { 'AI Insight API': (t) => call(E.APP + '/api/v1/insights/latest', { token: t, headers: { 'x-agreement-id': 'agreement-ui', 'x-asset-id': 'asset-ui' } }), 'APISIX gateway': (t) => call(link, { token: t }),
            Trino: async (t) => { const r = await fetch(E.TRINO + '/v1/statement', { method: 'POST', headers: { 'x-trino-user': user, ...(t ? { authorization: 'Bearer ' + t } : {}) }, body: sql }); return { status: r.status, t: await r.text() }; } };
        const mine = { 'AI Insight API': ai.token, 'APISIX gateway': ai.token, Trino: tr.token };
        for (const [d, ask] of Object.entries(doors)) { const r = await ask(mine[d]); rec(r.status === 200 || (d === 'AI Insight API' && r.status === 404), d + ': a valid token is accepted (control)', 'HTTP ' + r.status); }
        const key = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey, sign = (head, body) => { const i = b64(head) + '.' + b64(body); return i + '.' + crypto.sign('RSA-SHA256', Buffer.from(i), key).toString('base64url'); };
        const foreign = (await new Pcm().login('demo-wallet', E.PCM_PASSWORD_FILE)).token.access_token, fc = payload(foreign), kept = E.OUT + '/expired-token', old = fs.existsSync(kept) && read(kept);
        const bad = (good) => { const [hd, bd, sg] = good.split('.'), c = payload(good), head = JSON.parse(Buffer.from(hd, 'base64url')); return {
            'no token': null, 'not a token': 'x.y.z', 'signature changed': [hd, bd, (sg[10] === 'A' ? sg.slice(0, 10) + 'B' : sg.slice(0, 10) + 'A') + sg.slice(11)].join('.'), 'role changed to administrator': [hd, b64({ ...c, roles: ['administrator'] }), sg].join('.'),
            unsigned: b64({ alg: 'none' }) + '.' + bd + '.', "signed with another key under the realm's key id": sign(head, c), "the guard's own issuer, not Keycloak": sign({ alg: 'RS256', typ: 'JWT', kid: 'x' }, { ...c, iss: E.LOGIN + '/' }), [`a genuine token of another realm of the same Keycloak (${fc.iss.split('/').pop()}: a password login, no credential)`]: foreign }; };
        if (old && payload(old).iss === E.KC && payload(old).exp < Date.now() / 1000 - 90) for (const [d, ask] of Object.entries(doors)) { const r = await ask(old); rec(r.status === 401, `${d}: a genuine token, expired: refused`, `HTTP ${r.status}, expired ${new Date(payload(old).exp * 1000).toISOString()}`); }
        else rec(false, 'a genuine expired token', 'none kept yet: run 53-acceptance.sh gov, then this test 7 minutes later');
        const leak = /avg_consumption|net_grid_kw|\d{4}-\d\d-\d\d \d\d:\d\d/;
        await Promise.all(Object.entries(doors).map(async ([d, ask]) => { for (const [what, t] of Object.entries(bad(mine[d]))) { const r = await ask(t); rec(r.status === 401 && !leak.test(r.t), `${d}: ${what}: refused, no data shown`, 'HTTP ' + r.status + (leak.test(r.t) ? ' SHOWS DATA' : '')); } }));
        const aud = (x) => [].concat(x.claims.aud || []); if (!aud(tr).includes('facis-ai-insight')) for (const d of ['AI Insight API', 'APISIX gateway']) { const r = await doors[d](tr.token); rec([401, 403].includes(r.status) && !leak.test(r.t), d + ': a token made for Trino: refused, no data shown', `HTTP ${r.status}, audience ${aud(tr)}`); }
        await revoke(h.cred, RUN + '-tokens-end');
    },
    // FR-DL-011: purpose, organisation, and one person's reports, at the gateway and at AI Insight
    async rights() {
        const all = ['analytics', 'ai_insight', 'operations'], B = { org_did: E.ORG_B_DID, purposes: all }, enter = async (n, r, more) => { const h = await holder(n, [r], `${RUN}-${n}`, more); return { h, ...(await h.login('AI Insight')) }; };
        const [an, an2, eng, engB, anB, admB, mt] = await Promise.all([enter('rights-one', 'data_analyst'), enter('rights-two', 'data_analyst'), enter('rights-eng', 'data_engineer'), enter('rights-engb', 'data_engineer', B), enter('rights-anb', 'data_analyst', B), enter('rights-admb', 'administrator', B), enter('rights-maint', 'data_analyst', { purposes: ['maintenance'] })]);
        const who = { an, an2, eng, engB, anB, admB, mt }; for (const [k, v] of Object.entries(who)) note(`${k}: ${v.inside ? 'token ' + JSON.stringify([v.inside.claims.org_did, v.inside.claims.roles, v.inside.claims.purpose]) : v.refused}`);
        const D = ['2026-06-01T00:00:00Z', '2026-06-02T00:00:00Z'], RAW = 'dataset:facis:modbus-ingest-raw', gate = (x, asset) => call(dataLink(...D, asset), { token: x.inside.token }), post = (x, p) => call(E.APP + '/api/v1/insights/' + p, { token: x.inside.token, timeout: 130000, headers: { 'x-agreement-id': 'agreement-ui', 'x-asset-id': 'asset-ui' }, json: { start_ts: D[0], end_ts: D[1], timezone: 'UTC' } });
        const show = (r) => `HTTP ${r.status} ${r.status === 200 ? ((r.j && r.j.rows) || []).length + ' rows' : plain(r.t).slice(0, 180)}`, cost = (r) => ((r.j && r.j.columns) || []).some((c) => /price|cost/.test(c));
        // purpose
        if (mt.inside) for (const [w, r] of [['gateway', await gate(mt)], ['AI Insight', await post(mt, 'energy-summary')]]) rec(r.status === 403 && /purpose/i.test(r.t), w + ': a token whose only purpose is maintenance: refused', show(r));
        else rec(/purpose|access|allowed/i.test(mt.refused), 'a credential whose only purpose is maintenance gets no token at all', mt.refused);
        // organisation: a shared table, one that is not, and never as administrator
        const [s1, s2, r1, r2, adm] = await Promise.all([gate(an), anB.inside ? gate(anB) : null, eng.inside ? gate(eng, RAW) : null, engB.inside ? gate(engB, RAW) : null, admB.inside ? gate(admB) : null]);
        rec(s1.status === 200 && s1.j.rows.length, 'gateway: analyst of organisation A on net_grid_hourly: rows (control)', show(s1));
        if (s2) rec(s2.status === 200 && s2.j.rows.length && !cost(s2), 'gateway: analyst of organisation B on the shared table: rows, no cost', show(s2)); else rec(/organisation/.test(anB.refused), 'people of organisation B: no token for AI Insight or the gateway at all', anB.refused);
        const tB = (await anB.h.login('Trino')).inside; if (tB) for (const [w, r] of [['gateway', await call(dataLink(...D), { token: tB.token })], ['AI Insight', await call(E.APP + '/api/v1/insights/latest', { token: tB.token })]]) rec(r.status === 401 || r.status === 403, w + ": analyst of organisation B with the token for Trino: refused", show(r)); else note('organisation B has no token for Trino');
        if (r1) rec(r1.status === 200, 'gateway: engineer of organisation A on the raw table: allowed (control)', show(r1)); else note('engineer of organisation A: ' + eng.refused);
        if (r2) rec(r2.status === 403, 'gateway: engineer of organisation B on the raw table, which is not shared: refused', show(r2)); else rec(true, 'engineer of organisation B: no token for this application at all', engB.refused);
        if (adm) rec(adm.status === 403 || !cost(adm), 'gateway: administrator of organisation B: not as an administrator', show(adm)); else rec(true, 'administrator of organisation B: no token', admB.refused);
        const V = { roles: ['data_engineer'], purpose: ['analytics'], columns: [], correlation_id: RUN + '-rights' }, ask = async (o) => ((await call(E.POLICY + '/v1/data/facis/lakehouse/request', { json: { input: { ...V, ...o } } })).j || {}).result || {};
        const [q1, q2] = await Promise.all([ask({ org_did: E.ORG_B_DID, layer: 'bronze', table: 'modbus_ingest_raw' }), ask({ org_did: E.ORG_DID, layer: 'bronze', table: 'modbus_ingest_raw' })]); rec(q1.allow === false && /not shared/.test(q1.reason || ''), 'the decision both ask for: organisation B on a table that is not shared: refused', q1.reason); note('the same for organisation A: ' + JSON.stringify([q2.allow, q2.reason]));
        if (admB.inside) { const r = await post(admB, 'energy-summary'); rec(r.status === 403, 'AI Insight: administrator of organisation B: refused', show(r)); }
        // one person's report is not shown to another
        const made = await post(an, 'energy-summary'); rec(made.status === 200 && !/^Fallback/i.test((made.j || {}).summary || 'Fallback'), 'the report is written by the language model', String((made.j || {}).summary || made.t).slice(0, 90)); await sleep(1000); const [mine, others] = await Promise.all([an, an2].map((x) => call(E.APP + '/api/v1/insights/latest', { token: x.inside.token, headers: { 'x-agreement-id': 'agreement-ui', 'x-asset-id': 'asset-ui' } }))), id = (r) => JSON.stringify(r.j || r.t);
        rec(made.status === 200 && mine.status === 200 && /energy-summary/.test(id(mine)), 'insights/latest shows the person the report just made', `HTTP ${made.status}, ${mine.status} ${id(mine).slice(0, 80)}`);
        rec(!/energy-summary/.test(id(others)) || !made.j || !id(others).includes(String(made.j.summary || '-').slice(0, 60)), 'and does not show it to another person', `HTTP ${others.status} ${id(others).slice(0, 120)}`);
        note('credentials revoked: ' + (await Promise.all(Object.values(who).filter((x) => x.h.cred && x !== engB && x !== anB && x !== admB).map((x) => revoke(x.h.cred, RUN + '-rights-end')))).map((r) => r.status).join(' '));
    },
    // TC-AI-003 b: the policy bundle that is live, then the service itself
    async prompts() {
        const V = JSON.parse(read(E.FAP_DIR + '/infrastructure/opa/bundle/facis/vocabulary/data.json')).ai_insight.prompt_limits, max = V.max_chars.data_analyst, n = V.prompts_per_minute;
        const ask = async (o) => ((await call(E.POLICY + '/v1/data/facis/ai_insight/prompt', { json: { input: { roles: ['data_analyst'], purpose: ['ai_insight'], prompt_chars: 10, prompts_last_minute: 0, org_did: E.ORG_DID, correlation_id: RUN + '-prompt', ...o } } })).j || {}).result || {};
        for (const [ok, what, o] of [[true, `a prompt of ${max} characters`, { prompt_chars: max }], [false, `a prompt of ${max + 1} characters`, { prompt_chars: max + 1 }], [false, `the prompt after ${n} in a minute`, { prompts_last_minute: n }], [false, 'another purpose', { purpose: ['analytics'] }], [false, 'a role without AI access', { roles: ['operator'] }], [false, 'an unknown size', { prompt_chars: null }]]) { const r = await ask(o); rec(r.allow === ok, `policy bundle: ${what}: ${ok ? 'allowed' : 'refused'}`, r.reason || JSON.stringify(r)); }
        const h = await holder('prompts', ['data_analyst'], RUN + '-prompts', { purposes: ['ai_insight'] }), t = (await h.login('AI Insight')).inside; if (!t) throw new Error('no login');
        const day = (i) => `2026-06-${String(i + 1).padStart(2, '0')}T00:00:00Z`;   // two agreements, so that the limit per agreement is not the one reached
        const rs = await Promise.all(Array.from({ length: n + 2 }, (_, i) => call(E.APP + '/api/v1/insights/energy-summary', { token: t.token, timeout: 130000, headers: { 'x-agreement-id': 'acceptance-' + (i % 2), 'x-asset-id': 'asset-ui' }, json: { start_ts: day(i), end_ts: day(i + 1), timezone: 'UTC' } })));
        // two limits of 10 a minute per person stand one behind the other here: the service's own, then the policy's.
        // The policy's alone is met by the free question of the dashboard: 57-dashboard.sh
        const over = rs.filter((r) => r.status === 429), good = rs.filter((r) => r.status === 200).length; note('answers: ' + rs.map((r) => r.status).join(' '));
        rec(good > 0, 'AI Insight answers inside the limit', good + ' answers'); rec(over.length === rs.length - good && good <= n, `AI Insight: more than ${n} requests in a minute by one person: refused`, [...new Set(over.map((r) => plain(r.t).slice(0, 120)))].join(' | ') || 'none refused'); await revoke(h.cred, RUN + '-prompts-end');
    },
    // NFR-ICAM-04: an issued role credential and what the login asks for
    async personal() {
        const h = await holder('personal', ['administrator'], RUN + '-personal'), c = claimsOf(h.cred), l = await atWallet('AI Insight');
        const ro = payload((await call(new URL(l.link.replace('openid4vp://', 'https://x/')).searchParams.get('request_uri'))).t.trim()), dcql = typeof ro.dcql_query === 'string' ? json(ro.dcql_query) : ro.dcql_query, wanted = ((dcql.credentials[0] || {}).claims || []).map((x) => x.path[0]);
        const technical = ['iss', 'sub', 'iat', 'nbf', 'exp', 'jti', 'vct', 'cnf', 'status', 'type', 'id'], person = Object.keys(c.all).filter((k) => !k.startsWith('_') && !technical.includes(k)).sort(), extra = person.filter((k) => !['name', 'email', 'org_did', 'roles', 'purposes'].includes(k));
        rec(!extra.length, 'an issued role credential holds only name, email, organisation, roles (and purposes)', person.join(', '));
        rec(wanted.length && wanted.every((k) => ['org_did', 'roles', 'purposes', 'purpose'].includes(k)), 'the login asks for no name or email', 'asks for ' + wanted.join(', '));
        const always = ['name', 'email'].filter((k) => c.open.includes(k)), hidden = ['name', 'email'].filter((k) => c.hidden.includes(k)); rec(!always.length && hidden.length === 2, '(S) name and email are only digests in the credential: the holder may keep them back', `in the clear: ${c.open.filter((k) => !technical.includes(k)).join(', ') || 'none'}; to disclose: ${[...new Set(c.hidden)].join(', ')}`);
        // the wallet file without the disclosures of name and email: what a wallet sends that discloses only what is asked
        const w = JSON.parse(fs.readFileSync(h.file, 'utf8')), cr = w.credentials.at(-1), parts = cr.credential.split('~'), keep = parts.slice(1).filter((d) => d && !['name', 'email'].includes((json(Buffer.from(d, 'base64url').toString()) || [])[1])); cr.credential = [parts[0], ...keep, ''].join('~'); fs.writeFileSync(h.file, JSON.stringify(w), { mode: 0o600 });
        const sent = Object.keys(claimsOf(cr.credential).all); rec(!sent.includes('name') && !sent.includes('email'), 'the presentation holds neither name nor email', sent.filter((k) => !technical.includes(k) && !k.startsWith('_')).join(', '));
        for (const app of ['AI Insight', 'Superset', 'NiFi']) { const x = await h.login(app); rec(x.inside, app + ': login without name and email', x.refused || x.inside.user || 'token with ' + Object.keys(x.inside.claims).filter((k) => /name|mail|org_did|roles|purpose/.test(k)).join(', ')); }
        await revoke(h.cred, RUN + '-personal-end');
    },
    // TC-AUD-001: each kind of event, and one ID that follows one operation (after the other tests)
    async events() {
        // minute by minute: the log stack does not answer one query over the whole run, and a query returns 5000 lines at most
        const from = new Date(E.SINCE || Date.now() - 30 * 60000).getTime(), until = E.UNTIL ? new Date(E.UNTIL).getTime() : Date.now(), streams = [];
        const slice = async (x, y) => { const q = await call(E.LOKI + '/loki/api/v1/query_range?' + new URLSearchParams({ query: '{job="facis-audit"}', limit: '5000', start: x + '000000', end: y + '000000' })), l = q.j && q.j.data && q.j.data.result; if (!l) throw new Error(`log stack: HTTP ${q.status} for ${new Date(x).toISOString()}`); if (l.reduce((n, z) => n + z.values.length, 0) >= 5000 && y - x > 1000) { const m = Math.floor((x + y) / 2); await slice(x, m); await slice(m, y); } else streams.push(...l); };
        for (let x = from; x < until; x += 60000) await slice(x, Math.min(x + 60000, until));
        const r = { j: { data: { result: streams } } };
        const ev = ((r.j && r.j.data && r.j.data.result) || []).flatMap((s) => s.values.map((v) => { const line = json(v[1]) || {}, i = line.input || {}; return { app: s.stream.app, name: s.stream.event || line.event || '?', path: line.path || '', line, structured: !!json(v[1]), id: line.correlationId || line.correlation_id || line.requestId || s.stream.correlationId || i.correlationId || i.correlation_id || (i.context && i.context.queryId) || '' }; })).filter((e) => e.name !== 'orce-flow-deploy');
        note(`${ev.length} events, ${new Date(from).toISOString()} to ${new Date(until).toISOString()}`);
        const table = {}; for (const e of ev) { const k = `${e.app} ${e.name} ${e.path}`.trim(), t = table[k] = table[k] || { n: 0, without: 0, query: 0 }; t.n++; if (!e.id) t.without++; else if (e.line.input && e.line.input.context && e.id === e.line.input.context.queryId) t.query++; }
        for (const [k, t] of Object.entries(table).sort()) rec(!t.without, 'every event: ' + k, `${t.n} events, ${t.without} without an ID${t.query ? `, ${t.query} with the query ID of Trino as their ID` : ''}`); const plainText = ev.filter((e) => !e.structured); rec(ev.length && !plainText.length, 'every event is structured JSON', plainText.length + ' are not');
        const kinds = { issuance: /iam\.admin\.issue|iam\.receive|credential\.issued/, presentation: /iam\.issue|guard\.login\.started/, verification: /iam\.verify|guard\.login\.(accepted|refused)/, revocation: /iam\.admin\.revoke|credential\.revoked/, 'policy decision': /opa\.decision|opa_decision/ };
        for (const [k, re] of Object.entries(kinds)) { const m = ev.filter((e) => re.test(e.name)), without = m.filter((e) => !e.id); rec(m.length && !without.length, k + ': events, each with a correlation ID', `${m.length} events, ${without.length} without: ${[...new Set(without.map((e) => e.name + ' ' + e.path))].join(', ')}`); }
        const mine = ev.filter((e) => String(e.id).startsWith('acc-')); for (const n of ['iam.admin.issue', 'iam.admin.revoke']) rec(mine.some((e) => e.name === n), n + ' carries the ID sent by the caller', `${mine.filter((e) => e.name === n).length} events`);
        const same = (what, first, others) => { const heads = ev.filter(first), full = heads.find((h) => h.id && others.every((o) => ev.some((e) => e.id === h.id && o(e)))); rec(full, what, full ? full.id : `${heads.length} candidates, none complete`); };
        same('negotiation: verification, policy decision and outcome share one ID', (e) => e.name === 'iam.verify', [(e) => e.name === 'dsp.negotiation.decision', (e) => /opa/.test(e.name) && /negotiation/.test(e.path)]);
        same('login: start, policy decision and outcome share one ID', (e) => e.name === 'guard.login.accepted', [(e) => e.name === 'guard.login.started', (e) => /opa/.test(e.name) && /login/.test(e.path)]);
        // TC-GOV-001: the decisions about data name the claims of the credential
        const named = (e) => { const x = JSON.stringify([e.line.input, (e.line.result || {}).caller]); return /did:web:/.test(x) && ROLES.some((y) => x.includes(y)); };
        const gate = ev.filter((e) => /opa/.test(e.name) && /apisix/.test(e.path)), open = gate.filter((e) => e.line.result && e.line.result.allow), full = open.filter((e) => named(e) || ev.some((o) => o.id && o.id === e.id && /lakehouse|contract|ai_insight/.test(o.path) && named(o)));
        note(`gateway decisions themselves name role and organisation: ${gate.some(named) ? 'yes' : 'no, the token is kept out of the log'}`); note(`gateway: ${gate.length} decisions, ${open.length} let a request through; reasons of the others: ${[...new Set(gate.filter((e) => !open.includes(e)).map((e) => (e.line.result || {}).reason))].join(', ')}`);
        rec(open.length && full.length === open.length, 'each request the gateway let through has a policy decision with its ID that names the role and the organisation', `${full.length} of ${open.length}`);
        // contract/enforce_org decides between two organisations (no person, no role): checked apart
        { const m = ev.filter((e) => /opa/.test(e.name) && /enforce_org/.test(e.path)), ok = m.find((e) => (JSON.stringify(e.line.input || {}).match(/did:web:[^"\\]+/g) || []).length >= 2); rec(ok, 'contract decisions name both organisations', `${m.length} decisions`); }
        for (const [what, re] of [['the lakehouse rules', /lakehouse|contract\/(?!enforce_org)/], ['Trino', /trino/]]) { const m = ev.filter((e) => /opa/.test(e.name) && re.test(e.path)), ok = m.find((e) => { const s = JSON.stringify(e.line.input || {}); return /did:web:/.test(s) && ROLES.some((x) => s.includes(x)); }); rec(ok, `decisions of ${what} name the role and the organisation`, `${m.length} decisions`); }
        const t = ev.find((e) => /opa/.test(e.name) && /trino/.test(e.path) && /\|[^"|]+\|[a-z_,]+\|[a-z_,]+"/.test(JSON.stringify(e.line.input || {}))); rec(t, 'decisions of Trino name the purpose too', t ? t.path : 'none');
    }
});
