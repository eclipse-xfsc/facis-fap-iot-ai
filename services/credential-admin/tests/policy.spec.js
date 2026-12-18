// SPDX-License-Identifier: Apache-2.0
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const P = require('../app/core/policy');

const common = require(path.join(__dirname, '../../../schemas/credentials/facis-common.schema.json'));
const cfg = { orgClaim: 'org_did', adminRolesClaim: 'resource_access.facis-credential-admin.roles', adminRole: 'credential_admin' };
const SUB = '0f8fad5b-d9cb-469f-a165-70867728950e';
const ORG = 'did:web:acme.example';
const NOW = Date.parse('2026-12-08T12:00:00Z');

test('the roles are the schema\'s', () => {
    assert.deepStrictEqual(Object.keys(P.ROLES).sort(), [...common.$defs.role.enum].sort());
    for (const p of P.PURPOSES) assert.match(p, new RegExp(common.$defs.purpose.pattern));
});

test('principal: organisation and admin role from the token', () => {
    const p = P.principalOf({ sub: SUB, org_did: ORG, name: 'Ada L', email: 'a@x.org', email_verified: true,
        resource_access: { 'facis-credential-admin': { roles: ['credential_admin'] } } }, cfg);
    assert.deepStrictEqual(p, { sub: SUB, orgDid: ORG, name: 'Ada L', email: 'a@x.org', emailVerified: true, isAdmin: true });
    assert.strictEqual(P.principalOf({ sub: SUB, org_did: [ORG] }, cfg).orgDid, ORG);
    assert.strictEqual(P.principalOf({ sub: SUB, org_did: ORG }, cfg).isAdmin, false);
});

test('principal: refused without one valid organisation or a user id', () => {
    assert.strictEqual(P.principalOf({ sub: SUB }, cfg), null);
    assert.strictEqual(P.principalOf({ sub: SUB, org_did: [ORG, 'did:web:other.example'] }, cfg), null);
    assert.strictEqual(P.principalOf({ sub: SUB, org_did: 'did:key:z6Mk' }, cfg), null);
    assert.strictEqual(P.principalOf({ sub: '../admin', org_did: ORG }, cfg), null);
    // a role of another client does not make an administrator
    assert.strictEqual(P.principalOf({ sub: SUB, org_did: ORG, resource_access: { other: { roles: ['credential_admin'] } } }, cfg).isAdmin, false);
});

test('grant validation', () => {
    const until = '2027-03-01T00:00:00Z';
    assert.deepStrictEqual(P.validateGrant({ roles: ['operator', 'administrator'], purposes: ['research', 'analytics'], validUntil: until }, NOW).grant,
        { roles: ['administrator', 'operator'], purposes: ['analytics', 'research'], validUntil: '2027-03-01T00:00:00.000Z' });
    const bad = [
        [{ roles: [], validUntil: until }, /at least one role/],
        [{ roles: ['root'], validUntil: until }, /unknown role/],
        [{ roles: ['operator', 'operator'], validUntil: until }, /twice/],
        [{ roles: ['operator'], purposes: ['Bad Purpose'], validUntil: until }, /invalid purpose/],
        [{ roles: ['operator'], validUntil: 'soon' }, /must be a date/],
        [{ roles: ['operator'], validUntil: '2026-12-01T00:00:00Z' }, /past/],
        [{ roles: ['operator'], validUntil: '2028-12-31T00:00:00Z' }, /days away/],
        [[], /JSON object/]
    ];
    for (const [input, re] of bad) assert.match(P.validateGrant(input, NOW).error, re);
});

test('grant usable only when present, not withdrawn, not expired', () => {
    assert.strictEqual(P.grantUsable(null, NOW).ok, false);
    assert.strictEqual(P.grantUsable({ withdrawn: true, validUntil: '2027-01-01T00:00:00Z' }, NOW).ok, false);
    assert.match(P.grantUsable({ validUntil: '2026-12-01T00:00:00Z' }, NOW).reason, /expired/);
    assert.strictEqual(P.grantUsable({ validUntil: '2027-01-01T00:00:00Z' }, NOW).ok, true);
});

test('credential claims hold only what the schema allows', () => {
    const c = P.credentialClaims({ sub: SUB, orgDid: ORG, name: 'Ada', email: 'a@x.org', isAdmin: true }, { roles: ['operator'], purposes: [] });
    assert.deepStrictEqual(c, { name: 'Ada', email: 'a@x.org', org_did: ORG, roles: ['operator'] });
    const schema = require(path.join(__dirname, '../../../schemas/credentials/FapIotAiRoleCredential.schema.json'));
    const allowed = Object.keys(schema.properties.credentialSubject.properties);
    for (const k of Object.keys(c)) assert.ok(allowed.includes(k), k);
});

test('status entry: only the issuer\'s own list, integer list and index', () => {
    const o = 'https://tenant.example';
    assert.deepStrictEqual(P.statusEntry({ statusListUri: 'https://tenant.example/api/status/3', index: 17 }, o), { listId: '3', index: 17 });
    for (const s of [
        { statusListUri: 'https://evil.example/api/status/3', index: 1 },
        { statusListUri: 'http://tenant.example/api/status/3', index: 1 },
        { statusListUri: 'https://tenant.example/api/status/3/9', index: 1 },
        { statusListUri: 'https://tenant.example/other/3', index: 1 },
        { statusListUri: 'https://tenant.example/api/status/x', index: 1 },
        { statusListUri: 'https://tenant.example/api/status/3?a=1', index: 1 },
        { statusListUri: 'https://tenant.example/api/status/3', index: 1e21 },
        { statusListUri: 'https://tenant.example/api/status/3', index: -1 },
        null
    ]) assert.strictEqual(P.statusEntry(s, o), null, JSON.stringify(s));
});
