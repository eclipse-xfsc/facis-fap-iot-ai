// SPDX-License-Identifier: Apache-2.0
// Offers of the local W-Stack's test issuer (issuer.js), and the checks on its API
// token: no network, no cluster, so that they can be tested alone
// (offers.test.js). Local tests only.
//
// An offer lives under two keys:
//   - its pre-authorized code, while a wallet can still redeem it: one redemption
//     only, and never after it expires. The code is taken before the signer is
//     called, so two wallets with the same code can't both get a credential, and
//     an offer whose signing failed stays failed (a retry gets "no offer").
//   - its id, for GET /offers/<id>, as long as the code is valid and for an hour
//     after the offer ended (issued, failed or expired, as its state says): the
//     caller can follow it and read the status entry of its credential, however
//     many offers came after.
// The page's log only shows the last ones.
'use strict';
const crypto = require('crypto');

const OFFER_TTL_MS = 3600000;     // a wallet can redeem an offer for an hour
const KEEP_ENDED_MS = 3600000;    // its outcome can be read for an hour after that
const RECENT = 20;                // entries in the page's log

function createOffers(opts = {}) {
    const now = opts.now || Date.now;
    const ttl = opts.ttl || OFFER_TTL_MS;
    const keep = opts.keep || KEEP_ENDED_MS;
    const byCode = new Map();     // code -> entry, while it can be redeemed
    const byId = new Map();       // offer id -> entry
    const recent = [];            // newest first

    function prune() {
        const t = now();
        for (const [code, e] of byCode) {
            if (e.until > t) continue;
            byCode.delete(code);
            // never redeemed: it ended when it expired
            if (e.state === 'offered') Object.assign(e, { state: 'expired', ended: e.until });
        }
        for (const [id, e] of byId) if ((e.ended || e.until) + keep <= t) byId.delete(id);
    }
    return {
        // a new offer of the credential configuration `id`, with its claims
        add(code, id, claims) {
            prune();
            const e = { id, claims, until: now() + ttl, offerId: crypto.randomUUID(), state: 'offered', created: now() };
            byCode.set(code, e);
            byId.set(e.offerId, e);
            recent.unshift(e);
            recent.length = Math.min(recent.length, RECENT);
            return e;
        },
        // the offer of a code being redeemed, taken out: null when unknown, used or expired
        take(code) {
            prune();
            const e = byCode.get(code);
            if (!e) return null;
            byCode.delete(code);
            return e;
        },
        issued(e, fields) { Object.assign(e, fields, { state: 'issued', ended: now() }); delete e.error; },
        failed(e, error) { Object.assign(e, { state: 'failed', ended: now(), error }); },
        find(offerId) { prune(); return byId.get(offerId) || null; },
        recent() { prune(); return recent; },
    };
}

// The status list entry of an issued SD-JWT VC (Token Status List: status.status_list
// {idx, uri}), read from the issuer-signed part. null when absent or malformed.
function statusOf(sdjwt) {
    try {
        const jwt = String(sdjwt).split('~')[0];
        const claims = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
        const s = claims.status && claims.status.status_list;
        if (!s || !Number.isSafeInteger(s.idx) || s.idx < 0 || typeof s.uri !== 'string') return null;
        return { statusListUri: s.uri, index: s.idx };
    } catch (e) {
        return null;
    }
}

// Whether a signer reply is an SD-JWT VC: an issuer-signed JWT (three base64url
// parts) followed by '~' and its disclosures. Catches an empty or truncated body.
function isSdJwt(s) {
    return typeof s === 'string' && /^[\w-]+\.[\w-]+\.[\w-]+~/.test(s);
}

// The API token from the environment. No API_TOKEN at all: null, the page issues.
// Set but blank, shorter than 32 characters or with whitespace inside: an error,
// never "no token" (a blank file must not leave the offers open).
function apiToken(env) {
    if (!Object.prototype.hasOwnProperty.call(env, 'API_TOKEN')) return null;
    const t = String(env.API_TOKEN).trim();   // a token file usually ends with a newline
    if (t.length < 32 || /\s/.test(t)) throw new Error('API_TOKEN is set but blank, shorter than 32 characters or with whitespace inside');
    return t;
}

// Whether the request carries the token as a Bearer token. Constant-time; false
// when no token is configured.
function bearerOk(token, authorization) {
    if (!token) return false;
    const m = /^Bearer\s+(\S+)$/i.exec(String(authorization || '').trim());
    const given = Buffer.from(m ? m[1] : '');
    const want = Buffer.from(token);
    return given.length === want.length && crypto.timingSafeEqual(given, want);
}

module.exports = { createOffers, statusOf, isSdJwt, apiToken, bearerOk, OFFER_TTL_MS, KEEP_ENDED_MS };
