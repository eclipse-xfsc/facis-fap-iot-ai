// SPDX-License-Identifier: Apache-2.0
// Role credentials disclose org_did and roles selectively: the PCM Cloud web wallet can't
// present a credential that has nothing to disclose.
// Run: node --test infrastructure/wstack/local/issuer/disclosure.test.js
'use strict';
process.env.ORIGIN = process.env.ORIGIN || 'https://issuer.facis.local.test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { disclosureFrame } = require('./issuer.js');

test('a role credential discloses org_did and roles selectively, nothing else', () => {
    const claims = { name: 'N', email: 'n@example.org', org_did: 'did:web:org-a', roles: ['data_analyst'], purposes: ['ai_insight'] };
    assert.deepEqual(disclosureFrame('DataAnalystRoleCredential', claims), ['org_did', 'roles']);
});

test('only claims the credential has are in the frame, and an empty frame is never sent', () => {
    assert.deepEqual(disclosureFrame('DataAnalystRoleCredential', { roles: ['data_analyst'] }), ['roles']);
    assert.equal(disclosureFrame('DataAnalystRoleCredential', { name: 'N' }), undefined);
});

test('a participant credential has no frame', () => {
    assert.equal(disclosureFrame('FacisParticipantCredential', { org_did: 'did:web:org-a', roles: ['x'] }), undefined);
});
