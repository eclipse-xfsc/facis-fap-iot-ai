// SPDX-License-Identifier: Apache-2.0
// 56-resilience.js probe|one|report: see 56-resilience.sh. Prints no presentation or token.
'use strict';
const fs = require('fs'), crypto = require('crypto');
const E = process.env, cfg = JSON.parse(E.CFG), { run } = require(E.FAP_DIR + '/services/dsp-connector/local/flow-run.js');
const envOf = (p) => ({ DSP_PARTICIPANT_VCT: cfg.vct, OCM_STORAGE_URL: cfg.storage || 'http://127.0.0.1:18181', OCM_CRYPTO_URL: cfg.signer || 'http://127.0.0.1:18180', OCM_TENANT: p.tenant, OCM_ACCOUNT: p.tenant, OCM_REGION: 'EU', OCM_COUNTRY: 'DE', OCM_KEY_NAMESPACE: process.env.WSTACK_NAMESPACE || 'ocm-wstack', OCM_KEY_GROUP: p.tenant, OCM_KEY: 'eckey' });
const present = async (from, audience) => { const o = await run('facis-dsp-iam-issue.json', 'dsp-iam-issue-prep', { payload: { providerBaseUrl: audience }, req: { headers: {} } }, envOf(from)); if (!o || !o.vpToken) throw new Error('no presentation'); return o.vpToken; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function http(url, o = {}) {
    const t0 = Date.now(); try { const r = await fetch(url, { ...o, signal: AbortSignal.timeout(o.wait || 20000), redirect: 'manual' }), t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (e) { /* not JSON */ } return { status: r.status, j, t, ms: Date.now() - t0 }; }
    catch (e) { return { status: 0, t: (e.cause && e.cause.code) || e.name, ms: Date.now() - t0 }; }
}
async function negotiate(from, to) {   // the presentation is made here, only the negotiation is timed
    const cid = 'acc-neg-' + crypto.randomUUID(), vp = await present(from, to.url);
    const r = await http(to.url + '/dsp/negotiations', { method: 'POST', wait: 60000, headers: { 'content-type': 'application/json', 'x-correlation-id': cid, authorization: 'Bearer ' + vp }, body: JSON.stringify({ counterparty: from.did, offerId: 'offer:facis:net-grid-hourly:read', purpose: 'analytics' }) });
    const agreement = r.j && (r.j.agreementId || (r.j.agreement && (r.j.agreement['@id'] || r.j.agreement.id))), id = r.j && (r.j.negotiationId || r.j.providerPid || r.j.id);
    return { cid, status: r.status, ms: r.ms, ok: r.status === 200 && !!agreement && /FINALIZED/.test(r.t), agreement, id, code: (r.j && (r.j['dspace:code'] || r.j.code || r.j.error)) || (r.status === 200 ? '' : r.t.slice(0, 80)) };
}
const { a, b } = cfg.participants, line = (o) => fs.appendFileSync(cfg.log, JSON.stringify({ at: Date.now(), ...o }) + '\n');
(async () => {
    const mode = process.argv[2];
    if (mode === 'one') { console.log(JSON.stringify(await negotiate(b, a))); return; }
    if (mode === 'three') {   // negotiation, catalogue and transfer of organisation B at connector A, each with a presentation and an ID of its own
        const agr = process.argv[3], asset = 'dataset:facis:net-grid-hourly', go = async (what, path, body) => { const cid = 'acc-' + what + '-' + crypto.randomUUID(), vp = await present(b, a.url), r = await http(a.url + path, { method: 'POST', wait: 60000, headers: { 'content-type': 'application/json', 'x-correlation-id': cid, authorization: 'Bearer ' + vp }, body: JSON.stringify(body) }); return { what, cid, status: r.status, ms: r.ms, code: (r.j && (r.j['dspace:code'] || r.j.code || r.j.error)) || '', given: r.status >= 200 && r.status < 300, data: /dataset:facis|agr-(?!.*error)|token/.test(r.status < 400 ? r.t : '') }; };
        console.log(JSON.stringify(await Promise.all([go('negotiation', '/dsp/negotiations', { counterparty: b.did, offerId: 'offer:facis:net-grid-hourly:read', purpose: 'analytics' }), go('catalogue', '/dsp/catalogue/request', {}), go('transfer', '/dsp/transfers', { agreementId: agr, assetId: asset, format: 'http-pull' })]))); return;
    }
    if (mode === 'tampered') {   // TC-DCP-001 d: the claims of a valid presentation changed on the way
        const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url'), dec = (x) => JSON.parse(Buffer.from(x, 'base64url')), out = [];
        const cases = { 'a claim of the credential changed': (i, d) => { const [h, p, g] = i.split('.'), c = dec(p); c.exp = (c.exp || 0) + 31536000; return [[h, enc(c), g].join('.'), d]; },
            'a disclosed claim changed': (i, d) => [i, d.map((x, n) => { if (n) return x; const a = dec(x); a[a.length - 1] = 'did:web:another.example'; return enc(a); })],
            'a claim added': (i, d) => [i, [...d, enc([crypto.randomBytes(16).toString('base64url'), 'roles', ['administrator']])]], 'the signature of the issuer changed': (i, d) => { const [h, p, g] = i.split('.'), b = Buffer.from(g, 'base64url'); b[5] ^= 1; return [[h, p, b.toString('base64url')].join('.'), d]; } };
        const send = async (what, vp) => { const cid = 'acc-tampered-' + crypto.randomUUID(), r = await http(a.url + '/dsp/negotiations', { method: 'POST', wait: 60000, headers: { 'content-type': 'application/json', 'x-correlation-id': cid, authorization: 'Bearer ' + vp }, body: JSON.stringify({ counterparty: b.did, offerId: 'offer:facis:net-grid-hourly:read', purpose: 'analytics' }) }); out.push({ what, cid, status: r.status, code: (r.j && (r.j['dspace:code'] || r.j.code || r.j.error)) || '', agreement: /agr-/.test(r.t) }); };
        for (const [what, f] of Object.entries(cases)) { const parts = (await present(b, a.url)).split('~'), kb = parts.pop(), d = parts.slice(1); if (what === 'a disclosed claim changed' && !d.length) { out.push({ what, skipped: true }); continue; } const [i, nd] = f(parts[0], d); await send(what, [i, ...nd, kb].join('~')); }
        await send('unchanged (control)', await present(b, a.url)); console.log(JSON.stringify(out)); return;
    }
    if (mode === 'statuslist') { const sl = JSON.parse(Buffer.from((await present(process.argv[3] === 'a' ? a : b, a.url)).split('~')[0].split('.')[1], 'base64url')).status.status_list; console.log(sl.uri + ' ' + sl.idx); return; }
    if (mode === 'read') { const id = process.argv[3], r = await http(a.url + '/dsp/negotiations/' + id, { headers: { authorization: 'Bearer ' + await present(b, a.url) } }); console.log(JSON.stringify({ status: r.status, final: /FINALIZED/.test(r.t) })); return; }
    if (mode === 'probe') {   // until the file STOP exists: each way about every 2 s, and the pages of the wallet login
        const loop = async (what, f, every) => { while (!fs.existsSync(cfg.stop)) { const t = Date.now(); let r; try { r = await f(); } catch (e) { r = { harness: true, code: e.message }; } line({ what, ok: r.ok, status: r.status, ms: r.ms, code: r.code, cid: r.cid, harness: r.harness }); await sleep(Math.max(0, every - (Date.now() - t))); } };
        const page = (url, any) => async () => { const r = await http(url, { wait: 8000 }); return { ok: r.status === 200 || (any && r.status > 0 && r.status < 500), status: r.status, ms: r.ms, code: r.status ? '' : r.t }; };
        await Promise.all([loop('B->A', () => negotiate(b, a), 2000), loop('A->B', () => negotiate(a, b), 2000), loop('health A', page(a.url + '/api/v1/dsp/health'), 1000), loop('health B', page(b.url + '/api/v1/dsp/health'), 1000),
            loop('wallet login', page(cfg.login + '/guard/login/status?attempt=' + 'a'.repeat(64), true), 2000), loop('PCM Cloud', page(cfg.pcm + '/', true), 2000), loop('Keycloak', page(cfg.kc + '/.well-known/openid-configuration'), 2000)]);
        return;
    }
    // report: per phase (marks), what answered; the pass conditions of the stage
    const rows = fs.readFileSync(cfg.log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)), marks = fs.readFileSync(cfg.marks, 'utf8').trim().split('\n').map((l) => { const i = l.indexOf(' '); return { at: +l.slice(0, i), name: l.slice(i + 1) }; });
    const phase = (r) => { let p = marks[0].name; for (const m of marks) if (r.at - (r.ms || 0) >= m.at) p = m.name; return p; }, out = {}, results = [];
    const rec = (ok, what, detail) => { results.push({ ok, what, detail }); console.log((ok ? 'ok    ' : 'FAIL  ') + what + '  [' + detail + ']'); };
    for (const r of rows) { const p = phase(r), k = out[p] = out[p] || {}, x = k[r.what] = k[r.what] || { n: 0, ok: 0, harness: 0, bad: [], ms: [] }; if (r.harness) { x.harness++; continue; } x.n++; if (r.ok) { x.ok++; x.ms.push(r.ms); } else x.bad.push(`${r.status} ${r.code || ''}`.trim()); }
    const pct = (x, q) => x.ms.length ? x.ms.sort((m, n) => m - n)[Math.min(x.ms.length - 1, Math.ceil(q * x.ms.length) - 1)] : '-';
    for (const [p, k] of Object.entries(out)) for (const [w, x] of Object.entries(k)) console.log(`      ${p.padEnd(26)} ${w.padEnd(13)} ${x.ok}/${x.n} ok, p95 ${pct(x, 0.95)} ms${x.bad.length ? ', failures: ' + [...new Set(x.bad)].join(' | ') : ''}${x.harness ? `, ${x.harness} not sent (test side)` : ''}`);
    const control = ['B->A', 'A->B', 'health A', 'health B'], sum = (ps, ws) => ps.flatMap((p) => ws.map((w) => (out[p] || {})[w]).filter(Boolean)).reduce((s, x) => ({ n: s.n + x.n, ok: s.ok + x.ok, harness: s.harness + x.harness }), { n: 0, ok: 0, harness: 0 });
    for (const [p, w] of cfg.down || []) { const x = (out[p] || {})[w] || { n: 0, ok: 0 }; rec(x.n > 0 && x.ok === 0, `${p}: ${w} really is unavailable (otherwise this proves nothing)`, `${x.ok}/${x.n} answered`); }
    for (const p of cfg.up || []) { const x = sum([p], control); rec(x.n >= 20 && x.ok / x.n >= 0.999 && x.harness === 0, `${p}: the control plane answers`, `${x.ok}/${x.n} calls, ${(100 * x.ok / (x.n || 1)).toFixed(2)} %${x.harness ? `, ${x.harness} could not be sent` : ''}`); }
    for (const p of cfg.gap || []) { const f = rows.filter((r) => ['B->A', 'health A'].includes(r.what) && !r.ok && !r.harness && phase(r) === p), s = f.length ? (Math.max(...f.map((r) => r.at)) - Math.min(...f.map((r) => r.at - r.ms))) / 1000 : 0; console.log(`      ${p}: connector A did not answer for ${s.toFixed(1)} s`); results.push({ note: `${p}: connector A did not answer for ${s.toFixed(1)} s` }); }
    fs.writeFileSync(cfg.result, JSON.stringify({ test: cfg.test, at: new Date(marks[0].at).toISOString(), passed: results.filter((x) => 'ok' in x).every((x) => x.ok), phases: out, results }, null, 1));
    process.exit(results.some((x) => x.ok === false) ? 1 : 0);
})().catch((e) => { console.error('ERROR ' + e.message); process.exit(1); });
