// SPDX-License-Identifier: Apache-2.0
// 45-service-identities.js pick <service DID> | show : reads SD-JWT VCs on stdin.
// pick: the credential of this subject issued last, alone on stdout. show: its claims.
'use strict';
const crypto = require('crypto');
const text = require('fs').readFileSync(0, 'utf8');
const read = (c) => {
    const [jwt, ...ds] = c.split('~');
    const claims = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url'));
    for (const d of ds.filter(Boolean)) { const a = JSON.parse(Buffer.from(d, 'base64url')); if (a.length === 3) claims[a[1]] = a[2]; }
    return claims;
};
const all = [...new Set(text.match(/[\w-]{20,}\.[\w-]{20,}\.[\w-]{20,}~(?:[\w-]+~)*/g) || [])];
if (process.argv[2] === 'pick') {
    const mine = all.map((c) => ({ c, p: read(c) })).filter((x) => x.p.sub === process.argv[3]).sort((a, b) => b.p.iat - a.p.iat);
    if (!mine.length) { console.error('no credential of ' + process.argv[3] + ' among ' + all.length + ': ' + all.map((c) => read(c).sub).join(', ')); process.exit(1); }
    process.stdout.write(mine[0].c);
} else {
    if (!all.length) process.exit(1);
    const p = read(all[0]);
    const key = p.cnf && p.cnf.jwk ? crypto.createHash('sha256').update(p.cnf.jwk.x + p.cnf.jwk.y).digest('hex').slice(0, 12) : 'NONE';
    console.log(JSON.stringify({ sub: p.sub, vct: p.vct, type: p.serviceType, roles: p.roles, purposes: p.purposes, exp: p.exp ? new Date(p.exp * 1000).toISOString() : 'NONE', boundKey: key, status: p.status && p.status.status_list && p.status.status_list.idx }));
}
