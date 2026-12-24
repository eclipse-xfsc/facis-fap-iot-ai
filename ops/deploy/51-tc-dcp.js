// SPDX-License-Identifier: Apache-2.0
// TC-DCP-001, driven by 51-tc-dcp.sh. Presentations are made by the connector's own
// iam.issue flow (services/dsp-connector/local/flow-run.js) with the consumer's tenant
// storage and key; the verifier is always a deployed connector, over public HTTPS.
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const { run } = require(process.env.FAP_DIR + '/services/dsp-connector/local/flow-run.js');
const cfg = JSON.parse(process.env.CFG);
const MODE = process.argv[2];
const P = cfg.participants;
const results = [];
const rec = (ok, id, what, detail) => {
    results.push({ ok, id, what, detail });
    console.log((ok ? 'ok    ' : 'FAIL  ') + id + '  ' + what + (detail ? '  [' + detail + ']' : ''));
};
const envOf = (p) => ({
    DSP_PARTICIPANT_VCT: cfg.vct, OCM_STORAGE_URL: 'http://127.0.0.1:18181', OCM_CRYPTO_URL: 'http://127.0.0.1:18180',
    OCM_TENANT: p.tenant, OCM_ACCOUNT: p.tenant, OCM_REGION: 'EU', OCM_COUNTRY: 'DE',
    OCM_KEY_NAMESPACE: process.env.WSTACK_NAMESPACE || 'ocm-wstack', OCM_KEY_GROUP: p.tenant, OCM_KEY: 'eckey'
});
const present = async (from, audience) => {
    const o = await run('facis-dsp-iam-issue.json', 'dsp-iam-issue-prep', { payload: { providerBaseUrl: audience }, req: { headers: {} } }, envOf(from));
    if (!o || !o.vpToken) throw new Error('no presentation for ' + from.did + ': ' + JSON.stringify(o && o.payload).slice(0, 300));
    return o.vpToken;
};
const call = async (url, opt = {}) => {
    const cid = 'tc-dcp-' + crypto.randomUUID();
    const headers = Object.assign({ 'content-type': 'application/json', 'x-correlation-id': cid }, opt.bearer ? { authorization: 'Bearer ' + opt.bearer } : {});
    const r = await fetch(url, { method: opt.method || 'POST', headers, body: opt.body ? JSON.stringify(opt.body) : undefined, signal: AbortSignal.timeout(130000) });
    const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (e) { /* not JSON */ }
    return { status: r.status, j, t: t.slice(0, 300), cid };
};
const codeOf = (r) => (r.j && (r.j['dspace:code'] || r.j.code || r.j.error)) || r.t.slice(0, 80);
const OFFER = 'offer:facis:net-grid-hourly:read', ASSET = 'dataset:facis:net-grid-hourly';
const negotiate = (from, to, bearer) => call(to.url + '/dsp/negotiations', { bearer, body: { counterparty: from.did, offerId: OFFER, purpose: 'analytics' } });
const refused = (r, code) => r.status >= 400 && r.status < 500 && (!code || codeOf(r) === code);

(async () => {
    if (MODE === 'revoked') {
        const r = await negotiate(P.a, P.b, await present(P.a, P.b.url));
        // since status list service 1.6.0 the signer refuses it first: invalid_signature, confirmed in its log by 51-tc-dcp.sh
        rec(refused(r, 'credential_revoked') || refused(r, 'invalid_signature'), 'revoked', 'revoked credential refused', r.status + ' ' + codeOf(r) + ' cid=' + r.cid);
    } else {
        const old = await present(P.a, P.b.url), t0 = Date.now();
        for (const [c, p] of [[P.a, P.b], [P.b, P.a]]) {
            const tag = c.id + '->' + p.id;
            const vp = await present(c, p.url);
            const n = await negotiate(c, p, vp);
            const negId = n.j && (n.j.negotiationId || n.j.providerPid || n.j.id);
            const agr = n.j && (n.j.agreementId || (n.j.agreement && (n.j.agreement['@id'] || n.j.agreement.id)));
            rec(n.status < 300 && /FINALIZED/.test(JSON.stringify(n.j)), tag + ' negotiate', 'valid presentation accepted, agreement', n.status + ' ' + (n.j && n.j.state || codeOf(n)) + ' ' + negId + ' ' + agr + ' cid=' + n.cid);
            const again = await negotiate(c, p, vp);
            rec(refused(again, 'replay_detected'), tag + ' replay', 'same presentation again refused', again.status + ' ' + codeOf(again));
            if (agr) {
                const tok = fs.readFileSync(c.adminTokenFile, 'utf8').trim();
                const i = await call(c.url + '/dsp/ingest', { bearer: tok, body: { providerBaseUrl: p.url, assetId: ASSET, agreementId: agr, windowFrom: cfg.from, windowTo: cfg.to } });
                // the window holds data: 0 rows means the data was not delivered
                rec(i.status === 202 && i.j && i.j.rowCount > 0, tag + ' transfer', 'deployed consumer presents, provider releases the data', i.status + ' ' + JSON.stringify(i.j || i.t).slice(0, 260));
            }
        }
        let r = await negotiate(P.a, P.b, null);
        rec(refused(r), 'no-vp', 'no presentation refused', r.status + ' ' + codeOf(r));
        r = await negotiate(P.a, P.b, await present(P.a, 'https://someone-else.example'));
        rec(refused(r), 'audience', 'presentation made for another provider refused', r.status + ' ' + codeOf(r));
        const parts = (await present(P.a, P.b.url)).split('~'); const kb = parts.pop().split('.');
        const pl = JSON.parse(Buffer.from(kb[1], 'base64url')); pl.nonce = crypto.randomUUID();
        const input = kb[0] + '.' + Buffer.from(JSON.stringify(pl)).toString('base64url');
        const sig = crypto.sign('sha256', Buffer.from(input), { key: crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
        r = await negotiate(P.a, P.b, parts.join('~') + '~' + input + '.' + sig);
        rec(refused(r), 'stolen', 'credential presented with another key refused', r.status + ' ' + codeOf(r));
        // verifier TTL: 300 s. Only the remainder is waited for.
        const left = 310000 - (Date.now() - t0); console.log('      (waiting ' + Math.round(left / 1000) + ' s for a presentation to expire)');
        await new Promise((f) => setTimeout(f, Math.max(0, left)));
        r = await negotiate(P.a, P.b, old);
        rec(refused(r), 'expired', 'expired presentation refused', r.status + ' ' + codeOf(r) + ' cid=' + r.cid);
    }
    fs.writeFileSync(cfg.out + '/' + MODE + '.json', JSON.stringify(results, null, 1));
    process.exit(results.every((x) => x.ok) ? 0 : 1);
})().catch((e) => { console.error('ERROR ' + e.message); process.exit(1); });
