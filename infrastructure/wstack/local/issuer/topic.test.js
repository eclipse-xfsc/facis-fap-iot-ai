// SPDX-License-Identifier: Apache-2.0
// Several issuers can run on one W-Stack, one per tenant. Each needs its own NATS topic:
// on a shared one, every issuer receives each issuing request and the first answer wins,
// often the refusal of an issuer that never made the offer.
// Run: node --test infrastructure/wstack/local/issuer/topic.test.js
'use strict';
process.env.ORIGIN = 'https://org-a.facis.local.test';
process.env.TENANT = 'org-a';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { topicOf, TOPIC } = require('./issuer.js');

test('the topic carries the tenant', () => {
    assert.equal(TOPIC, 'facis.local.issuer.org-a');
    assert.notEqual(topicOf('org-a'), topicOf('org-b'));
});

test('the topic registered with the W-Stack is the one the issuer listens on', () => {
    const src = fs.readFileSync(path.join(__dirname, 'issuer.js'), 'utf8');
    assert.match(src, /topic: TOPIC\b/);
    assert.match(src, /subs\.set\(TOPIC \+ '\.issue'/);
});
