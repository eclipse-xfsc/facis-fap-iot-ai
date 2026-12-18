// SPDX-License-Identifier: Apache-2.0
// What the app does, apart from HTTP: grants, offers, revocations, audit.
// Every operation takes the signed-in principal (core/policy.js principalOf) and
// stays inside the principal's organisation.
'use strict';
const P = require('./policy');
const { correlationId } = require('./store');

const OFFER_TTL_MS = 3600000;          // the issuer keeps an offer for an hour
const FOLLOW_MS = 2 * 3600000;         // an offer is followed at the issuer for two hours at most
const OPEN_OFFERS_MAX = 3;             // offers not yet redeemed, per person

class Forbidden extends Error { constructor(m) { super(m); this.status = 403; } }
class Invalid extends Error { constructor(m) { super(m); this.status = 422; } }
class NotFound extends Error { constructor(m) { super(m); this.status = 404; } }

class Service {
    // deps: {store, keycloak, issuer, statusList, issuerOrigin, now?}
    constructor(deps) { Object.assign(this, deps); this.now = deps.now || (() => Date.now()); }

    admin(p) { if (!p || !p.isAdmin) throw new Forbidden('credential administrators only'); }

    view(g) {
        if (!g) return null;
        return {
            roles: g.roles, purposes: g.purposes, validUntil: g.validUntil, withdrawn: !!g.withdrawn,
            grantedBy: g.grantedByName || null, grantedAt: g.grantedAt,
            credentials: g.credentials.map((c) => ({ id: c.offerId, state: c.state, created: c.created, issuedAt: c.issuedAt || null,
                revokedAt: c.revokedAt || null, revocable: !!c.status, problem: c.revokeError || c.statusError || null }))
        };
    }

    // The organisation's members, then the people who left it while their grant
    // is still in force (left: true), so that an administrator can withdraw it.
    async members(p) {
        this.admin(p);
        const people = await this.keycloak.members(p.orgDid);
        const listed = new Set(people.map((m) => m.sub));
        const left = this.store.grantsOf(p.orgDid)
            .filter((g) => !listed.has(g.sub) && (!g.withdrawn || g.credentials.some((c) => c.state === 'issued')))
            .map((g) => ({ sub: g.sub, username: null, email: g.email || null, emailVerified: false, name: g.name || null, left: true }));
        return people.concat(left).map((m) => Object.assign(m, { self: m.sub === p.sub, grant: this.view(this.store.grant(p.orgDid, m.sub)) }));
    }

    async member(p, sub) {
        if (!P.SUB.test(String(sub))) throw new Invalid('not a user id');
        const m = (await this.keycloak.members(p.orgDid)).find((x) => x.sub === sub);
        if (!m) throw new NotFound('not a member of your organisation');
        return m;
    }

    // Grants or changes roles. Credentials issued under the former grant are
    // revoked: a wallet must never hold roles the administrator took away.
    async setGrant(p, sub, input) {
        this.admin(p);
        if (sub === p.sub) throw new Forbidden('another administrator must change your own roles');
        const m = await this.member(p, sub);
        const v = P.validateGrant(input, this.now());
        if (v.error) throw new Invalid(v.error);
        const old = this.store.grant(p.orgDid, sub);
        if (old && !old.withdrawn && P.sameGrant(old, v.grant)) return this.view(old);
        const g = Object.assign({ orgDid: p.orgDid, sub, credentials: old ? old.credentials : [] }, v.grant,
            { name: m.name, email: m.email, grantedBy: p.sub, grantedByName: p.name, grantedAt: new Date(this.now()).toISOString(), withdrawn: false });
        const failed = old ? await this.revokeAll(g, p, 'grant changed') : 0;
        this.store.putGrant(g);
        this.store.record({ action: old ? 'grant.changed' : 'grant.created', orgDid: p.orgDid, actor: p.sub, subject: sub,
            roles: g.roles, purposes: g.purposes, validUntil: g.validUntil });
        this.store.save();
        return Object.assign(this.view(g), { revocationFailures: failed });
    }

    async withdraw(p, sub) {
        this.admin(p);
        if (sub === p.sub) throw new Forbidden('another administrator must withdraw your own roles');
        const g = this.store.grant(p.orgDid, String(sub));
        if (!g || g.withdrawn) throw new NotFound('no grant for this person');
        const failed = await this.revokeAll(g, p, 'grant withdrawn');
        g.withdrawn = true;
        this.store.record({ action: 'grant.withdrawn', orgDid: p.orgDid, actor: p.sub, subject: g.sub });
        this.store.save();
        return Object.assign(this.view(g), { revocationFailures: failed });
    }

    async revokeOne(p, sub, offerId) {
        this.admin(p);
        const g = this.store.grant(p.orgDid, String(sub));
        const c = g && g.credentials.find((x) => x.offerId === offerId);
        if (!c) throw new NotFound('no such credential');
        if (c.state !== 'issued') throw new Invalid('only an issued credential can be revoked (this one is ' + c.state + ')');
        await this.revoke(g, c, p, 'revoked by administrator');
        this.store.save();
        if (c.state !== 'revoked') throw new Error(c.revokeError);
        return this.view(g);
    }

    // Revokes every issued credential of a grant; returns how many failed.
    async revokeAll(g, actor, reason) {
        let failed = 0;
        for (const c of g.credentials) {
            if (c.state === 'issued') { await this.revoke(g, c, actor, reason); if (c.state !== 'revoked') failed++; }
            if (c.state === 'offered') c.state = 'withdrawn';   // an open offer of the former grant: refused if redeemed later (see refresh)
        }
        return failed;
    }

    // A failed revocation keeps the credential "issued" with revokeError set; the
    // sweep (expire) tries it again. The sweep's retries are recorded when the
    // state or the error changes, not every time; an administrator's are always.
    async revoke(g, c, actor, reason) {
        const before = c.revokeError;
        const entry = P.statusEntry(c.status, this.issuerOrigin);
        if (!entry) {
            c.revokeError = 'no status list entry known for this credential: revoke it at the issuer by hand';
        } else {
            try {
                await this.statusList.revoke(entry);
                c.state = 'revoked';
                c.revokedAt = new Date(this.now()).toISOString();
                delete c.revokeError;
            } catch (e) {
                c.revokeError = e.message;
            }
        }
        if (c.state !== 'revoked') c.revokeReason = reason;
        if (c.state !== 'revoked' && !actor && before === c.revokeError) return;   // an unchanged failure of the sweep
        this.store.record({ action: c.state === 'revoked' ? 'credential.revoked' : 'credential.revoke_failed', orgDid: g.orgDid,
            actor: actor ? actor.sub : 'system', subject: g.sub, credential: c.offerId, reason, error: c.revokeError || undefined });
    }

    my(p) { return this.view(this.store.grant(p.orgDid, p.sub)); }

    // The employee picks up their credential: an offer for their own wallet.
    async pickUp(p) {
        const g = this.store.grant(p.orgDid, p.sub);
        const usable = P.grantUsable(g, this.now());
        if (!usable.ok) throw new Forbidden(usable.reason);
        // still a member now, not only when the session started (it lasts up to 8 hours)
        const still = (await this.keycloak.members(p.orgDid)).some((m) => m.sub === p.sub);
        if (!still) throw new Forbidden('you are no longer a member of this organisation');
        if (!p.email || !p.emailVerified) throw new Invalid('your account has no verified e-mail address: ask your administrator');
        const open = g.credentials.filter((c) => c.state === 'offered' && this.now() - c.created < OFFER_TTL_MS).length;
        if (open >= OPEN_OFFERS_MAX) throw new Invalid('you already have ' + open + ' offers waiting: use one, or wait an hour');
        const o = await this.issuer.offer(g.roles, P.credentialClaims(p, g));
        if (!o || typeof o.id !== 'string' || typeof o.offer !== 'string') throw new Error('the issuer returned no offer');
        g.credentials.push({ offerId: o.id, state: 'offered', created: this.now(), roles: g.roles, correlationId: correlationId() });
        this.store.record({ action: 'offer.created', orgDid: p.orgDid, actor: p.sub, subject: p.sub, credential: o.id, roles: g.roles });
        this.store.save();
        return { id: o.id, offer: o.offer, qr: o.qr, title: o.title };
    }

    // Follows the open offers at the issuer: when one is redeemed, keeps the
    // status list entry of the credential, so it can be revoked later. The
    // issuer is asked first: an offer is concluded expired only when the issuer
    // no longer knows it (404) or still has it unredeemed past its hour, so a
    // redemption late in the hour is not lost while the issuer or this app was
    // unreachable. An offer the issuer could not be asked about is followed for
    // two hours at most. A withdrawn offer is followed the same way: if it is
    // redeemed, the credential is revoked at once.
    async refresh() {
        let changed = false;
        for (const g of this.store.allGrants()) {
            for (const c of g.credentials) {
                if ((c.state !== 'offered' && c.state !== 'withdrawn') || c.followEnded) continue;
                const age = this.now() - c.created;
                const stop = () => { if (c.state === 'offered') c.state = 'expired'; else c.followEnded = true; changed = true; };
                let s;
                try { s = await this.issuer.offerState(c.offerId); } catch (e) {
                    if (e.upstreamStatus === 404 || age > FOLLOW_MS) stop();
                    continue;
                }
                if (s.state === 'failed') { c.state = 'failed'; changed = true; continue; }
                if (s.state !== 'issued') { if (age > OFFER_TTL_MS + 300000) stop(); continue; }
                const wasWithdrawn = c.state === 'withdrawn';
                c.state = 'issued';
                c.issuedAt = new Date(s.ended || this.now()).toISOString();
                if (P.statusEntry(s.status, this.issuerOrigin)) c.status = s.status;
                else c.statusError = 'issued without a usable status list entry: it cannot be revoked here';
                this.store.record({ action: 'credential.issued', orgDid: g.orgDid, actor: g.sub, subject: g.sub, credential: c.offerId,
                    revocable: !!c.status, correlationId: c.correlationId || correlationId() });
                // redeemed after the grant changed or was withdrawn: revoke at once
                if (wasWithdrawn || g.withdrawn || JSON.stringify(c.roles) !== JSON.stringify(g.roles)) await this.revoke(g, c, null, 'redeemed after the grant changed');
                changed = true;
            }
        }
        if (changed) this.store.save();
    }

    // The sweep: grants past their date get their credentials revoked (recorded
    // once), and revocations that failed before are tried again, for every grant.
    async expire() {
        let changed = false;
        for (const g of this.store.allGrants()) {
            const ended = !g.withdrawn && Date.parse(g.validUntil) <= this.now();
            if (ended && !g.expiredAt && g.credentials.some((c) => c.state === 'issued' || c.state === 'offered')) {
                g.expiredAt = new Date(this.now()).toISOString();
                this.store.record({ action: 'grant.expired', orgDid: g.orgDid, actor: 'system', subject: g.sub });
                changed = true;
            }
            for (const c of g.credentials) {
                if (ended && c.state === 'offered') { c.state = 'withdrawn'; changed = true; continue; }
                if (c.state !== 'issued') continue;
                if (ended) { await this.revoke(g, c, null, 'grant expired'); changed = true; continue; }
                // a failed revocation with a known entry: again (no entry: only by hand)
                if (c.revokeError && P.statusEntry(c.status, this.issuerOrigin)) {
                    await this.revoke(g, c, null, c.revokeReason || 'revocation retried');
                    changed = true;
                }
            }
        }
        if (changed) this.store.save();
    }

    history(p) { this.admin(p); return this.store.historyOf(p.orgDid, 200); }
}

module.exports = { Service, Forbidden, Invalid, NotFound, OFFER_TTL_MS };
