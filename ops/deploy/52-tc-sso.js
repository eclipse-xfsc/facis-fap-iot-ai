// SPDX-License-Identifier: Apache-2.0
// 52-tc-sso.js ROLE: see 52-tc-sso.sh. Prints no token, offer or credential.
'use strict';
const fs = require('fs'), crypto = require('crypto'), { execFileSync } = require('child_process');
const role = process.argv[2], { OFFERS, TOKEN_FILE, WALLET, OUT, LOGIN, KC, APP, ORG_DID } = process.env;
const file = `${OUT}/wallet-${role}.json`; fs.rmSync(file, { force: true });
const wallet = (...a) => execFileSync('node', [WALLET, ...a], { env: { ...process.env, WALLET_FILE: file }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const ok = (n, d) => console.log(`ok    ${role} ${n}  ${d}`);
const jars = {};   // cookies per host, as a browser
async function go(url) {   // follows redirects with cookies, stops at the application's callback
    for (let i = 0; i < 12; i++) {
        if (url.startsWith(APP + '/orce/aiInsight/')) return { callback: new URL(url) };
        const host = new URL(url).host, jar = (jars[host] = jars[host] || {});
        const r = await fetch(url, { redirect: 'manual', headers: { cookie: Object.entries(jar).map(([k, v]) => k + '=' + v).join('; ') } });
        for (const c of r.headers.getSetCookie()) { const [p] = c.split(';'); const i = p.indexOf('='); jar[p.slice(0, i)] = p.slice(i + 1); }
        if (r.status >= 300 && r.status < 400) { url = new URL(r.headers.get('location'), url).href; continue; }
        return { status: r.status, text: await r.text(), url };
    }
    throw new Error('too many redirects');
}
(async () => {
    const receive = async () => {   // a new wallet with a new credential; returns its status list entry
        fs.rmSync(file, { force: true });
    const o = await fetch(OFFERS, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + fs.readFileSync(TOKEN_FILE, 'utf8').trim() },
            body: JSON.stringify({ roles: [role], claims: { name: 'Rehearsal ' + role, email: role + '@example.org', org_did: ORG_DID, purposes: ['analytics', 'ai_insight', 'operations'] } }) });
        const offer = await o.json(); if (!offer.offer) throw new Error('no offer: ' + o.status + ' ' + (offer.error || ''));
        const got = JSON.parse(wallet('receive', offer.offer));
        const c = (fs.readFileSync(file, 'utf8').match(/eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+/g) || []).map((x) => JSON.parse(Buffer.from(x.split('.')[1], 'base64url'))).find((x) => x.status && x.status.status_list);
        if (!c) throw new Error('no status list entry in the credential');
        return { got, list: c.status.status_list.uri.split('/').pop(), idx: c.status.status_list.idx };
    };
    let cred = await receive();
    // revocation: entry 3 of a byte, whose neighbour 4 is the one a mirrored bit order refuses
    for (let n = 0; process.env.REVOKE === '1' && cred.idx % 8 !== 3 && n < 8; n++) cred = await receive();
    ok('receive', `${cred.got.received} (${cred.got.format}), status list ${cred.list} entry ${cred.idx}`);
    const login = async (mayFail) => {
    const verifier = crypto.randomBytes(32).toString('base64url'), redirect = APP + '/orce/aiInsight/';
    const q = new URLSearchParams({ client_id: 'facis-ai-insight-ui', redirect_uri: redirect, response_type: 'code', scope: 'openid', state: crypto.randomUUID(), nonce: crypto.randomUUID(),
        code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
    const page = await go(KC + '/protocol/openid-connect/auth?' + q);
    const link = (/openid4vp:\/\/[^"]+/.exec(page.text || '') || [])[0]; if (!link) throw new Error('no login request on the page: ' + page.status);
    const attempt = (/attempt["'=:\s]+([A-Za-z0-9_-]{16,})/.exec(page.text) || /\bid\s*=\s*["']([A-Za-z0-9_-]{16,})["']/.exec(page.text) || [])[1];
    if (!attempt) throw new Error('no attempt id on the login page');
    try { ok('present', wallet('present', link.replace(/&amp;/g, '&')).replace(/,"holder":"[^"]*"/, '')); }
    catch (e) { if (!mayFail) throw e; return { refused: ((e.stdout || '') + (e.stderr || '')).toString().trim().slice(-300), state: (await (await fetch(`${LOGIN}/guard/login/status?attempt=${attempt}`)).json()).state }; }
    let s; const end = Date.now() + 60000;
    do { s = await (await fetch(`${LOGIN}/guard/login/status?attempt=${attempt}`)).json(); if (s.state === 'done' || s.state === 'refused' || s.state === 'error') break; await new Promise((r) => setTimeout(r, 1000)); } while (Date.now() < end);
    return { s, verifier, redirect };
    };
    const { s, verifier, redirect } = await login(false);
    if (role === 'operator') {   // not an AI Insight role (vocabulary ai_insight.allowed_roles)
        const end = s.state === 'done' ? await go(s.redirect_to) : null, said = end && !end.callback && /role does not give access/.test(end.text || '');
        if (s.state !== 'refused' && !said) throw new Error('an operator must be refused, got ' + s.state);
        return ok('login', 'refused by ' + (said ? 'the realm: the role gives no access to this application' : 'the guard'));
    }
    if (s.state !== 'done') throw new Error('login ' + s.state + ': ' + (s.message || ''));
    const cb = (await go(s.redirect_to)).callback; if (!cb || !cb.searchParams.get('code')) throw new Error('no code: ' + (cb && cb.searchParams.get('error_description')));
    const t = await (await fetch(KC + '/protocol/openid-connect/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code: cb.searchParams.get('code'), redirect_uri: redirect, client_id: 'facis-ai-insight-ui', code_verifier: verifier }) })).json();
    if (!t.access_token) throw new Error('no token: ' + t.error);
    const c = JSON.parse(Buffer.from(t.access_token.split('.')[1], 'base64url'));
    ok('login', JSON.stringify({ iss: c.iss, aud: c.aud, roles: c.roles || (c.ext && c.ext.roles), org_did: c.org_did || (c.ext && c.ext.org_did) }));
    const call = async (name, url) => { const r = await fetch(APP + url, { headers: { authorization: 'Bearer ' + t.access_token } }); const x = await r.text(); let d = x.slice(0, 220);
        try { const rows = JSON.parse(x).rows; if (rows) { const h = rows.map((y) => String(y.hour || '')).sort(); d = `${rows.length} rows, columns ${Object.keys(rows[0] || {}).join(',')}, from ${h[0]} to ${h[h.length - 1]}`; } } catch (e) { /* not JSON */ }
        console.log(`      ${role} ${name}  HTTP ${r.status}  ${d}`); };
    await call('AI Insight', '/api/v1/insights/latest');
    if (process.env.REVOKE === '1') {
        const { list, idx } = cred;
        let r; for (let i = 0; i < 20; i++) { try { r = await fetch(`${process.env.STATUS_API}/v1/tenants/${process.env.STATUS_TENANT}/status/${list}/revoke/${idx}`, { method: 'POST' }); break; } catch (e) { await new Promise((x) => setTimeout(x, 500)); } }
        if (r && r.status === 404) r = await fetch(`${process.env.STATUS_API}/status/${process.env.STATUS_TENANT}/${list}/revoke/${idx}`, { method: 'POST' });
        if (!r || !r.ok) throw new Error('revocation: ' + (r ? r.status + ' ' + (await r.text()).slice(0, 200) : 'no answer'));
        ok('revoke', `list ${list}, index ${idx}`);
        const fresh = () => { for (const k of Object.keys(jars)) delete jars[k]; };   // a new browser: no remembered login
        fresh(); const again = await login(true);
        if (again.refused) ok('login after revocation', `refused by the W-Stack verifier (login page: ${again.state})  ${again.refused}`);
        else if (again.s.state === 'refused') ok('login after revocation', 'refused by the guard: ' + (again.s.message || ''));
        else throw new Error('login after revocation: ' + again.s.state);
        cred = await receive(); fresh();
        const next = await login(true);
        if (next.refused || next.s.state !== 'done') throw new Error(`the valid neighbour, entry ${cred.idx}, is refused: ${next.refused || next.s.state}`);
        return ok('neighbour', `a new credential, entry ${cred.idx}, logs in`);
    }
// the data link a DSP transfer hands out, signed here with connector A's own secret as its
    // data flow does (facis-dsp-data.json): the gateway needs it on top of the person's token
    const asset = '/api/data/dataset:facis:net-grid-hourly', enc = encodeURIComponent;
    const signed = (from, to, agreement, signedRole) => { const exp = new Date(Date.now() + 300000).toISOString();
        const m = ['GET:' + asset, from, to, exp, enc(agreement), enc(signedRole)].join(':');
        return asset.replace('/api/data', '/lakehouse/data') + '?' + new URLSearchParams({ from, to, expiresAt: exp, agreementId: agreement, roles: signedRole,
            token: crypto.createHmac('sha256', fs.readFileSync(process.env.HMAC_FILE, 'utf8').trim()).update(m).digest('hex') }); };
    await call('lakehouse, no link', asset.replace('/api/data', '/lakehouse/data'));
    for (const [a, b] of [['2026-06-01', '2026-06-02'], ['2026-11-01', '2026-11-02']])
        await call('lakehouse ' + a, signed(a + 'T00:00:00Z', b + 'T00:00:00Z', process.env.AGREEMENT, 'data_consumer'));
})().catch((e) => { console.log(`FAIL  ${role}  ${(e.stderr || e.message).toString().trim().slice(0, 500)}`); process.exit(1); });
