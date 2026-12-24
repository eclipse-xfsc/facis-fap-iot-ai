// SPDX-License-Identifier: Apache-2.0
// 53-acceptance.js TEST: see 53-acceptance.sh. Prints no token, offer or credential.
'use strict';
const fs = require('fs'), crypto = require('crypto'), { execFile, execFileSync } = require('child_process');
const E = process.env, TEST = process.argv[2], started = new Date();
const results = [];
const rec = (ok, what, detail) => { results.push({ ok: !!ok, what, detail }); console.log((ok ? 'ok    ' : 'FAIL  ') + what + (detail ? '  [' + detail + ']' : '')); return !!ok; };
const note = (s) => console.log('      ' + s);
const payload = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url'));
const json = (t) => { try { return JSON.parse(t); } catch (e) { return null; } };

function person(name, roles, extra = {}) {   // a new wallet with one new role credential
    const file = `${E.TMP}/wallet-${TEST}-${name}.json`;
    const wallet = (...a) => new Promise((res, rej) => execFile('node', [E.WALLET, ...a], { env: { ...E, WALLET_FILE: file } }, (e, out, err) => (e ? rej(Object.assign(e, { text: (out + err).trim().slice(-300) })) : res(out.trim()))));
    const jar = {};
    const go = async (url) => {   // follows redirects with cookies, stops at the application's callback
        for (let i = 0; i < 16; i++) {
            if (url.startsWith(E.APP + '/orce/aiInsight/') || url.startsWith(E.TRINO + '/oauth2/callback')) return { callback: new URL(url) };
            const host = new URL(url).host; jar[host] = jar[host] || {};
            const r = await fetch(url, { redirect: 'manual', headers: { cookie: Object.entries(jar[host]).map(([k, v]) => k + '=' + v).join('; ') } });
            for (const c of r.headers.getSetCookie()) { const [p] = c.split(';'); const j = p.indexOf('='); jar[host][p.slice(0, j)] = p.slice(j + 1); }
            if (r.status >= 300 && r.status < 400) { url = new URL(r.headers.get('location'), url).href; continue; }
            return { status: r.status, text: await r.text(), url };
        }
        throw new Error('too many redirects');
    };
    return {
        async receive() {
            const b = extra.org_did === E.ORG_B_DID;   // organisation B's people hold a credential of its own issuer
            const o = await fetch(b ? E.OFFERS_B : E.OFFERS, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + fs.readFileSync(b ? E.TOKEN_FILE_B : E.TOKEN_FILE, 'utf8').trim() },
                body: JSON.stringify({ roles, claims: { name: 'Acceptance ' + name, email: name + '@example.org', org_did: E.ORG_DID, purposes: ['analytics'], ...extra } }) });
            const offer = await o.json(); if (!offer.offer) throw new Error('no offer: ' + o.status + ' ' + (offer.error || ''));
            await wallet('receive', offer.offer);
            return (fs.readFileSync(file, 'utf8').match(/eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+/g) || []).map(payload).find((x) => x.vct);
        },
        async trino() {   // a token for Trino (client facis-trino), as a SQL client gets it
            const redirect = E.TRINO + '/oauth2/callback';
            const page = await go(E.KC + '/protocol/openid-connect/auth?' + new URLSearchParams({ client_id: 'facis-trino', redirect_uri: redirect, response_type: 'code', scope: 'openid', state: crypto.randomUUID() }));
            const link = (/openid4vp:\/\/[^"]+/.exec(page.text || '') || [])[0]; if (!link) throw new Error('no wallet login page: ' + page.status + ' at ' + new URL(page.url).host);
            const attempt = (/attempt["'=:\s]+([A-Za-z0-9_-]{16,})/.exec(page.text) || /\bid\s*=\s*["']([A-Za-z0-9_-]{16,})["']/.exec(page.text) || [])[1];
            await wallet('present', link.replace(/&amp;/g, '&'));
            let s; const end = Date.now() + 60000;
            do { s = await (await fetch(`${E.LOGIN}/guard/login/status?attempt=${attempt}`)).json(); if (['done', 'refused', 'error'].includes(s.state)) break; await new Promise((r) => setTimeout(r, 700)); } while (Date.now() < end);
            if (s.state !== 'done') return { refused: s.state + ': ' + (s.message || '') };
            const at = await go(s.redirect_to), code = at.callback && at.callback.searchParams.get('code');
            if (!code) throw new Error('no code for Trino: ' + (at.callback ? at.callback.search.slice(0, 200) : 'HTTP ' + at.status));
            const token = (await (await fetch(E.KC + '/protocol/openid-connect/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirect, client_id: 'facis-trino', client_secret: fs.readFileSync(E.TRINO_SECRET_FILE, 'utf8').trim() }) })).json()).access_token;
            if (!token) throw new Error('no token for Trino');
            return { token, claims: payload(token) };
        },
        async login(authorize, tokenUrl) {
            const verifier = crypto.randomBytes(32).toString('base64url'), redirect = E.APP + '/orce/aiInsight/';
            const q = new URLSearchParams({ client_id: 'facis-ai-insight-ui', redirect_uri: redirect, response_type: 'code', scope: 'openid', state: crypto.randomUUID(), nonce: crypto.randomUUID(),
                code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
            const page = await go(authorize + '?' + q);
            if (page.callback) throw new Error('back at the application without a wallet login: ' + page.callback.searchParams.get('error'));
            const link = (/openid4vp:\/\/[^"]+/.exec(page.text || '') || [])[0]; if (!link) throw new Error('no wallet login page: ' + page.status + ' at ' + new URL(page.url).host);
            const attempt = (/attempt["'=:\s]+([A-Za-z0-9_-]{16,})/.exec(page.text) || /\bid\s*=\s*["']([A-Za-z0-9_-]{16,})["']/.exec(page.text) || [])[1];
            await wallet('present', link.replace(/&amp;/g, '&'));
            let s; const end = Date.now() + 60000;
            do { s = await (await fetch(`${E.LOGIN}/guard/login/status?attempt=${attempt}`)).json(); if (['done', 'refused', 'error'].includes(s.state)) break; await new Promise((r) => setTimeout(r, 700)); } while (Date.now() < end);
            if (s.state !== 'done') return { refused: s.state + ': ' + (s.message || '') };
            const end2 = await go(s.redirect_to), code = end2.callback && end2.callback.searchParams.get('code');
            if (!code && end2.text && /does not (give|have) access/.test(end2.text)) return { refused: 'the realm: ' + end2.text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').match(/Your [^.]*\./)[0] };
            if (!code) throw new Error('no code: ' + (end2.callback ? end2.callback.searchParams.get('error') + ' ' + end2.callback.searchParams.get('error_description') : `HTTP ${end2.status} at ${new URL(end2.url).host}: ` + (end2.text || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').slice(0, 200)));
            const t = await (await fetch(tokenUrl, { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirect, client_id: 'facis-ai-insight-ui', code_verifier: verifier }) })).json();
            if (!t.access_token) throw new Error('no token: ' + t.error + ' ' + (t.error_description || ''));
            const c = payload(t.access_token);
            return { token: t.access_token, refresh: !!t.refresh_token, claims: { ...c.ext, ...c } };
        }
    };
}
const walletLogin = (p) => p.login(E.KC + '/protocol/openid-connect/auth', E.KC + '/protocol/openid-connect/token');
const get = async (url, token, opt = {}) => { const r = await fetch(url, { method: opt.method || 'GET', headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...opt.headers }, body: opt.body, signal: AbortSignal.timeout(130000) }); const t = await r.text(); return { status: r.status, j: json(t), t: t.slice(0, 260) }; };
const claimsOf = (c) => JSON.stringify({ iss: c.iss, aud: c.aud, org_did: c.org_did, roles: c.roles, purpose: c.purpose });

// a data link as connector A signs it for a transfer (facis-dsp-data.json)
function dataLink(asset, from, to, agreement) {
    const path = '/api/data/' + asset, enc = encodeURIComponent, exp = new Date(Date.now() + 280000).toISOString();
    const m = ['GET:' + path, from, to, exp, enc(agreement), enc('data_consumer')].join(':');
    return E.APP + '/lakehouse/data/' + asset + '?' + new URLSearchParams({ from, to, expiresAt: exp, agreementId: agreement, roles: 'data_consumer', token: crypto.createHmac('sha256', fs.readFileSync(E.HMAC_FILE, 'utf8').trim()).update(m).digest('hex') });
}
async function agreement(offerId) {   // organisation B negotiates with connector A, with its participant credential
    const { run } = require(E.FAP_DIR + '/services/dsp-connector/local/flow-run.js');
    const o = await run('facis-dsp-iam-issue.json', 'dsp-iam-issue-prep', { payload: { providerBaseUrl: E.CONN_A }, req: { headers: {} } }, { DSP_PARTICIPANT_VCT: E.VCT, OCM_STORAGE_URL: 'http://127.0.0.1:18181', OCM_CRYPTO_URL: 'http://127.0.0.1:18180',
        OCM_TENANT: E.ORG_B_TENANT, OCM_ACCOUNT: E.ORG_B_TENANT, OCM_REGION: 'EU', OCM_COUNTRY: 'DE', OCM_KEY_NAMESPACE: process.env.WSTACK_NAMESPACE || 'ocm-wstack', OCM_KEY_GROUP: E.ORG_B_TENANT, OCM_KEY: 'eckey' });
    if (!o || !o.vpToken) throw new Error('no presentation');
    const n = await get(E.CONN_A + '/dsp/negotiations', o.vpToken, { method: 'POST', headers: { 'content-type': 'application/json', 'x-correlation-id': 'acceptance-' + crypto.randomUUID() }, body: JSON.stringify({ counterparty: E.ORG_B_DID, offerId, purpose: 'analytics' }) });
    const id = n.j && (n.j.agreementId || (n.j.agreement && (n.j.agreement['@id'] || n.j.agreement.id)));
    if (!id) throw new Error('no agreement for ' + offerId + ': ' + n.status + ' ' + n.t);
    return id;
}

// one statement at Trino with this person's token
async function sql(token, user, text) {
    const head = { authorization: 'Bearer ' + token, 'x-trino-user': user, 'x-trino-catalog': 'fap-iotai-stackable', 'x-trino-schema': 'gold' };
    let r = await fetch(E.TRINO + '/v1/statement', { method: 'POST', headers: head, body: text }), out = { status: r.status, columns: [], rows: [], error: '' };
    if (r.status !== 200) { out.error = 'HTTP ' + r.status + ' ' + (await r.text()).slice(0, 160); return out; }
    for (let j = await r.json(); ;) {
        if (j.columns) out.columns = j.columns.map((c) => c.name);
        out.rows.push(...(j.data || [])); if (j.error) out.error = j.error.message; if (!j.nextUri) return out;
        r = await fetch(j.nextUri, { headers: head }); if (r.status !== 200) { out.error = 'HTTP ' + r.status; return out; } j = await r.json();
    }
}

const tests = {
    async lake() {
        const P = { administrator: ['administrator'], data_engineer: ['data_engineer'], data_scientist: ['data_scientist'], data_analyst: ['data_analyst'], operator: ['operator'] };
        const people = Object.fromEntries(Object.entries(P).map(([n, r]) => [n, person(n, r, { purposes: [n === 'operator' ? 'operations' : 'analytics'] })]));
        people['administrator of organisation B'] = person('org-b', ['administrator'], { org_did: E.ORG_B_DID });
        people['data_analyst of organisation B'] = person('org-b-analyst', ['data_analyst'], { org_did: E.ORG_B_DID });
        const in_ = {};
        for (const [n, p] of Object.entries(people)) { await p.receive(); const l = await p.trino(); if (rec(l.token, n + ': logs in to Trino with a wallet', l.refused || l.claims.lakehouse_user.replace(/^[^|]+/, 'did:…'))) in_[n] = l; }
        const q = async (n, text) => sql(in_[n].token, in_[n].claims.lakehouse_user, text), brief = (x) => x.error ? x.error.slice(0, 170) : `${x.rows.length} rows, ${x.columns.join(',')}`;
        const span = "SELECT count(*), count_if(hour >= TIMESTAMP '2026-07-01 00:00:00'), count_if(hour < TIMESTAMP '2026-07-01 00:00:00'), count_if(hour < TIMESTAMP '2026-10-01 00:00:00') FROM net_grid_hourly";
        const [all, spans] = await Promise.all([Promise.all(Object.keys(in_).map(async (n) => [n, await q(n, 'SELECT * FROM net_grid_hourly LIMIT 3')])).then(Object.fromEntries), Promise.all(Object.keys(in_).map(async (n) => [n, await q(n, span)])).then(Object.fromEntries)]);
        const cost = (x) => x.columns.some((c) => /cost|price/.test(c));
        for (const n of ['administrator', 'data_engineer']) if (in_[n]) rec(!all[n].error && cost(all[n]), n + ': every column, prices and costs included', brief(all[n]));
        for (const n of ['data_analyst', 'operator']) if (in_[n]) rec(!all[n].error && all[n].columns.length > 0 && !cost(all[n]), n + ': SELECT * gives only the columns of the role', brief(all[n]));
        const [t, after, before, preOct] = (spans.administrator || { rows: [[]] }).rows[0] || [];
        rec(after > 0 && before > 0, 'administrator: rows of the whole period', `${t} rows, ${after} from July 2026 on`);
        if (in_.data_analyst) { const r = spans.data_analyst.rows[0] || []; rec(r[0] > 0 && r[1] === 0, 'data_analyst: only the first half of 2026, though the query asks for all', spans.data_analyst.error || `${r[0]} of ${t} rows, ${r[1]} from July on`); }
        if (in_.operator) { const r = spans.operator.rows[0] || []; rec(r[0] > 0 && r[3] === 0 && preOct > 0, 'operator: only since October 2026', spans.operator.error || `${r[0]} of ${t} rows, ${r[3]} before October`); }
        const deny = async (n, what, text) => { if (!in_[n]) return; const x = await q(n, text); rec(x.error && /access denied|not allowed|not exist|cannot be resolved/i.test(x.error), `${n}: ${what}: refused`, brief(x)); };
        await Promise.all([
            deny('data_analyst', 'a cost column by name', 'SELECT estimated_hourly_cost_eur FROM net_grid_hourly LIMIT 1'),
            deny('data_analyst', 'a cost column hidden in an expression', 'SELECT max(avg_price_eur_per_kwh * 1) FROM (SELECT * FROM net_grid_hourly) LIMIT 1'),
            deny('data_analyst', 'the silver layer', 'SELECT * FROM silver.traffic LIMIT 1'),
            deny('data_scientist', 'the energy table, for which the policy gives this role no rows (demo scenario D)', 'SELECT * FROM net_grid_hourly LIMIT 1'),
            deny('administrator of organisation B', 'the shared table: an administrator is one at home only', 'SELECT hour FROM net_grid_hourly LIMIT 1'),
            deny('data_scientist', 'the raw layer', 'SELECT * FROM bronze.traffic LIMIT 1'),
            deny('administrator', 'writing', 'DELETE FROM gold.net_grid_hourly WHERE false'),
            deny('administrator of organisation B', "a table that A doesn't share", 'SELECT * FROM pv_performance_hourly LIMIT 1'),
            deny('administrator of organisation B', "A's raw layer", 'SELECT * FROM bronze.traffic LIMIT 1')]);
        if (in_.data_scientist) { const x = await q('data_scientist', 'SELECT count(*) FROM weather_hourly'); rec(!x.error && x.rows[0][0] > 0, 'data_scientist: reads the other gold tables', x.error || x.rows[0][0] + ' rows'); }
        const B = 'data_analyst of organisation B';
        if (in_[B]) { const x = await q(B, 'SELECT * FROM net_grid_hourly LIMIT 3'), y = await q(B, span), z = (y.rows[0] || []); rec(!x.error && x.rows.length && !cost(x) && z[0] > 0 && z[1] === 0, B + ': reads a table shared with it, with the rows and columns of the role', x.error || y.error || brief(x) + `, ${z[1]} rows from July on`); }
        if (in_.data_analyst && in_.administrator) { const x = await sql(in_.data_analyst.token, in_.administrator.claims.lakehouse_user, 'SELECT 1'); rec(x.error, "an analyst's token with the administrator's user name: refused", x.error.slice(0, 160)); }
    },
    async months() {   // which months hold data, read by an administrator (to choose OUTSIDE)
        const p = person('months', ['administrator']); const [agr] = await Promise.all([agreement('offer:facis:net-grid-hourly:admin-full'), p.receive()]); const l = await walletLogin(p);
        for (const m of ['06', '07', '08', '09', '10', '11', '12']) { const x = await get(dataLink('dataset:facis:net-grid-hourly', `2026-${m}-01T00:00:00Z`, m === '12' ? '2027-01-01T00:00:00Z' : `2026-${String(+m + 1).padStart(2, '0')}-01T00:00:00Z`, agr), l.token);
            const h = ((x.j && x.j.rows) || []).map((y) => String(y.hour)).sort(); rec(x.status === 200, '2026-' + m, `${h.length} rows ${h[0] || ''} ${h[h.length - 1] || ''}`); }
    },
    async gov() {
        const people = { data_analyst: person('data_analyst', ['data_analyst']), administrator: person('administrator', ['administrator']) };
        const [agr, tokens] = await Promise.all([agreement('offer:facis:net-grid-hourly:admin-full'),
            Promise.all(Object.entries(people).map(async ([r, p]) => { await p.receive(); const l = await walletLogin(p); if (!l.token) throw new Error(r + ' ' + l.refused); return [r, l]; })).then(Object.fromEntries)]);
        note('agreement ' + agr + ' on offer admin-full: no date or column limit of its own, so the role alone decides');
        for (const r of Object.keys(tokens)) note(r + ' token ' + claimsOf(tokens[r].claims));
        const asset = 'dataset:facis:net-grid-hourly';
        const windows = { inside: ['2026-06-01T00:00:00Z', '2026-06-02T00:00:00Z'], outside: E.OUTSIDE.split('/') };   // both windows hold data
        const read = async (role, w, a = asset) => { const x = await get(dataLink(a, ...windows[w], agr), role && tokens[role].token); const rows = (x.j && x.j.rows) || []; return { status: x.status, n: rows.length, cols: (x.j && x.j.columns) || [], hours: rows.map((y) => String(y.hour)).sort(), t: x.t }; };
        const [ai, ao, di, dout, none] = await Promise.all([read('data_analyst', 'inside'), read('data_analyst', 'outside'), read('administrator', 'inside'), read('administrator', 'outside'), read(null, 'inside')]);
        const show = (x) => `HTTP ${x.status}, ${x.n} rows, columns ${x.cols.join(',')}` + (x.n ? `, ${x.hours[0]} to ${x.hours[x.n - 1]}` : '') + (x.status === 200 ? '' : ' ' + x.t);
        const four = 'hour,avg_consumption_kw,avg_generation_kw,net_grid_kw', six = four + ',avg_price_eur_per_kwh,estimated_hourly_cost_eur';
        const cols = (x, want) => [...x.cols].sort().join() === want.split(',').sort().join();
        rec(none.status === 401, 'without a credential: refused', show(none));
        // refused by the gateway itself: a changed token, one of another realm's shape, an expired one
        const link = dataLink(asset, ...windows.inside, agr), good = tokens.data_analyst.token, [h, b] = good.split('.');
        const up = Buffer.from(JSON.stringify({ ...payload(good), roles: ['administrator'] })).toString('base64url');
        const none_ = Buffer.from('{"alg":"none"}').toString('base64url');
        for (const [what, t] of [['a token changed to administrator', [h, up, good.split('.')[2]].join('.')], ['an unsigned token', none_ + '.' + b + '.'], ['not a token', 'x.y.z']]) { const x = await get(link, t); rec(x.status === 401, what + ': refused', `HTTP ${x.status}`); }
        const kept = E.OUT + '/expired-token', old = fs.existsSync(kept) && fs.readFileSync(kept, 'utf8');
        if (old && payload(old).iss === E.KC && payload(old).exp < Date.now() / 1000 - 90) { const x = await get(link, old); rec(x.status === 401, 'a genuine token after its 5 minutes: refused', `HTTP ${x.status}, expired ${new Date(payload(old).exp * 1000).toISOString()}`); }
        else note('expired token: run again in 7 minutes (this run keeps one)');
        if (!old || payload(old).iss !== E.KC) fs.writeFileSync(kept, good, { mode: 0o600 });
        rec(ai.status === 200 && ai.n > 0, 'data_analyst, June 2026: rows', show(ai));
        rec(cols(ai, four), 'data_analyst: only the 4 columns of the role', ai.cols.join(','));
        rec(ao.status === 200 && ao.n === 0, 'data_analyst, ' + windows.outside[0].slice(0, 10) + ' (outside the role\'s first half-year): no rows', show(ao));
        rec(di.status === 200 && di.n > 0, 'administrator, June 2026: rows', show(di));
        rec(cols(di, six), 'administrator: all 6 columns, prices and costs included', di.cols.join(','));
        rec(dout.status === 200 && dout.n > 0, 'administrator, ' + windows.outside[0].slice(0, 10) + ', same link: rows', show(dout));
        const raw = 'dataset:facis:modbus-ingest-raw', ra = await get(dataLink(raw, ...windows.inside, agr), tokens.data_analyst.token);
        rec(ra.status === 403, 'data_analyst on the raw layer (bronze): refused', `HTTP ${ra.status} ${ra.t}`);
    },
    async acc() {
        const p = person('keycloak', ['data_analyst']); await p.receive();
        const l = await walletLogin(p);
        if (!rec(l.token, 'Keycloak sends to the wallet login and accepts it', l.refused || 'token issued')) return;
        const c = l.claims; note('token ' + claimsOf(c));
        rec(c.iss === E.KC, 'the token is made by Keycloak', c.iss);
        rec(c.org_did === E.ORG_DID && JSON.stringify(c.roles) === '["data_analyst"]', 'it holds the organisation and the role of the credential', `${c.org_did} ${JSON.stringify(c.roles)}`);
        rec(c.exp - c.iat <= 300 && !l.refresh, 'it lasts 5 minutes at most, without refresh token (revocation counts at the next login)', `${c.exp - c.iat} s, refresh token: ${l.refresh}`);
        const jwks = await get(E.KC + '/protocol/openid-connect/certs'), h = JSON.parse(Buffer.from(l.token.split('.')[0], 'base64url')), k = (jwks.j.keys || []).find((x) => x.kid === h.kid), parts = l.token.split('.');
        rec(k && crypto.verify(h.alg === 'ES256' ? 'sha256' : 'RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), { key: crypto.createPublicKey({ key: k, format: 'jwk' }), ...(h.alg === 'ES256' ? { dsaEncoding: 'ieee-p1363' } : {}) }, Buffer.from(parts[2], 'base64url')), 'its signature is valid with the published key of the realm', h.alg);
        const pw = await get(E.KC + '/protocol/openid-connect/token', null, { method: 'POST', body: new URLSearchParams({ grant_type: 'password', client_id: 'facis-ai-insight-ui', username: 'nobody', password: 'x' }) });
        rec(pw.status >= 400, 'a password login is refused in this realm', `${pw.status} ${pw.j && pw.j.error}`);
        const q = person('keycloak-operator', ['operator']); await q.receive(); const lo = await walletLogin(q);
        rec(lo.refused, 'an operator is refused for AI Insight', lo.refused || 'accepted');
    },
    async ai() {
        // the login wants a purpose the application allows; AI Insight wants ai_insight
        const none = person('no-purpose', ['data_analyst'], { purposes: undefined }), other = person('other-purpose', ['data_analyst'], { purposes: ['analytics'] }), withP = person('with-purpose', ['data_analyst'], { purposes: ['ai_insight'] });
        await Promise.all([none, other, withP].map((p) => p.receive()));
        const [n, a, b] = await Promise.all([none, other, withP].map(walletLogin));
        rec(n.refused, 'credential without a purpose: refused at login', n.refused || 'accepted');
        if (!a.token || !b.token) throw new Error('login: ' + (a.refused || b.refused));
        note('token, another purpose: ' + claimsOf(a.claims)); note('token, purpose ai_insight: ' + claimsOf(b.claims));
        const url = E.APP + '/api/v1/insights/energy-summary', body = JSON.stringify({ start_ts: '2026-06-01T00:00:00Z', end_ts: '2026-06-02T00:00:00Z', timezone: 'UTC' });
        const ask = (t) => get(url, t, { method: 'POST', headers: { 'content-type': 'application/json', 'x-agreement-id': E.AGREEMENT_HEADER, 'x-asset-id': E.ASSET_HEADER }, body });
        const anon = await ask(null), no = await ask(a.token), yes = await ask(b.token);
        rec(anon.status === 401, 'without a token: refused', `HTTP ${anon.status}`);
        rec(no.status === 403, 'role allowed, another purpose: refused', `HTTP ${no.status} ${no.t}`);
        rec(yes.status === 200, 'role allowed, purpose ai_insight declared: answered', `HTTP ${yes.status} ${yes.t.slice(0, 160)}`);
        const op = person('ai-operator', ['operator'], { purposes: ['ai_insight'] }); await op.receive(); const o = await walletLogin(op);
        rec(o.refused, 'role operator: refused at login, even with the purpose', o.refused || 'accepted');
    },
    async sch() {
        const dir = E.FAP_DIR + '/schemas/credentials';
        for (const [what, args] of [['the schemas accept the valid examples and refuse the others', ['tools/validate-schemas.py']], ['the generated issuer metadata matches the schemas', ['tools/build-issuer-metadata.py', '--check']]]) {
            try { rec(true, what, execFileSync(E.PYTHON || 'python3', args, { cwd: dir, encoding: 'utf8' }).trim().split('\n').pop()); } catch (e) { rec(false, what, String(e.stdout || '').trim().slice(-200) + String(e.stderr || '').trim().slice(-200)); }
        }
        for (const [type, host] of [['FacisParticipantCredential', E.TENANT_HOST], ['FapIotAiRoleCredential', E.ORG_A_HOST], ['FapServiceCredential', E.TENANT_HOST]]) {
            const vct = `https://${host}/api/schema/${type}`, m = await get(`https://${host}/.well-known/openid-credential-issuer`), page = await get(vct);
            const conf = Object.entries((m.j && m.j.credential_configurations_supported) || {}).filter(([, c]) => c.vct === vct);
            rec(conf.length, type + ' in the public issuer metadata of ' + host, conf.map(([k, c]) => k + ' ' + c.format).join(', ') || 'absent');
            rec(page.status === 200 && page.j && page.j.vct === vct, type + ': its type page answers', `HTTP ${page.status} ${vct}`);
        }
    },
    async aud() {
        const from = (E.SINCE ? new Date(E.SINCE) : new Date(started - 15 * 60000)).getTime() * 1e6;
        const r = await get(E.LOKI + '/loki/api/v1/query_range?' + new URLSearchParams({ query: '{job="facis-audit"}', limit: '5000', start: String(from), direction: 'backward' }));
        const events = ((r.j && r.j.data && r.j.data.result) || []).flatMap((s) => s.values.map((v) => ({ s: s.stream, line: json(v[1]) || {} })));
        const kinds = {};
        for (const { s, line } of events.filter((e) => (e.s.event || e.line.event) !== 'orce-flow-deploy')) {   // a deployment event, not an ICAM one
            const id = line.correlationId || line.correlation_id || line.requestId || s.correlationId || (line.input && (line.input.correlationId || line.input.correlation_id)); const k = `${s.app} ${s.event || line.event || "?"}${line.path ? " " + line.path : ""}`; kinds[k] = kinds[k] || { n: 0, without: 0 }; kinds[k].n++; if (!id) kinds[k].without++; }
        note(events.length + ' events since ' + new Date(from / 1e6).toISOString());
        for (const [k, v] of Object.entries(kinds).sort()) rec(v.without === 0, k, `${v.n} events, ${v.without} without a correlation ID`);
        const all = Object.keys(kinds).join(' ');
        for (const [name, re] of [['presentation or verification', /iam\.verify|login|presentation|sdjwt/], ['policy decisions', /opa|decision/], ['issuance', /iam\.issue|credential\.issue|issued|issuance/]]) rec(re.test(all), 'events exist for: ' + name);
        if (!events.length) rec(false, 'events found');
    }
};
tests[TEST]().catch((e) => rec(false, 'stopped', (e.text || e.stack || e.message).toString().slice(0, 400))).then(() => {
    fs.writeFileSync(`${E.OUT}/${TEST}.json`, JSON.stringify({ test: TEST, at: started.toISOString(), passed: results.length > 0 && results.every((x) => x.ok), results }, null, 1));
    process.exit(results.length && results.every((x) => x.ok) ? 0 : 1);
});
