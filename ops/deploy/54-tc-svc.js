// SPDX-License-Identifier: Apache-2.0
// 54-tc-svc.js: TC-SVC-001, runs in a pod with the identity of AI Insight. Prints no token.
'use strict';
const fs = require('fs'), crypto = require('crypto');
const E = process.env, B = E.FACIS_SERVICE_BAO_ADDR + '/v1/', CA = '/ca/ca.crt';
const read = (f) => fs.readFileSync(f, 'utf8').trim(), b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
let bad = 0;
const rec = (ok, what, detail) => { if (!ok) bad++; console.log(`${ok ? 'ok   ' : 'FAIL '} ${what}  [${detail}]`); };
const post = async (u, body, headers = {}) => { const r = await fetch(u, { method: 'POST', body, headers }); return { status: r.status, j: await r.json().catch(() => ({})) }; };
const login = (role = E.FACIS_SERVICE_BAO_ROLE, jwt = read(E.FACIS_SERVICE_K8S_TOKEN_FILE)) => post(B + 'auth/kubernetes/login', JSON.stringify({ role, jwt }));
const [, mount, key] = /^(.*)\/([^/]+)$/.exec(E.FACIS_SERVICE_KEY);
async function sign(input, k = mount + '/sign/' + key) {
    const s = (await login()).j.auth.client_token;
    return post(B + k + '/sha2-256', JSON.stringify({ input: Buffer.from(input).toString('base64'), marshaling_algorithm: 'jws' }), { 'x-vault-token': s });
}
async function present(cred, over = {}) {
    const i = b64({ alg: 'ES256', typ: 'kb+jwt' }) + '.' + b64({ aud: E.FACIS_SERVICE_TOKEN_URL, iat: Math.floor(Date.now() / 1000), nonce: crypto.randomUUID(), sd_hash: crypto.createHash('sha256').update(cred).digest('base64url'), ...over });
    return cred + i + '.' + (await sign(i)).j.data.signature.split(':').pop();
}
const exchange = (subject_token, audience = 'facis-lakehouse') => post(E.FACIS_SERVICE_TOKEN_URL, new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
    subject_token_type: 'urn:facis:token-type:sd-jwt-vc-presentation', subject_token, audience }));
const say = (r) => `HTTP ${r.status} ${r.j.error || ''} ${r.j.error_description || ''}`.trim();
// Trino over TLS checked against the platform's CA
const trino = (sql, user, auth) => new Promise((res, rej) => {
    const https = require('https'), ca = read(CA), h = { 'x-trino-user': user, ...(auth ? { authorization: auth } : {}) }, rows = [];
    const go = (m, u, b) => https.request(u, { method: m, ca, headers: h }, (a) => { let d = ''; a.on('data', (c) => { d += c; }); a.on('end', () => {
        if (a.statusCode !== 200) return res({ status: a.statusCode });
        const j = JSON.parse(d); rows.push(...(j.data || [])); if (j.error) return res({ status: 200, error: j.error.message }); if (j.nextUri) go('GET', j.nextUri); else res({ status: 200, rows }); }); }).on('error', rej).end(b);
    go('POST', E.TRINO + '/v1/statement', sql);
});
(async () => {
    const cred = read(E.FACIS_SERVICE_CREDENTIAL_FILE), vp = await present(cred), t = await exchange(vp);
    if (t.status !== 200) { rec(false, 'the service gets a token with its FapServiceCredential', say(t)); process.exit(1); }
    const c = JSON.parse(Buffer.from(t.j.access_token.split('.')[1], 'base64url')), did = c.azp, me = 'Bearer ' + t.j.access_token;
    rec(did.endsWith(':services:ai-insight') && c.exp - c.iat <= 310, 'the service gets a token with its FapServiceCredential, no secret', `${did}, roles ${c.roles}, purpose ${c.purpose}, ${c.exp - c.iat} s`);
    rec(c.iss === E.KC, 'the token is made by Keycloak', c.iss);
    // the service's account in Keycloak opens for nobody but the guard
    const kc = (form) => post(E.KC + '/protocol/openid-connect/token', new URLSearchParams({ grant_type: 'client_credentials', client_id: did, ...form }));
    const as = b64({ alg: 'ES256', typ: 'JWT' }) + '.' + b64({ iss: did, sub: did, aud: E.KC, jti: crypto.randomUUID(), iat: c.iat, exp: c.iat + 60 }), sg = (await sign(as)).j.data.signature.split(':').pop();
    const direct = await kc({ client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer', client_assertion: as + '.' + sg });
    rec(direct.status >= 400 && !direct.j.access_token, "Keycloak directly, with the service's own key: refused", say(direct));
    const bare = await kc({ client_secret: 'x' }); rec(bare.status >= 400, 'Keycloak directly, with a secret: refused', say(bare));
    const q = await trino('SELECT count(*) FROM "fap-iotai-stackable".gold.net_grid_hourly', c.lakehouse_user, me);
    rec(q.status === 200 && q.rows && q.rows[0][0] > 0, 'Trino accepts it', `${q.rows ? q.rows[0][0] + ' rows' : JSON.stringify(q)}`);
    const si = await trino('SELECT count(*) FROM "fap-iotai-stackable".silver.traffic', c.lakehouse_user, me); rec(/denied|not exist/i.test(si.error || ''), 'Trino, a layer this service is not registered for (silver): refused', (si.error || JSON.stringify(si.rows)).slice(0, 160));
    const im = await trino('SELECT 1', 'admin', me); rec(/cannot impersonate/.test(im.error || ''), 'the service cannot act as another user', im.error || 'HTTP ' + im.status);
    const an = await trino('SELECT 1', c.lakehouse_user); rec(an.status === 401, 'without a token: refused by Trino', 'HTTP ' + an.status);
    const re = await exchange(vp); rec(re.status === 401 || re.status === 400, 'the same presentation a second time: refused', say(re));
    const cut = await exchange(cred); rec(cut.status >= 400 && cut.status < 500, 'the credential alone, without its key: refused', say(cut));
    const forged = vp.slice(0, -6) + 'AAAAAA'; const fo = await exchange(forged); rec(fo.status >= 400 && fo.status < 500, 'signed with another key: refused', say(fo));
    const wa = await exchange(await present(cred, { aud: 'https://other.example/token' })); rec(wa.status >= 400 && wa.status < 500, 'presentation made for another recipient: refused', say(wa));
    const au = await exchange(await present(cred), 'facis-ai-insight'); rec(au.status === 400, 'token for another audience: refused', say(au));
    const ro = await login('org-a-svc-dsp-connector'); rec(ro.status >= 400, 'OpenBao: the role of another service: refused', 'HTTP ' + ro.status);
    const ok2 = await sign('x', mount + '/sign/eckey'); rec(ok2.status === 403, "OpenBao: signing with the organisation's key: refused", 'HTTP ' + ok2.status);
    if (E.OLD_CREDENTIAL) { const old = await exchange(await present(read(E.OLD_CREDENTIAL))); rec(old.status >= 400 && old.status < 500, 'a revoked credential: refused', say(old)); }
    process.exit(bad ? 1 : 0);
})().catch((e) => { console.log('FAIL  ' + e.message); process.exit(1); });
