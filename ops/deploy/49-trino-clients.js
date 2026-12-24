// SPDX-License-Identifier: Apache-2.0
// 49-trino-clients.js [apply]: NiFi's Trino connection pools go through the pod's sidecar
// (http://localhost:8081), without user password. Logs in to NiFi as an administrator with a
// throw-away wallet (as 42-fap-guis.sh test). Prints no token, offer, credential or password.
'use strict';
const fs = require('fs'), { execFileSync } = require('child_process');
const { OFFERS, TOKEN_FILE, WALLET, OUT, LOGIN, NIFI, ORG_DID } = process.env, APPLY = process.argv[2] === 'apply';
const file = `${OUT}/wallet-administrator.json`; fs.rmSync(file, { force: true });
const wallet = (...a) => execFileSync('node', [WALLET, ...a], { env: { ...process.env, WALLET_FILE: file }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const jars = {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function get(url, opt = {}) {
    for (let i = 0; i < 20; i++) {
        const host = new URL(url).hostname, jar = (jars[host] = jars[host] || {});
        const r = await fetch(url, { redirect: 'manual', ...opt, headers: { cookie: Object.entries(jar).map(([k, v]) => k + '=' + v).join('; '), accept: 'text/html,application/json', ...opt.headers } });
        for (const c of r.headers.getSetCookie()) { const [p] = c.split(';'), j = p.indexOf('='); if (/max-age=0(;|$)/i.test(c)) delete jar[p.slice(0, j)]; else jar[p.slice(0, j)] = p.slice(j + 1); }
        if (r.status >= 300 && r.status < 400) { url = new URL(r.headers.get('location'), url).href; continue; }
        return { status: r.status, text: await r.text(), url };
    }
    throw new Error('too many redirects');
}
async function api(path, body) {
    const token = (jars[new URL(NIFI).hostname] || {})['__Secure-Request-Token'];
    const r = await get(NIFI + '/nifi-api' + path, body ? { method: 'PUT', body: JSON.stringify(body), headers: { 'content-type': 'application/json', 'request-token': token || '' } } : {});
    if (r.status !== 200) throw new Error(`NiFi ${body ? 'PUT' : 'GET'} ${path}: HTTP ${r.status} ${r.text.slice(0, 200)}`);
    return JSON.parse(r.text);
}
const poll = async (what, f, s = 90) => { for (const end = Date.now() + s * 1000; Date.now() < end; await sleep(1000)) if (await f()) return; throw new Error('timeout: ' + what); };
(async () => {
    const o = await (await fetch(OFFERS, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + fs.readFileSync(TOKEN_FILE, 'utf8').trim() },
        body: JSON.stringify({ roles: ['administrator'], claims: { name: 'Kit administrator', email: 'administrator@example.org', org_did: ORG_DID, purposes: ['operations'] } }) })).json();
    wallet('receive', o.offer);
    const page = await get(NIFI + '/nifi-api/oauth2/authorization/consumer');
    const link = /openid4vp:\/\/[^"]+/.exec(page.text)[0];
    const attempt = (/attempt["'=:\s]+([A-Za-z0-9_-]{16,})/.exec(page.text) || /\bid\s*=\s*["']([A-Za-z0-9_-]{16,})["']/.exec(page.text))[1];
    wallet('present', link.replace(/&amp;/g, '&'));
    let s; await poll('login', async () => { s = await (await fetch(`${LOGIN}/guard/login/status?attempt=${attempt}`)).json(); return s.state === 'done' || s.state === 'refused'; });
    if (s.state !== 'done') throw new Error('login refused');
    await get(s.redirect_to);
    await poll('NiFi ready', async () => (await get(NIFI + '/nifi-api/flow/current-user')).status === 200);
    const all = (await api('/flow/process-groups/root/controller-services?includeAncestorGroups=true&includeDescendantGroups=true')).controllerServices;
    const inv = await api('/flow/search-results?q=trino').catch(() => null);
    const find = (c, re) => Object.keys(c.properties).find((k) => re.test(k));
    const pools = all.filter((x) => Object.values(x.component.properties || {}).some((v) => /jdbc:trino/.test(v || '')));
    console.log(`${all.length} controller services, ${pools.length} Trino pool(s)`);
    for (const p of pools) {
        const c = p.component, url = find(c, /connection.url/i), user = find(c, /^(database user|db-?user)$/i), pass = find(c, /^(password|db-?password)$/i);
        if (!user || !pass) throw new Error('user or password property not found: ' + Object.keys(c.properties).join(', '));
        console.log(`${c.name} (${c.id}) ${c.state} ${c.properties[url]} user=${c.properties[user]} password=${c.properties[pass] ? 'set' : 'none'} dynamic=${Object.keys(c.properties).filter((k) => c.descriptors[k] && c.descriptors[k].dynamic).join() || '-'}`);
        if (!APPLY) continue;
        const refs = async () => (await api(`/controller-services/${c.id}/references`)).controllerServiceReferencingComponents;
        const running = (await refs()).filter((r) => r.component.referenceType === 'Processor' && r.component.state === 'RUNNING');
        console.log('processors running: ' + running.map((r) => r.component.name).join(', '));
        const turn = async (ids, state) => { for (const id of ids) { const x = await api('/processors/' + id); if (x.component.state !== state) await api(`/processors/${id}/run-status`, { revision: x.revision, state }); } };
        const run = async (state) => { const x = await api('/controller-services/' + c.id); if (x.component.state !== state) await api(`/controller-services/${c.id}/run-status`, { revision: x.revision, state });
            await poll('pool ' + state, async () => (await api('/controller-services/' + c.id)).component.state === state); };
        await turn(running.map((r) => r.id), 'STOPPED');
        try {
            await poll('processors stopped', async () => (await refs()).every((r) => !r.component.activeThreadCount && r.component.state !== 'RUNNING'));
            await run('DISABLED');
            const x = await api('/controller-services/' + c.id);
            const [, path = '', query = ''] = /jdbc:trino:\/\/[^/?]+(\/[^?]*)?(?:\?(.*))?/.exec(c.properties[url]);
            const keep = query.split('&').filter((q) => q && !/^(SSL|accessToken|password|user)/i.test(q)).join('&');
            const props = { [url]: 'jdbc:trino://localhost:8081' + path + (keep ? '?' + keep : ''), [user]: 'nifi', [pass]: null };
            for (const k of Object.keys(c.properties)) if (c.descriptors[k] && c.descriptors[k].dynamic && /^(SSL|accessToken|password)/i.test(k)) props[k] = null;
            await api('/controller-services/' + c.id, { revision: x.revision, component: { id: c.id, properties: props } });
        } finally {
            await run('ENABLED');
            await turn(running.map((r) => r.id), 'RUNNING');
        }
        const y = (await api('/controller-services/' + c.id)).component;
        console.log(`ok    ${y.name}: ${y.state} ${y.validationStatus} ${y.properties[url]} password=${y.properties[pass] ? 'set' : 'none'}, ${running.length} processor(s) restarted`);
    }
    // anything else that names Trino, for a person to look at
    if (inv) console.log('processors that mention trino: ' + (inv.searchResultsDTO.processorResults || []).map((r) => r.name).join(', '));
})().then(() => fs.rmSync(file, { force: true }), (e) => { fs.rmSync(file, { force: true }); console.error('ERROR ' + e.message); process.exit(1); });
