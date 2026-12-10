// SPDX-License-Identifier: Apache-2.0
"use strict";

// Mirror of the token-verify pipeline in flows/ai-insight-auth.json
// (prep + jose.jwtVerify), for parity testing with real signed JWTs.

const jose = require("jose");

function authError(code, detail) {
    return {
        authRejected: true,
        statusCode: 401,
        wwwAuthenticate: 'Bearer error="' + code + '"',
        code,
        payload: { detail },
    };
}

async function verifyBearer(options = {}) {
    const {
        authorization = "",
        jwks = { keys: [] },
        issuer,
        audience = null,
        rolesClaim = "roles",
    } = options;

    const m = /^Bearer\s+(.+)$/i.exec(String(authorization).trim());
    if (!m) {
        return authError("missing_authorization", "Authorization: Bearer <access token> is required");
    }
    const token = m[1];

    let header;
    let payload;
    try {
        const parts = token.split(".");
        if (parts.length !== 3) throw new Error("not a JWS");
        header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
        payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    } catch (_) {
        return authError("invalid_token", "malformed bearer token");
    }

    if (payload.iss !== issuer) {
        return authError("invalid_token", "unexpected token issuer");
    }

    const jwk = (jwks.keys || []).find((k) => !header.kid || k.kid === header.kid);
    if (!jwk) {
        return authError("invalid_token", "unknown signing key");
    }

    try {
        const key = await jose.importJWK(jwk, jwk.alg || "RS256");
        const opts = { issuer, clockTolerance: 5 };
        if (audience) opts.audience = audience;
        const verified = await jose.jwtVerify(token, key, opts);
        const claims = verified.payload;
        // Same as the flow: a dot path into the claims (AI_INSIGHT_AUTH__ROLES_CLAIM).
        const rolesValue = String(rolesClaim || "roles").split(".")
            .reduce((o, k) => (o && typeof o === "object" ? o[k] : undefined), claims);
        const roles = Array.isArray(rolesValue) ? rolesValue.filter((r) => typeof r === "string") : [];
        // Same as the flow: purpose and org_did ride along for the policy engine.
        const purposeValue = claims.purpose;
        const purpose = Array.isArray(purposeValue) ? purposeValue.filter((p) => typeof p === "string") : (typeof purposeValue === "string" ? [purposeValue] : []);
        const orgDid = typeof claims.org_did === "string" ? claims.org_did : null;
        return {
            authRejected: false,
            identity: {
                sub: claims.sub || null,
                username: claims.preferred_username || null,
                client: claims.azp || null,
                roles,
                purpose,
                org_did: orgDid,
            },
        };
    } catch (e) {
        if (e && e.code === "ERR_JWT_EXPIRED") {
            return authError("token_expired", "access token expired");
        }
        if (e && e.code === "ERR_JWT_CLAIM_VALIDATION_FAILED") {
            return authError("invalid_token", "token claim validation failed: " + (e.claim || "unknown"));
        }
        return authError("invalid_token", "token signature verification failed");
    }
}

module.exports = { verifyBearer };
