// SPDX-License-Identifier: Apache-2.0
// Tests of offers.js: node --test infrastructure/wstack/local/issuer/offers.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createOffers, statusOf, isSdJwt, apiToken, bearerOk } = require('./offers.js');

const TOKEN = 'a'.repeat(40);
const clock = (t = 1000000) => { const c = () => c.t; c.t = t; return c; };
const sdjwt = (claims) => ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'sig'].join('.') + '~disclosure~';

test('API token: absent means no token, a valid one is kept trimmed', () => {
    assert.equal(apiToken({}), null);
    assert.equal(apiToken({ API_TOKEN: TOKEN + '\n' }), TOKEN);
});

test('API token: blank, short or spaced is refused, never read as "no token"', () => {
    for (const t of ['', '   ', '\n', 'short', 'a'.repeat(20) + ' ' + 'a'.repeat(20)]) {
        assert.throws(() => apiToken({ API_TOKEN: t }), /API_TOKEN is set but/, JSON.stringify(t));
    }
});

test('bearer: the right token only, and never without a configured token', () => {
    assert.equal(bearerOk(TOKEN, 'Bearer ' + TOKEN), true);
    assert.equal(bearerOk(TOKEN, 'bearer ' + TOKEN), true);
    assert.equal(bearerOk(TOKEN, 'Bearer ' + TOKEN.slice(1) + 'b'), false);
    assert.equal(bearerOk(TOKEN, 'Bearer ' + TOKEN + 'a'), false);
    assert.equal(bearerOk(TOKEN, TOKEN), false);
    assert.equal(bearerOk(TOKEN, undefined), false);
    assert.equal(bearerOk(null, undefined), false);
    assert.equal(bearerOk('', 'Bearer '), false);
});

test('statusOf: reads status.status_list from the issuer-signed part', () => {
    assert.deepEqual(statusOf(sdjwt({ status: { status_list: { idx: 7, uri: 'https://h/api/status/1' } } })),
        { statusListUri: 'https://h/api/status/1', index: 7 });
    assert.equal(statusOf(sdjwt({})), null);
    assert.equal(statusOf(sdjwt({ status: { status_list: { idx: -1, uri: 'u' } } })), null);
    assert.equal(statusOf(sdjwt({ status: { status_list: { idx: 1.5, uri: 'u' } } })), null);
    assert.equal(statusOf(sdjwt({ status: { status_list: { idx: 1 } } })), null);
    assert.equal(statusOf('not a jwt'), null);
});

test('an offer can be found by id after 20 newer ones, while the page log keeps 20', () => {
    const o = createOffers({ now: clock() });
    const first = o.add('code-0', 'AdministratorRoleCredential', {});
    for (let i = 1; i <= 25; i++) o.add('code-' + i, 'AdministratorRoleCredential', {});
    assert.equal(o.recent().length, 20);
    assert.equal(o.find(first.offerId), first);
    assert.equal(o.take('code-0'), first);   // and still redeemable
});

test('one redemption per code, and none after it expired', () => {
    const now = clock();
    const o = createOffers({ now, ttl: 1000 });
    const e = o.add('c1', 'X', {});
    assert.equal(o.take('c1'), e);
    assert.equal(o.take('c1'), null);
    o.add('c2', 'X', {});
    now.t += 1000;
    assert.equal(o.take('c2'), null);
});

test('a failed offer stays failed: the code is gone, the outcome is readable', () => {
    const o = createOffers({ now: clock() });
    const e = o.add('c', 'X', {});
    o.failed(o.take('c'), 'the signer answered HTTP 500');
    assert.equal(o.take('c'), null);
    assert.equal(o.find(e.offerId).state, 'failed');
});

test('an issued offer has no error, and is kept an hour after it ended', () => {
    const now = clock();
    const o = createOffers({ now, ttl: 1000, keep: 5000 });
    const e = o.add('c', 'X', {});
    e.error = 'stale';
    now.t += 500;
    o.issued(o.take('c'), { status: { statusListUri: 'u', index: 1 } });
    assert.equal(e.error, undefined);
    assert.equal(e.state, 'issued');
    now.t += 4999;
    assert.equal(o.find(e.offerId), e);
    now.t += 1;
    assert.equal(o.find(e.offerId), null);
});

test('an offer never redeemed is kept until an hour after it expired', () => {
    const now = clock();
    const o = createOffers({ now, ttl: 1000, keep: 5000 });
    const e = o.add('c', 'X', {});
    now.t += 999;
    assert.equal(o.find(e.offerId).state, 'offered');
    now.t += 1;
    assert.equal(o.find(e.offerId).state, 'expired');
    assert.equal(o.find(e.offerId).ended, 1001000);
    now.t += 4999;
    assert.equal(o.find(e.offerId).state, 'expired');
    now.t += 1;
    assert.equal(o.find(e.offerId), null);
});

test('isSdJwt: an issuer-signed JWT and its disclosures, not an empty or cut-off reply', () => {
    assert.equal(isSdJwt(sdjwt({ vct: 'x' })), true);
    for (const s of ['', 'e30', 'e30.e30', 'e30.e30.sig', '{"error":"x"}', undefined]) {
        assert.equal(isSdJwt(s), false, JSON.stringify(s));
    }
});
