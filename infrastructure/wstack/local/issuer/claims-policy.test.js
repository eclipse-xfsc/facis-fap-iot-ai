// NFR-ICAM-04 (TC-SCH-001 / schema review): the local test issuer must only ever
// put the allowed claims into a FapIotAiRoleCredential. Personal data is limited
// to name, email, organisation DID and roles (plus the holder DID and purposes,
// which are not personal data); any further claim is rejected by
// schemas/credentials/FapIotAiRoleCredential.schema.json (additionalProperties:
// false). This test fails if someone adds a claim to the issuer's PERSON set that
// the schema does not allow.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SCHEMA = path.join(__dirname, '..', '..', '..', '..', 'schemas', 'credentials', 'FapIotAiRoleCredential.schema.json');

// the allowlist of NFR-ICAM-04: name, email, organisation DID, roles (+ holder id,
// purposes: not personal data)
const ALLOWED = new Set(['id', 'name', 'email', 'org_did', 'roles', 'purposes']);

const issuerSrc = fs.readFileSync(path.join(__dirname, 'issuer.js'), 'utf8');
const personMatch = issuerSrc.match(/const PERSON = \{([^}]*)\}/);
assert.ok(personMatch, 'issuer.js must define the PERSON claim set');
const issuerClaims = [...personMatch[1].matchAll(/(\w+)\s*:/g)].map((m) => m[1]);

const schema = JSON.parse(fs.readFileSync(SCHEMA, 'utf8'));
const schemaClaims = new Set(Object.keys(schema.properties.credentialSubject.properties));

test('every claim the local issuer puts in a role credential is allowed by NFR-ICAM-04', () => {
    assert.ok(issuerClaims.length > 0, 'no claims parsed from issuer.js');
    for (const claim of issuerClaims) {
        assert.ok(ALLOWED.has(claim), `claim "${claim}" is beyond name/email/org_did/roles and not allowed by NFR-ICAM-04`);
    }
});

test('every claim the local issuer puts in a role credential exists in the JSON Schema', () => {
    for (const claim of issuerClaims) {
        assert.ok(schemaClaims.has(claim), `claim "${claim}" is not a property of FapIotAiRoleCredential.schema.json`);
    }
});
