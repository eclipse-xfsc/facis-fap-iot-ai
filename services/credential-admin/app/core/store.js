// The app's records: one JSON file on a persistent volume, written atomically
// (temporary file, then rename). Enough for one replica and a few thousand
// people; a database would replace it for more.
//
// Shape: { grants: { "<orgDid> <sub>": grant }, history: [event, ...] }
//   grant: { orgDid, sub, name, email, roles, purposes, validUntil, grantedBy,
//            grantedAt, withdrawn, credentials: [credential, ...] }
//   credential: { offerId, state: offered|issued|failed|expired|revoked,
//                 created, issuedAt, status: {statusListUri, index},
//                 revokedAt, revokeError }
'use strict';
const fs = require('fs');
const path = require('path');

const HISTORY_MAX = 5000;

class Store {
    constructor(file) {
        this.file = file;
        this.data = { grants: {}, history: [] };
        if (file && fs.existsSync(file)) {
            const d = JSON.parse(fs.readFileSync(file, 'utf8'));
            this.data = { grants: d.grants || {}, history: d.history || [] };
        }
    }
    save() {
        if (!this.file) return;
        const tmp = path.join(path.dirname(this.file), '.' + path.basename(this.file) + '.' + process.pid + '.tmp');
        fs.writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
        fs.renameSync(tmp, this.file);
    }
    static key(orgDid, sub) { return orgDid + ' ' + sub; }
    grant(orgDid, sub) { return this.data.grants[Store.key(orgDid, sub)] || null; }
    grantsOf(orgDid) { return Object.values(this.data.grants).filter((g) => g.orgDid === orgDid); }
    allGrants() { return Object.values(this.data.grants); }
    putGrant(g) { this.data.grants[Store.key(g.orgDid, g.sub)] = g; }
    // An audit record. Never holds offers, codes, credentials or tokens.
    record(event) {
        const e = Object.assign({ at: new Date().toISOString() }, event);
        this.data.history.unshift(e);
        if (this.data.history.length > HISTORY_MAX) this.data.history.length = HISTORY_MAX;
        console.log(JSON.stringify(Object.assign({ event: 'credential-admin.' + e.action }, e)));
        return e;
    }
    historyOf(orgDid, limit) { return this.data.history.filter((e) => e.orgDid === orgDid).slice(0, limit || 200); }
}

module.exports = { Store };
