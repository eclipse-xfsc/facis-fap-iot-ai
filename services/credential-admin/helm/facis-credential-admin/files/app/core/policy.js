// SPDX-License-Identifier: Apache-2.0
// What a signed-in person may do, and what a grant may hold. Pure functions:
// no I/O, so the rules are tested on their own (tests/policy.spec.js).
'use strict';

// The FAP roles (schemas/credentials/facis-common.schema.json, $defs.role) and
// their titles. tests/policy.spec.js checks they match the schema.
const ROLES = {
    administrator: 'Administrator',
    data_engineer: 'Data engineer',
    data_scientist: 'Data scientist',
    data_analyst: 'Data analyst',
    operator: 'Operator'
};
// $defs.purpose is a pattern; the README's starter vocabulary is offered here.
const PURPOSE = /^[a-z][a-z0-9_]{1,48}$/;
const PURPOSES = ['operations', 'analytics', 'research', 'ai_insight', 'maintenance'];
const DID_WEB = /^did:web:[A-Za-z0-9.%-]+(:[A-Za-z0-9._%-]+)*$/;
// Keycloak user ids are UUIDs; anything else is refused before it reaches a URL.
const SUB = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_VALIDITY_DAYS = 366;

// A dot path into a claims object: 'resource_access.client.roles'.
function claimAt(claims, path) {
    let v = claims;
    for (const k of String(path).split('.')) {
        if (!v || typeof v !== 'object' || !Object.prototype.hasOwnProperty.call(v, k)) return undefined;
        v = v[k];
    }
    return v;
}

// The person behind a verified ID token, as this app sees them. null when the
// token carries no usable organisation: such a person can do nothing here.
function principalOf(claims, cfg) {
    if (!claims || typeof claims.sub !== 'string' || !SUB.test(claims.sub)) return null;
    let org = claimAt(claims, cfg.orgClaim);
    if (Array.isArray(org)) org = org.length === 1 ? org[0] : null;   // a person in two organisations is refused
    if (typeof org !== 'string' || !DID_WEB.test(org)) return null;
    const roles = claimAt(claims, cfg.adminRolesClaim);
    const name = typeof claims.name === 'string' && claims.name.trim() ? claims.name.trim()
        : [claims.given_name, claims.family_name].filter((x) => typeof x === 'string' && x).join(' ') || null;
    return {
        sub: claims.sub,
        orgDid: org,
        name,
        email: typeof claims.email === 'string' ? claims.email : null,
        emailVerified: claims.email_verified === true,
        isAdmin: Array.isArray(roles) && roles.includes(cfg.adminRole)
    };
}

// Validates an administrator's grant input. Returns {grant} or {error}.
function validateGrant(input, now) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'a JSON object is required' };
    const roles = input.roles;
    if (!Array.isArray(roles) || roles.length === 0) return { error: 'at least one role is required' };
    if (new Set(roles).size !== roles.length) return { error: 'a role is listed twice' };
    for (const r of roles) if (!Object.prototype.hasOwnProperty.call(ROLES, r)) return { error: 'unknown role: ' + String(r).slice(0, 40) };
    let purposes = input.purposes === undefined || input.purposes === null ? [] : input.purposes;
    if (!Array.isArray(purposes)) return { error: 'purposes must be a list' };
    if (new Set(purposes).size !== purposes.length) return { error: 'a purpose is listed twice' };
    for (const p of purposes) if (typeof p !== 'string' || !PURPOSE.test(p)) return { error: 'invalid purpose: ' + String(p).slice(0, 40) };
    const until = Date.parse(input.validUntil);
    if (!Number.isFinite(until)) return { error: 'validUntil must be a date' };
    if (until <= now) return { error: 'validUntil is in the past' };
    if (until > now + MAX_VALIDITY_DAYS * 86400000) return { error: 'validUntil is more than ' + MAX_VALIDITY_DAYS + ' days away' };
    const order = Object.keys(ROLES);
    return { grant: { roles: [...roles].sort((a, b) => order.indexOf(a) - order.indexOf(b)), purposes: [...purposes].sort(), validUntil: new Date(until).toISOString() } };
}

const sameGrant = (a, b) => !!a && !!b && JSON.stringify([a.roles, a.purposes, a.validUntil]) === JSON.stringify([b.roles, b.purposes, b.validUntil]);

// Whether the grant may be picked up now.
function grantUsable(grant, now) {
    if (!grant || grant.withdrawn) return { ok: false, reason: 'no role has been granted to you' };
    if (Date.parse(grant.validUntil) <= now) return { ok: false, reason: 'your grant has expired: ask your administrator' };
    return { ok: true };
}

// The claims of the role credential (FapIotAiRoleCredential): only what the
// schema allows. The holder's DID comes from the wallet at issuance.
function credentialClaims(principal, grant) {
    const c = { name: principal.name || principal.email, email: principal.email, org_did: principal.orgDid, roles: grant.roles };
    if (grant.purposes.length) c.purposes = grant.purposes;
    return c;
}

// The issuer's status list entry must be on the issuer's own host, at
// /api/status/<integer list>, with a safe integer index (as the connector's
// revocation checks it). Returns {listId, index} or null.
function statusEntry(status, issuerOrigin) {
    if (!status || typeof status !== 'object') return null;
    let u;
    try { u = new URL(status.statusListUri); } catch (e) { return null; }
    let host;
    try { host = new URL(issuerOrigin).host; } catch (e) { return null; }
    if (u.protocol !== 'https:' || u.host !== host || u.search || u.hash) return null;
    const m = /^\/api\/status\/(\d{1,15})$/.exec(u.pathname);
    if (!m || !Number.isSafeInteger(status.index) || status.index < 0) return null;
    return { listId: m[1], index: status.index };
}

module.exports = { ROLES, PURPOSES, SUB, DID_WEB, MAX_VALIDITY_DAYS, claimAt, principalOf, validateGrant, sameGrant, grantUsable, credentialClaims, statusEntry };
