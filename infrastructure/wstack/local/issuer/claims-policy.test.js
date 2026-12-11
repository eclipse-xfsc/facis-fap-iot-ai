// SPDX-License-Identifier: Apache-2.0
// NFR-ICAM-04 (TC-SCH-001 / schema review): the local test issuer must only ever
// put the allowed claims into a FapIotAiRoleCredential. Personal data is limited
// to name, email, organisation DID and roles (plus purposes, which is not personal
// data); any further claim is dropped by filterRoleClaims and rejected by
// schemas/credentials/FapIotAiRoleCredential.schema.json (additionalProperties:
// false). This test fails if the allowlist drifts from the schema.
'use strict';
process.env.ORIGIN = process.env.ORIGIN || 'https://issuer.facis.local.test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SCHEMA = path.join(__dirname, '..', '..', '..', '..', 'schemas', 'credentials', 'FapIotAiRoleCredential.schema.json');

const { filterRoleClaims, ROLE_SUBJECT_CLAIMS } = require('./issuer.js');

// the allowlist of NFR-ICAM-04: name, email, organisation DID, roles (+ purposes)
const ALLOWED = new Set(['name', 'email', 'org_did', 'roles', 'purposes']);

const issuerSrc = fs.readFileSync(path.join(__dirname, 'issuer.js'), 'utf8');
const personMatch = issuerSrc.match(/const PERSON = \{([^}]*)\}/);
assert.ok(personMatch, 'issuer.js must define the PERSON claim set');
const issuerClaims = [...personMatch[1].matchAll(/(\w+)\s*:/g)].map((m) => m[1]);

const schema = JSON.parse(fs.readFileSync(SCHEMA, 'utf8'));
const schemaClaims = new Set(Object.keys(schema.properties.credentialSubject.properties));

test('every claim the local issuer offers in a role credential is allowed by NFR-ICAM-04', () => {
    assert.ok(issuerClaims.length > 0, 'no claims parsed from issuer.js');
    for (const claim of issuerClaims) {
        assert.ok(ALLOWED.has(claim), `claim "${claim}" is beyond name/email/org_did/roles and not allowed by NFR-ICAM-04`);
    }
});

test('every claim the local issuer offers exists in the JSON Schema', () => {
    for (const claim of issuerClaims) {
        assert.ok(schemaClaims.has(claim), `claim "${claim}" is not a property of FapIotAiRoleCredential.schema.json`);
    }
});

test('the issuer allowlist matches the NFR-ICAM-04 allowlist and the schema', () => {
    for (const claim of ROLE_SUBJECT_CLAIMS) {
        assert.ok(ALLOWED.has(claim), `filterRoleClaims allows "${claim}", beyond the NFR-ICAM-04 allowlist`);
        assert.ok(schemaClaims.has(claim), `filterRoleClaims allows "${claim}", absent from the schema`);
    }
});

test('filterRoleClaims drops personal data beyond the allowlist from an issued credential subject', () => {
    const claims = { name: 'Alex Example', email: 'alex@participant.example', org_did: 'did:web:fap.example', roles: ['data_analyst'], purposes: ['analytics'], birthdate: '1990-01-01', nationalId: 'X123' };
    const filtered = filterRoleClaims(claims);
    assert.deepEqual(Object.keys(filtered).sort(), ['email', 'name', 'org_did', 'purposes', 'roles']);
    assert.equal(filtered.birthdate, undefined);
    assert.equal(filtered.nationalId, undefined);
});

// structural: issue() itself must build the role credential subject through
// filterRoleClaims (and must not mutate the stored offer entry), otherwise the
// filter above is dead code. Reverting issue() to copy p.claims verbatim fails
// this test.
const issueMatch = issuerSrc.match(/async function issue\(req\) \{([\s\S]*?)\n\}/);
assert.ok(issueMatch, 'issuer.js must define issue()');
const issueBody = issueMatch[1];

test('issue() filters role credential subjects through filterRoleClaims', () => {
    assert.match(issueBody, /filterRoleClaims\(p\.claims\)/);
});

test('issue() copies the claims instead of mutating the stored offer entry', () => {
    assert.match(issueBody, /Object\.assign\(\{\}, /);
    assert.doesNotMatch(issueBody, /Object\.assign\(p\.claims/);
});
