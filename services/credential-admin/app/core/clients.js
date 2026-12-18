// SPDX-License-Identifier: Apache-2.0
// The services this app calls:
// - Keycloak's admin API, as this app's service account, to list the members of
//   the administrator's organisation (the group whose attribute org_did is the
//   organisation's DID);
// - the W-Stack issuing plugin (the test issuer's offer API, with its API token),
//   to make a credential offer and learn the status list entry of the issued
//   credential;
// - the W-Stack status list service, to revoke an entry.
'use strict';

class Keycloak {
    // cfg: {baseUrl, realm, clientId, clientSecret, orgAttribute, fetch}
    constructor(cfg) { this.cfg = cfg; this.fetch = cfg.fetch || fetch; this.token = null; this.tokenUntil = 0; }
    get base() { return this.cfg.baseUrl.replace(/\/+$/, ''); }
    async bearer() {
        if (this.token && Date.now() < this.tokenUntil) return this.token;
        const r = await this.fetch(this.base + '/realms/' + encodeURIComponent(this.cfg.realm) + '/protocol/openid-connect/token', {
            method: 'POST', signal: AbortSignal.timeout(10000), headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ grant_type: 'client_credentials', client_id: this.cfg.clientId, client_secret: this.cfg.clientSecret }).toString()
        });
        const t = await r.json().catch(() => ({}));
        if (!r.ok || !t.access_token) throw new Error('Keycloak service account: HTTP ' + r.status);
        this.token = t.access_token;
        this.tokenUntil = Date.now() + Math.max(10, (t.expires_in || 60) - 15) * 1000;
        return this.token;
    }
    async get(path) {
        const r = await this.fetch(this.base + '/admin/realms/' + encodeURIComponent(this.cfg.realm) + path,
            { headers: { authorization: 'Bearer ' + await this.bearer() }, signal: AbortSignal.timeout(10000) });
        if (!r.ok) throw new Error('Keycloak admin API ' + path.split('?')[0] + ': HTTP ' + r.status);
        return r.json();
    }
    // The organisation's group: exactly one top-level group may carry the DID.
    // The groups are listed and matched here: Keycloak's attribute search
    // (q=key:value) is not relied on, since a did:web value holds colons.
    async orgGroup(orgDid) {
        const attr = this.cfg.orgAttribute || 'org_did';
        const groups = await this.get('/groups?briefRepresentation=false&first=0&max=5000');
        const hits = groups.filter((g) => g.attributes && Array.isArray(g.attributes[attr]) && g.attributes[attr].includes(orgDid));
        if (hits.length !== 1) throw new Error(hits.length ? 'several groups carry ' + orgDid : 'no group carries ' + orgDid);
        return hits[0];
    }
    // All of them, page by page: the pick-up check and the "left" label rely on a
    // complete list, so a list that would be cut short is an error instead.
    async members(orgDid) {
        const g = await this.orgGroup(orgDid);
        const PAGE = 500, PAGES = 100;
        const users = [];
        for (let i = 0; ; i++) {
            if (i === PAGES) throw new Error('the group of ' + orgDid + ' has more than ' + PAGE * PAGES + ' members');
            const page = await this.get('/groups/' + encodeURIComponent(g.id) + '/members?briefRepresentation=true&first=' + i * PAGE + '&max=' + PAGE);
            users.push(...page);
            if (page.length < PAGE) break;
        }
        return users.filter((u) => u.enabled !== false).map((u) => ({
            sub: u.id, username: u.username, email: u.email || null, emailVerified: u.emailVerified === true,
            name: [u.firstName, u.lastName].filter(Boolean).join(' ') || null
        }));
    }
}

class Issuer {
    // cfg: {url, token, fetch}
    constructor(cfg) { this.cfg = cfg; this.fetch = cfg.fetch || fetch; }
    async call(method, path, body) {
        const r = await this.fetch(this.cfg.url.replace(/\/+$/, '') + path, {
            method, signal: AbortSignal.timeout(30000), redirect: 'error',
            headers: Object.assign({ authorization: 'Bearer ' + this.cfg.token }, body ? { 'content-type': 'application/json' } : {}),
            body: body ? JSON.stringify(body) : undefined
        });
        const j = await r.json().catch(() => ({}));
        // upstreamStatus, not status: the issuer's answer is never passed on to the browser as the app's own
        if (!r.ok) { const e = new Error('issuer: HTTP ' + r.status + (j.error ? ' ' + String(j.error).slice(0, 160) : '')); e.upstreamStatus = r.status; throw e; }
        return j;
    }
    // {id, offer, qr, configuration, title}
    offer(roles, claims) { return this.call('POST', '/offers', { roles, claims }); }
    // {id, state, status: {statusListUri, index} | null, ...}
    offerState(id) { return this.call('GET', '/offers/' + encodeURIComponent(id)); }
}

class StatusList {
    // cfg: {url, tenant, fetch}: POST {url}/status/{tenant}/{listId}/revoke/{index}
    // (eclipse-xfsc/statuslist-service)
    constructor(cfg) { this.cfg = cfg; this.fetch = cfg.fetch || fetch; }
    async revoke(entry) {
        let r;
        try {
            r = await this.fetch(this.cfg.url.replace(/\/+$/, '') + '/status/' + encodeURIComponent(this.cfg.tenant) + '/' +
                encodeURIComponent(entry.listId) + '/revoke/' + entry.index, { method: 'POST', signal: AbortSignal.timeout(15000), redirect: 'error' });
        } catch (e) {
            throw new Error('status list service: ' + e.message);
        }
        if (r.status !== 200) throw new Error('status list service: HTTP ' + r.status);
        return true;
    }
}

module.exports = { Keycloak, Issuer, StatusList };
