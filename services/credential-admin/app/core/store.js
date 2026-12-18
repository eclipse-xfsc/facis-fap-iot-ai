// SPDX-License-Identifier: Apache-2.0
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
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');

// The correlation id of what is being done: one per HTTP request or background run
// (server.js). What happens to a credential later keeps the id of its offer (service.js).
const correlation = new AsyncLocalStorage();
const correlate = (fn) => correlation.run(crypto.randomUUID(), fn);
const correlationId = () => correlation.getStore() || crypto.randomUUID();

// The history is capped per organisation, so that one organisation's records
// never push out another's; the overall cap only bounds the file.
const HISTORY_PER_ORG = 2000;
const HISTORY_MAX = 50000;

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
        const e = Object.assign({ at: new Date().toISOString(), correlationId: correlationId() }, event);
        const h = this.data.history;
        h.unshift(e);
        let n = 0;
        for (let i = 0; i < h.length; i++) {
            if (h[i].orgDid !== e.orgDid) continue;
            if (++n > HISTORY_PER_ORG) { h.splice(i, 1); break; }   // the oldest of this organisation
        }
        if (h.length > HISTORY_MAX) h.length = HISTORY_MAX;
        console.log(JSON.stringify(Object.assign({ event: 'credential-admin.' + e.action }, e)));
        return e;
    }
    historyOf(orgDid, limit) { return this.data.history.filter((e) => e.orgDid === orgDid).slice(0, limit || 200); }
}

module.exports = { Store, HISTORY_PER_ORG, correlate, correlationId };
