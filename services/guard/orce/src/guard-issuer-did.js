// SPDX-License-Identifier: Apache-2.0
// The status list arrived: keeps it, and fetches the DID document of the
// credential's issuer, whose key must have signed the list. The issuer comes
// from the presented credential, so its DID document is fetched from an allowed
// origin only (GUARD_ISSUER_DID_ORIGINS, by default the status list origins).
// The scheme is the allowed origin's: https, or http in development mode.
// libs: url. Outputs: 1 = DID document fetch, 2 = refusal.
const cfg = global.get('guardConfig');
const g = msg._guard || {};
const refuse = (reason, counts) => {
    g.refusal = { reason, countsAsFailure: counts !== false };
    return [null, msg];
};
if (!cfg || !cfg.ok || !g.credential) return refuse('configuration or attempt missing', false);
if (msg.statusCode !== 200) return refuse('credential status list unavailable', false);
const body = Buffer.isBuffer(msg.payload) ? msg.payload.toString('utf8') : msg.payload;
if (typeof body !== 'string' || body.trim().split('.').length !== 3) return refuse('credential status list is not signed', false);
g.statusJwt = body.trim();

const did = String(g.credential.issuer || '');
let segs = null;
try { segs = did.startsWith('did:web:') ? did.slice('did:web:'.length).split(':').map(decodeURIComponent) : null; } catch (e) { segs = null; }
if (!segs || !segs[0] || segs.some((s) => !s || /[\/?#@\\]/.test(s) || s === '.' || s === '..')) return refuse('credential issuer is not a did:web');
const host = segs.shift().toLowerCase();
const base = cfg.issuerDidOrigins.find((o) => new url.URL(o).host === host);
if (!base) return refuse('credential issuer origin not allowed');
msg.method = 'GET';
msg.url = base + '/' + (segs.length ? segs.map(encodeURIComponent).join('/') + '/did.json' : '.well-known/did.json');
msg.headers = { accept: 'application/did+json, application/json' };
msg.payload = '';
return [msg, null];
