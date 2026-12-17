// SPDX-License-Identifier: Apache-2.0
'use strict';
// node --test ops/negative/tests/*.spec.js
//
// NFR-ICAM-03 (S) break-glass: the local Keycloak must carry a bootstrap
// admin account (Secret guard-keycloak-admin, KC_BOOTSTRAP_ADMIN_*), and
// setup-broker.sh must authenticate with it through the admin-cli password
// grant. These static checks run in CI; the live login is keycloak-e2e.sh.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repo = path.resolve(__dirname, '../../..');
const read = (p) => fs.readFileSync(path.join(repo, p), 'utf8');

// The local Keycloak files arrive with the ICAM feature branch; on a bare
// main the checks are skipped rather than failed.
const FILES = [
    'services/guard/local/keycloak.yaml',
    'services/guard/local/keycloak-up.sh',
    'services/guard/keycloak/setup-broker.sh',
];
const present = FILES.every((f) => fs.existsSync(path.join(repo, f)));
const keycloakYaml = present ? read(FILES[0]) : '';
const keycloakUp = present ? read(FILES[1]) : '';
const setupBroker = present ? read(FILES[2]) : '';
const opts = { skip: !present && 'local Keycloak files not on this branch yet' };

test('keycloak.yaml wires the bootstrap admin from the guard-keycloak-admin Secret', opts, () => {
    assert.match(keycloakYaml, /name: KC_BOOTSTRAP_ADMIN_USERNAME/);
    assert.match(keycloakYaml, /name: KC_BOOTSTRAP_ADMIN_PASSWORD\s+valueFrom:\s*\{\s*secretKeyRef:\s*\{\s*name:\s*guard-keycloak-admin,\s*key:\s*password\s*\}\s*\}/);
});

test('keycloak-up.sh creates and reuses the guard-keycloak-admin Secret', opts, () => {
    assert.match(keycloakUp, /k create secret generic guard-keycloak-admin --from-file=password=/);
    assert.match(keycloakUp, /k get secret guard-keycloak-admin/);
});

test('setup-broker.sh authenticates as admin via admin-cli password grant (break-glass path)', opts, () => {
    assert.match(setupBroker, /grant_type=password/);
    assert.match(setupBroker, /client_id=admin-cli/);
    assert.match(setupBroker, /KC_ADMIN_USER/);
    assert.match(setupBroker, /KC_ADMIN_PASSWORD_FILE/);
    // a failed admin login is a hard failure, not a skip
    assert.match(setupBroker, /no admin token from/);
});
