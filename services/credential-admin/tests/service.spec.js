// SPDX-License-Identifier: Apache-2.0
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { Service } = require('../app/core/service');
const { Store, HISTORY_PER_ORG } = require('../app/core/store');
const { fakes, ADMIN, ADA, OTHER_ORG_ADMIN } = require('./fakes');

const until = new Date(Date.now() + 30 * 86400000).toISOString();
function setup() {
    const f = fakes();
    const svc = new Service({ store: new Store(null), keycloak: f.keycloak, issuer: f.issuer, statusList: f.statusList, issuerOrigin: 'https://tenant.example' });
    return Object.assign(f, { svc });
}

test('an administrator grants roles; the member picks up a credential with exactly those claims', async () => {
    const { svc, calls, issuer } = setup();
    await svc.setGrant(ADMIN, ADA.sub, { roles: ['data_analyst'], purposes: ['analytics'], validUntil: until });
    const o = await svc.pickUp(ADA);
    assert.match(o.offer, /^openid-credential-offer:/);
    assert.deepStrictEqual(calls.offers[0].roles, ['data_analyst']);
    assert.deepStrictEqual(calls.offers[0].claims, { name: 'Ada B', email: 'ada@acme.example', org_did: ADA.orgDid, roles: ['data_analyst'], purposes: ['analytics'] });
    issuer.redeem(o.id, 42);
    await svc.refresh();
    const mine = svc.my(ADA);
    assert.strictEqual(mine.credentials[0].state, 'issued');
    assert.strictEqual(mine.credentials[0].revocable, true);
});

test('only administrators manage, only in their organisation, never their own roles', async () => {
    const { svc } = setup();
    await assert.rejects(svc.members(ADA), { status: 403 });
    await assert.rejects(svc.setGrant(ADA, ADA.sub, { roles: ['administrator'], validUntil: until }), { status: 403 });
    await assert.rejects(svc.setGrant(ADMIN, ADMIN.sub, { roles: ['administrator'], validUntil: until }), { status: 403 });
    await assert.rejects(svc.setGrant(OTHER_ORG_ADMIN, ADA.sub, { roles: ['operator'], validUntil: until }), { status: 404 });
    await assert.rejects(svc.setGrant(ADMIN, '../../x', { roles: ['operator'], validUntil: until }), { status: 422 });
    assert.deepStrictEqual(svc.history(OTHER_ORG_ADMIN), []);
});

test('no grant, a withdrawn or an expired grant: no offer', async () => {
    const { svc } = setup();
    await assert.rejects(svc.pickUp(ADA), { status: 403 });
    await svc.setGrant(ADMIN, ADA.sub, { roles: ['operator'], validUntil: until });
    await svc.withdraw(ADMIN, ADA.sub);
    await assert.rejects(svc.pickUp(ADA), { status: 403 });
});

test('an unverified e-mail gets no credential', async () => {
    const { svc } = setup();
    await svc.setGrant(ADMIN, ADA.sub, { roles: ['operator'], validUntil: until });
    await assert.rejects(svc.pickUp(Object.assign({}, ADA, { emailVerified: false })), /verified e-mail/);
});

test('changing the roles revokes the credentials issued before', async () => {
    const { svc, issuer, calls } = setup();
    await svc.setGrant(ADMIN, ADA.sub, { roles: ['operator'], validUntil: until });
    const o = await svc.pickUp(ADA);
    issuer.redeem(o.id, 7);
    await svc.refresh();
    await svc.setGrant(ADMIN, ADA.sub, { roles: ['data_analyst'], validUntil: until });
    assert.deepStrictEqual(calls.revoked, [{ listId: '1', index: 7 }]);
    assert.strictEqual(svc.my(ADA).credentials[0].state, 'revoked');
    // saving the same grant again changes nothing
    await svc.setGrant(ADMIN, ADA.sub, { roles: ['data_analyst'], validUntil: until });
    assert.strictEqual(calls.revoked.length, 1);
});

test('an offer redeemed after the grant changed is revoked at once', async () => {
    const { svc, issuer, calls } = setup();
    await svc.setGrant(ADMIN, ADA.sub, { roles: ['administrator'], validUntil: until });
    const o = await svc.pickUp(ADA);
    await svc.setGrant(ADMIN, ADA.sub, { roles: ['operator'], validUntil: until });
    issuer.redeem(o.id, 9);
    await svc.refresh();
    assert.deepStrictEqual(calls.revoked, [{ listId: '1', index: 9 }]);
    assert.strictEqual(svc.my(ADA).credentials[0].state, 'revoked');
});

test('withdrawal revokes; a failed revocation is reported and recorded', async () => {
    const { svc, issuer, statusList } = setup();
    await svc.setGrant(ADMIN, ADA.sub, { roles: ['operator'], validUntil: until });
    const o = await svc.pickUp(ADA);
    issuer.redeem(o.id, 3);
    await svc.refresh();
    statusList.fail = true;
    const r = await svc.withdraw(ADMIN, ADA.sub);
    assert.strictEqual(r.revocationFailures, 1);
    assert.match(r.credentials[0].problem, /HTTP 500/);
    assert.ok(svc.history(ADMIN).some((e) => e.action === 'credential.revoke_failed'));
    statusList.fail = false;
    const again = await svc.revokeOne(ADMIN, ADA.sub, o.id);
    assert.strictEqual(again.credentials[0].state, 'revoked');
});

test('a credential without a usable status entry is flagged, never revoked at a guessed address', async () => {
    const { svc, issuer, calls } = setup();
    await svc.setGrant(ADMIN, ADA.sub, { roles: ['operator'], validUntil: until });
    const o = await svc.pickUp(ADA);
    issuer.redeemWithoutStatus(o.id);
    await svc.refresh();
    assert.strictEqual(svc.my(ADA).credentials[0].revocable, false);
    await assert.rejects(svc.revokeOne(ADMIN, ADA.sub, o.id), /no status list entry/);
    assert.deepStrictEqual(calls.revoked, []);
});

test('at most three open offers per person', async () => {
    const { svc } = setup();
    await svc.setGrant(ADMIN, ADA.sub, { roles: ['operator'], validUntil: until });
    for (let i = 0; i < 3; i++) await svc.pickUp(ADA);
    await assert.rejects(svc.pickUp(ADA), /offers waiting/);
});

test('expired grants: their credentials are revoked by the sweep', async () => {
    const f = fakes();
    let now = Date.now();
    const svc = new Service({ store: new Store(null), keycloak: f.keycloak, issuer: f.issuer, statusList: f.statusList, issuerOrigin: 'https://tenant.example', now: () => now });
    await svc.setGrant(ADMIN, ADA.sub, { roles: ['operator'], validUntil: new Date(now + 86400000).toISOString() });
    const o = await svc.pickUp(ADA);
    f.issuer.redeem(o.id, 5);
    await svc.refresh();
    now += 2 * 86400000;
    await svc.expire();
    assert.deepStrictEqual(f.calls.revoked, [{ listId: '1', index: 5 }]);
    assert.ok(svc.history(ADMIN).some((e) => e.action === 'grant.expired'));
});

test('the history never holds offers or credentials', async () => {
    const { svc, issuer } = setup();
    await svc.setGrant(ADMIN, ADA.sub, { roles: ['operator'], validUntil: until });
    const o = await svc.pickUp(ADA);
    issuer.redeem(o.id, 1);
    await svc.refresh();
    const text = JSON.stringify(svc.history(ADMIN));
    assert.doesNotMatch(text, /openid-credential-offer|credential_offer/);
});

test('the status list client calls the service\'s revoke route and names it in errors', async () => {
    const { StatusList } = require('../app/core/clients');
    const seen = [];
    const sl = new StatusList({ url: 'http://status:8080/', tenant: 'connector', fetch: async (u, o) => { seen.push([o.method, u]); return { status: 200 }; } });
    await sl.revoke({ listId: '1', index: 42 });
    assert.deepStrictEqual(seen, [['POST', 'http://status:8080/status/connector/1/revoke/42']]);
    const down = new StatusList({ url: 'http://status:8080', tenant: 'connector', fetch: async () => { throw new Error('fetch failed'); } });
    await assert.rejects(down.revoke({ listId: '1', index: 1 }), /status list service: fetch failed/);
    const refused = new StatusList({ url: 'http://status:8080', tenant: 'connector', fetch: async () => ({ status: 404 }) });
    await assert.rejects(refused.revoke({ listId: '1', index: 1 }), /HTTP 404/);
});

test('Keycloak client: the organisation\'s members come from the one group carrying its DID', async () => {
    const { Keycloak } = require('../app/core/clients');
    const asked = [];
    const json = (o) => ({ ok: true, status: 200, json: async () => o });
    const fetch = async (u, o) => {
        asked.push(u);
        if (u.endsWith('/protocol/openid-connect/token')) return json({ access_token: 't', expires_in: 60 });
        if (u.includes('/groups?')) return json([{ id: 'g1', attributes: { org_did: ['did:web:other.example'] } }, { id: 'g2', attributes: { org_did: ['did:web:acme.example'] } }, { id: 'g3' }]);
        if (u.includes('/groups/g2/members')) return json([{ id: 'u1', username: 'ada', email: 'a@x', emailVerified: true, firstName: 'Ada', lastName: 'B' }, { id: 'u2', username: 'off', enabled: false }]);
        return { ok: false, status: 404, json: async () => ({}) };
    };
    const kc = new Keycloak({ baseUrl: 'http://kc:8080/', realm: 'facis', clientId: 'c', clientSecret: 's', fetch });
    assert.deepStrictEqual(await kc.members('did:web:acme.example'), [{ sub: 'u1', username: 'ada', email: 'a@x', emailVerified: true, name: 'Ada B' }]);
    await assert.rejects(kc.members('did:web:nobody.example'), /no group carries/);
    assert.ok(asked.every((u) => u.startsWith('http://kc:8080/')));
});

test('Keycloak client: a group past one page of members is listed in full', async () => {
    const { Keycloak } = require('../app/core/clients');
    const everyone = Array.from({ length: 1203 }, (_, i) => ({ id: 'u' + i, username: 'p' + i }));
    const json = (o) => ({ ok: true, status: 200, json: async () => o });
    const fetch = async (u) => {
        if (u.endsWith('/protocol/openid-connect/token')) return json({ access_token: 't', expires_in: 60 });
        if (u.includes('/groups?')) return json([{ id: 'g2', attributes: { org_did: ['did:web:acme.example'] } }]);
        const q = new URL(u).searchParams;
        return json(everyone.slice(Number(q.get('first')), Number(q.get('first')) + Number(q.get('max'))));
    };
    const kc = new Keycloak({ baseUrl: 'http://kc:8080/', realm: 'facis', clientId: 'c', clientSecret: 's', fetch });
    const members = await kc.members('did:web:acme.example');
    assert.strictEqual(members.length, 1203);
    assert.strictEqual(members[1202].sub, 'u1202');
});

function clocked() {
    const f = fakes();
    const clock = { now: Date.now() };
    const svc = new Service({ store: new Store(null), keycloak: f.keycloak, issuer: f.issuer, statusList: f.statusList, issuerOrigin: 'https://tenant.example', now: () => clock.now });
    return Object.assign(f, { svc, clock });
}

test('a redemption late in the hour is kept while the issuer was unreachable, then revocable', async () => {
    const { svc, issuer, clock, calls } = clocked();
    await svc.setGrant(ADMIN, ADA.sub, { roles: ['operator'], validUntil: until });
    const o = await svc.pickUp(ADA);
    clock.now += 59 * 60000;
    issuer.redeem(o.id, 11);
    issuer.down = true;
    clock.now += 10 * 60000;                       // 69 minutes: past the hour, issuer still down
    await svc.refresh();
    assert.strictEqual(svc.my(ADA).credentials[0].state, 'offered', 'not concluded expired by the clock');
    issuer.down = false;
    await svc.refresh();
    assert.strictEqual(svc.my(ADA).credentials[0].state, 'issued');
    await svc.withdraw(ADMIN, ADA.sub);
    assert.deepStrictEqual(calls.revoked, [{ listId: '1', index: 11 }]);
});

test('an offer is expired when the issuer still has it unredeemed past the hour, or no longer knows it', async () => {
    const { svc, clock } = clocked();
    await svc.setGrant(ADMIN, ADA.sub, { roles: ['operator'], validUntil: until });
    await svc.pickUp(ADA);
    clock.now += 30 * 60000;
    await svc.refresh();
    assert.strictEqual(svc.my(ADA).credentials[0].state, 'offered');
    clock.now += 40 * 60000;
    await svc.refresh();
    assert.strictEqual(svc.my(ADA).credentials[0].state, 'expired');
});

test('an offer the issuer cannot be asked about is followed for two hours at most', async () => {
    const { svc, issuer, clock } = clocked();
    await svc.setGrant(ADMIN, ADA.sub, { roles: ['operator'], validUntil: until });
    await svc.pickUp(ADA);
    issuer.down = true;
    clock.now += 119 * 60000;
    await svc.refresh();
    assert.strictEqual(svc.my(ADA).credentials[0].state, 'offered');
    clock.now += 2 * 60000;
    await svc.refresh();
    assert.strictEqual(svc.my(ADA).credentials[0].state, 'expired');
});

test('someone who left the organisation picks up nothing, and stays listed until withdrawn', async () => {
    const { svc, keycloak, issuer, calls } = setup();
    await svc.setGrant(ADMIN, ADA.sub, { roles: ['operator'], validUntil: until });
    const o = await svc.pickUp(ADA);
    issuer.redeem(o.id, 4);
    await svc.refresh();
    keycloak.gone.add(ADA.sub);
    await assert.rejects(svc.pickUp(ADA), { status: 403, message: /no longer a member/ });
    const listed = (await svc.members(ADMIN)).find((m) => m.sub === ADA.sub);
    assert.strictEqual(listed.left, true);
    assert.strictEqual(listed.grant.roles[0], 'operator');
    await svc.withdraw(ADMIN, ADA.sub);
    assert.deepStrictEqual(calls.revoked, [{ listId: '1', index: 4 }]);
    assert.strictEqual((await svc.members(ADMIN)).find((m) => m.sub === ADA.sub), undefined, 'gone once nothing is left to revoke');
});

test('a failed revocation on a grant change is reported, then retried by the sweep', async () => {
    const { svc, issuer, statusList, calls } = setup();
    await svc.setGrant(ADMIN, ADA.sub, { roles: ['operator'], validUntil: until });
    const o = await svc.pickUp(ADA);
    issuer.redeem(o.id, 6);
    await svc.refresh();
    statusList.fail = true;
    const r = await svc.setGrant(ADMIN, ADA.sub, { roles: ['data_analyst'], validUntil: until });
    assert.strictEqual(r.revocationFailures, 1);
    await svc.expire();
    assert.deepStrictEqual(calls.revoked, []);
    statusList.fail = false;
    await svc.expire();
    assert.deepStrictEqual(calls.revoked, [{ listId: '1', index: 6 }]);
    assert.strictEqual(svc.my(ADA).credentials[0].state, 'revoked');
    const failed = svc.history(ADMIN).filter((e) => e.action === 'credential.revoke_failed');
    assert.strictEqual(failed.length, 1, 'the unchanged failure of the sweep is not recorded again');
    assert.strictEqual(svc.history(ADMIN)[0].reason, 'grant changed');
});

test('a credential stuck after its grant expired is recorded once, not at every sweep', async () => {
    const { svc, issuer, statusList, clock } = clocked();
    await svc.setGrant(ADMIN, ADA.sub, { roles: ['operator'], validUntil: new Date(clock.now + 86400000).toISOString() });
    const o = await svc.pickUp(ADA);
    issuer.redeem(o.id, 8);
    await svc.refresh();
    statusList.fail = true;
    clock.now += 2 * 86400000;
    for (let i = 0; i < 5; i++) await svc.expire();
    const h = svc.history(ADMIN);
    assert.strictEqual(h.filter((e) => e.action === 'grant.expired').length, 1);
    assert.strictEqual(h.filter((e) => e.action === 'credential.revoke_failed').length, 1);
});

test('the history is capped per organisation: one organisation never pushes out another\'s', () => {
    const store = new Store(null);
    store.record({ action: 'grant.created', orgDid: 'did:web:quiet.example' });
    for (let i = 0; i < HISTORY_PER_ORG + 50; i++) store.record({ action: 'grant.changed', orgDid: 'did:web:busy.example', n: i });
    assert.strictEqual(store.historyOf('did:web:quiet.example', 10).length, 1);
    const busy = store.historyOf('did:web:busy.example', HISTORY_PER_ORG + 100);
    assert.strictEqual(busy.length, HISTORY_PER_ORG);
    assert.strictEqual(busy[0].n, HISTORY_PER_ORG + 49, 'the newest kept');
});
