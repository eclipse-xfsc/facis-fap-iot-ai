// SPDX-License-Identifier: Apache-2.0
// 42-fap-guis.js ROLE: see 42-fap-guis.sh test. Prints no token, offer or credential.
'use strict';
const fs = require('fs'), { execFileSync } = require('child_process');
const role = process.argv[2], { OFFERS, TOKEN_FILE, WALLET, OUT, LOGIN, NIFI, SUPERSET, ORG_DID } = process.env;
const file = `${OUT}/wallet-${role}.json`; fs.rmSync(file, { force: true });
const wallet = (...a) => execFileSync('node', [WALLET, ...a], { env: { ...process.env, WALLET_FILE: file }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const ok = (n, d) => console.log(`ok    ${role} ${n}  ${d}`);
const expected = { nifi: { administrator: true }, superset: { administrator: 'Admin', data_engineer: 'Alpha', data_scientist: 'Alpha', data_analyst: 'Gamma', operator: 'FACIS Operator' } };
let jars = {};
async function get(url) {   // follows redirects, with cookies per host as a browser
    for (let i = 0; i < 20; i++) {
        const host = new URL(url).hostname, jar = (jars[host] = jars[host] || {});
        const r = await fetch(url, { redirect: 'manual', headers: { cookie: Object.entries(jar).map(([k, v]) => k + '=' + v).join('; '), accept: 'text/html,application/json' } });
        for (const c of r.headers.getSetCookie()) { const [p] = c.split(';'), j = p.indexOf('='); if (/max-age=0(;|$)/i.test(c)) delete jar[p.slice(0, j)]; else jar[p.slice(0, j)] = p.slice(j + 1); }
        if (r.status >= 300 && r.status < 400) { url = new URL(r.headers.get('location'), url).href; continue; }
        return { status: r.status, text: await r.text(), url };
    }
    throw new Error('too many redirects at ' + url.split('?')[0]);
}
async function login(start) {   // 'refused', or the application's page; says if the wallet was asked
    const page = await get(start);
    const link = (/openid4vp:\/\/[^"]+/.exec(page.text) || [])[0];
    if (!link) return { page, asked: false, refused: (/Your (role|organisation) does not[^.]*\./.exec(page.text.replace(/<[^>]*>/g, ' ')) || [])[0] || (page.url.startsWith(LOGIN) && page.text) };
    const attempt = (/attempt["'=:\s]+([A-Za-z0-9_-]{16,})/.exec(page.text) || /\bid\s*=\s*["']([A-Za-z0-9_-]{16,})["']/.exec(page.text) || [])[1];
    wallet('present', link.replace(/&amp;/g, '&'));
    let s; const end = Date.now() + 60000;
    do { s = await (await fetch(`${LOGIN}/guard/login/status?attempt=${attempt}`)).json(); if (['done', 'refused', 'error'].includes(s.state)) break; await new Promise((r) => setTimeout(r, 500)); } while (Date.now() < end);
    if (s.state === 'refused') return { asked: true, refused: s.message || 'refused' };
    if (s.state !== 'done') throw new Error('login ' + s.state);
    const last = await get(s.redirect_to), no = /Your (role|organisation) does not[^.]*\./.exec(last.text.replace(/<[^>]*>/g, ' '));
    return no ? { asked: true, refused: no[0] } : { asked: true, page: last };
}
const apps = {
    superset: async () => {
        const l = await login(SUPERSET + '/login/facis-guard'), want = expected.superset[role];
        if (l.refused) { if (want) throw new Error('Superset refused: ' + String(l.refused).slice(0, 200)); return ok('superset', 'refused, as the policy requires'); }
        const r = await get(SUPERSET + '/api/v1/me/roles/'); if (r.status !== 200) throw new Error(`Superset: not logged in (HTTP ${r.status}, page ${l.page.url.split('?')[0]})`);
        const me = JSON.parse(r.text).result, roles = Object.keys(me.roles);
        if (roles.join() !== want) throw new Error(`Superset roles ${roles}, expected ${want}`);
        ok('superset', `logged in as ${me.username}, role ${roles}`);
        const d = JSON.parse((await get(SUPERSET + '/api/v1/dataset/?q=(page_size:100)')).text).result.map((x) => x.schema + '.' + x.table_name).sort();
        if (role === 'operator' && d.join() !== 'gold.anomaly_candidates,gold.streetlight_zone_hourly') throw new Error('Superset: the operator sees the datasets ' + d);
        ok('superset datasets', d.length ? d.join(', ') : 'none');
    },
    nifi: async (name) => {
        const l = await login(NIFI + '/nifi-api/oauth2/authorization/consumer'), want = expected.nifi[role];
        let r = await get(NIFI + '/nifi-api/flow/current-user');
        for (const end = Date.now() + 120000; r.status === 409 && Date.now() < end;) { await new Promise((x) => setTimeout(x, 2000)); r = await get(NIFI + '/nifi-api/flow/current-user'); }   // starting
        if (!want) { if (r.status === 200 && !JSON.parse(r.text).anonymous) throw new Error('NiFi admitted ' + role); if (!l.refused) throw new Error('NiFi: no refusal shown, HTTP ' + (l.page && l.page.status)); return ok(name, `refused (then HTTP ${r.status})`); }
        if (l.refused || r.status !== 200) throw new Error(`NiFi: HTTP ${r.status} ${String(l.refused || l.page.url.split('?')[0]).slice(0, 200)}`);
        const me = JSON.parse(r.text);
        ok(name, `logged in, wallet ${l.asked ? 'asked' : 'not asked again'}, identity ${me.identity.slice(0, 16)}…, may edit: ${me.controllerPermissions.canWrite}`);
    }
};
(async () => {
    const o = await fetch(OFFERS, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + fs.readFileSync(TOKEN_FILE, 'utf8').trim() },
        body: JSON.stringify({ roles: [role], claims: { name: 'Rehearsal ' + role, email: role + '@example.org', org_did: ORG_DID, purposes: ['analytics', 'operations'] } }) });
    const offer = await o.json(); if (!offer.offer) throw new Error('no offer: ' + o.status);
    wallet('receive', offer.offer);
    const errors = [], step = (p) => p.catch((e) => errors.push(e.message));
    await step(apps.superset()); await step(apps.nifi('nifi, same browser'));   // a remembered login must not open NiFi to other roles
    jars = {}; await step(apps.nifi('nifi, new browser'));
    if (errors.length) throw new Error(errors.join(' | '));
})().catch((e) => { console.log(`FAIL  ${role}  ${(e.stderr || e.message).toString().trim().slice(0, 700)}`); process.exit(1); });
