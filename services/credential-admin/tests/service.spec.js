'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { Service } = require('../app/core/service');
const { Store } = require('../app/core/store');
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
