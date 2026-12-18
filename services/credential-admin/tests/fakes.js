// SPDX-License-Identifier: Apache-2.0
'use strict';
// Fakes of the services the app calls, recording what they were asked.
const ORG = 'did:web:acme.example';
const ADMIN = { sub: 'a0000000-0000-4000-8000-000000000001', orgDid: ORG, name: 'Admin A', email: 'admin@acme.example', emailVerified: true, isAdmin: true };
const ADA = { sub: 'b0000000-0000-4000-8000-000000000002', orgDid: ORG, name: 'Ada B', email: 'ada@acme.example', emailVerified: true, isAdmin: false };
const OTHER_ORG_ADMIN = Object.assign({}, ADMIN, { sub: 'c0000000-0000-4000-8000-000000000003', orgDid: 'did:web:other.example' });

function fakes() {
    const calls = { offers: [], revoked: [] };
    const offers = new Map();
    let n = 0;
    const keycloak = {
        gone: new Set(),          // people removed from the organisation's group
        async members(org) {
            if (org !== ORG) return [];
            return [ADMIN, ADA].filter((p) => !this.gone.has(p.sub)).map((p) => ({ sub: p.sub, username: p.email, email: p.email, emailVerified: true, name: p.name }));
        }
    };
    const issuer = {
        async offer(roles, claims) {
            const id = '00000000-0000-4000-8000-' + String(++n).padStart(12, '0');
            calls.offers.push({ id, roles, claims });
            offers.set(id, { id, state: 'offered' });
            return { id, offer: 'openid-credential-offer://?credential_offer_uri=x' + n, qr: '<svg/>', title: 't' };
        },
        down: false,
        async offerState(id) {
            if (this.down) throw new Error('issuer: fetch failed');
            if (!offers.has(id)) throw Object.assign(new Error('issuer: HTTP 404'), { upstreamStatus: 404 });
            return offers.get(id);
        },
        redeem(id, index) { offers.set(id, { id, state: 'issued', ended: Date.now(), status: { statusListUri: 'https://tenant.example/api/status/1', index } }); },
        redeemWithoutStatus(id) { offers.set(id, { id, state: 'issued', ended: Date.now(), status: null }); }
    };
    const statusList = { fail: false, async revoke(e) { if (this.fail) throw new Error('status list service: HTTP 500'); calls.revoked.push(e); return true; } };
    return { calls, keycloak, issuer, statusList };
}
module.exports = { fakes, ORG, ADMIN, ADA, OTHER_ORG_ADMIN };
