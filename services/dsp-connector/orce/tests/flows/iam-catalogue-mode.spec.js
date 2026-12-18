// SPDX-License-Identifier: Apache-2.0
/* eslint-disable */
//
// iam-catalogue-mode.spec.js — pure-logic test for the catalogue verification
// gate. Mirrors the `dsp-cat-mode-check` function node in
// facis-dsp-catalogue.json. The gate FAILS CLOSED (NEG-DSP-018): only an
// explicit 'open' opens the catalogue; an unset or unknown value gates, as
// the chart's default (verified) does.
//

const test = require('node:test');
const assert = require('node:assert/strict');

// Mirrors dsp-cat-mode-check's func body exactly.
function catalogueMode(envValue) {
    const mode = (envValue || 'verified').toLowerCase();
    return mode === 'open' ? 'open' : 'verified';
}

test('unset env defaults to verified (fail closed)', () => {
    assert.equal(catalogueMode(undefined), 'verified');
});

test('empty string env defaults to verified (fail closed)', () => {
    assert.equal(catalogueMode(''), 'verified');
});

test('explicit "open" stays open', () => {
    assert.equal(catalogueMode('open'), 'open');
    assert.equal(catalogueMode('OPEN'), 'open');
});

test('explicit "verified" (any case) requires verification', () => {
    assert.equal(catalogueMode('verified'), 'verified');
    assert.equal(catalogueMode('VERIFIED'), 'verified');
    assert.equal(catalogueMode('Verified'), 'verified');
});

test('unrecognized value falls back to verified (fail closed)', () => {
    assert.equal(catalogueMode('bogus'), 'verified');
});
