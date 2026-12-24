// SPDX-License-Identifier: Apache-2.0
"use strict";

// NF-6: token verification parity (real signed JWTs via jose) plus flow-JSON
// guards ensuring every data endpoint is wired through the shared verifier.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const jose = require("jose");
const { verifyBearer } = require("./helpers/auth-verify");

const ISSUER = "https://identity.facis.cloud/realms/facis";
const KID = "test-key-1";

let signingKey;
let jwks;
let rogueKey;

test.before(async () => {
    const pair = await jose.generateKeyPair("RS256");
    signingKey = pair.privateKey;
    const publicJwk = await jose.exportJWK(pair.publicKey);
    publicJwk.kid = KID;
    publicJwk.alg = "RS256";
    jwks = { keys: [publicJwk] };

    const roguePair = await jose.generateKeyPair("RS256");
    rogueKey = roguePair.privateKey;
});

async function sign(claims = {}, { key = null, expiresIn = "5m", kid = KID } = {}) {
    return new jose.SignJWT({
        realm_access: { roles: ["data_analyst"] },
        preferred_username: "svc-facis-orce",
        azp: "facis-orce",
        ...claims,
    })
        .setProtectedHeader({ alg: "RS256", kid })
        .setIssuer(claims.iss || ISSUER)
        .setAudience(claims.aud || "facis-ai-insight")
        .setSubject(claims.sub || "svc-account-1")
        .setIssuedAt()
        .setExpirationTime(expiresIn)
        .sign(key || signingKey);
}

test("valid token yields identity with realm_access roles (Keycloak issuer: rolesClaim set)", async () => {
    const token = await sign();
    const result = await verifyBearer({ authorization: `Bearer ${token}`, jwks, issuer: ISSUER, rolesClaim: "realm_access.roles" });
    assert.equal(result.authRejected, false);
    assert.equal(result.identity.sub, "svc-account-1");
    assert.deepEqual(result.identity.roles, ["data_analyst"]);
});

test("default roles claim: top-level roles (guard tokens), strings only", async () => {
    const token = await sign({ realm_access: undefined, roles: ["data_scientist", 42] });
    const result = await verifyBearer({ authorization: `Bearer ${token}`, jwks, issuer: ISSUER });
    assert.equal(result.authRejected, false);
    assert.deepEqual(result.identity.roles, ["data_scientist"]);
});

test("default roles claim ignores Keycloak realm roles", async () => {
    const token = await sign({ realm_access: { roles: ["administrator"] } });
    const result = await verifyBearer({ authorization: `Bearer ${token}`, jwks, issuer: ISSUER });
    assert.deepEqual(result.identity.roles, []);
});

test("missing Authorization header -> 401 missing_authorization", async () => {
    const result = await verifyBearer({ authorization: "", jwks, issuer: ISSUER });
    assert.equal(result.authRejected, true);
    assert.equal(result.statusCode, 401);
    assert.equal(result.code, "missing_authorization");
});

test("expired token -> 401 token_expired (QA test 7 semantics)", async () => {
    const token = await sign({}, { expiresIn: "-2m" });
    const result = await verifyBearer({ authorization: `Bearer ${token}`, jwks, issuer: ISSUER });
    assert.equal(result.authRejected, true);
    assert.equal(result.statusCode, 401);
    assert.equal(result.code, "token_expired");
});

test("token signed by an untrusted key -> 401 invalid_token", async () => {
    const token = await sign({}, { key: rogueKey });
    const result = await verifyBearer({ authorization: `Bearer ${token}`, jwks, issuer: ISSUER });
    assert.equal(result.authRejected, true);
    assert.equal(result.code, "invalid_token");
});

test("wrong issuer -> 401 invalid_token", async () => {
    const token = await sign({ iss: "https://evil.example/realms/facis" });
    const result = await verifyBearer({ authorization: `Bearer ${token}`, jwks, issuer: ISSUER });
    assert.equal(result.authRejected, true);
    assert.equal(result.code, "invalid_token");
});

test("token issued for another application (foreign audience) -> 401 invalid_token (TC-ACC-001)", async () => {
    const token = await sign({ aud: "facis-other-app" });
    const result = await verifyBearer({ authorization: `Bearer ${token}`, jwks, issuer: ISSUER, audience: "facis-ai-insight" });
    assert.equal(result.authRejected, true);
    assert.equal(result.statusCode, 401);
    assert.equal(result.code, "invalid_token");
});

test("malformed bearer token -> 401 invalid_token", async () => {
    const result = await verifyBearer({ authorization: "Bearer not.a.jwt.at.all", jwks, issuer: ISSUER });
    assert.equal(result.authRejected, true);
    assert.equal(result.code, "invalid_token");
});

test("unknown kid -> 401 invalid_token", async () => {
    const token = await sign({}, { kid: "other-key" });
    const result = await verifyBearer({ authorization: `Bearer ${token}`, jwks, issuer: ISSUER });
    assert.equal(result.authRejected, true);
    assert.equal(result.code, "invalid_token");
});

// ---- flow-JSON guards ----

function readFlow(name) {
    const p = path.join(__dirname, "..", "..", "flows", name);
    return JSON.parse(fs.readFileSync(p, "utf8"));
}

const INSIGHT_FLOWS = [
    "ai-insight-anomaly.json",
    "ai-insight-city-status.json",
    "ai-insight-energy-summary.json",
];

test("auth flow: verifier uses jose via libs and returns via link out", () => {
    const flow = readFlow("ai-insight-auth.json");
    const verify = flow.find((n) => n.id === "fn_auth_verify");
    assert.deepEqual(verify.libs, [{ var: "jose", module: "jose" }]);
    const ret = flow.find((n) => n.id === "aiinsight_auth_return");
    assert.equal(ret.mode, "return");
    const prep = flow.find((n) => n.id === "fn_auth_prep");
    assert.match(prep.func, /AI_INSIGHT_AUTH__MODE.*\|\|\s*'verified'/);
    assert.match(prep.func, /mode === 'off'/); // fail-closed guard, not a trust branch
    assert.match(prep.func, /WWW-Authenticate/);
});

test("correlation id propagated + decision event is credential-free", () => {
    const flow = readFlow("ai-insight-auth.json");
    const prep = flow.find((n) => n.id === "fn_auth_prep");
    const verify = flow.find((n) => n.id === "fn_auth_verify");
    assert.match(prep.func, /x-correlation-id/);
    assert.match(prep.func, /X-Correlation-Id/);
    assert.match(prep.func, /emitAuthEvent/);
    assert.match(verify.func, /event: 'ai_insight\.auth'/);
    const evStart = verify.func.indexOf("event: 'ai_insight.auth'");
    const evBlock = verify.func.slice(evStart, verify.func.indexOf("}));", evStart));
    assert.ok(!evBlock.includes("_authToken"), "decision event must not carry the token");
    assert.ok(!evBlock.includes("credentialSubject"), "decision event must not carry VC content");
});

test("every insight POST flow calls the shared verifier, then the shared policy gate", () => {
    for (const name of INSIGHT_FLOWS) {
        const flow = readFlow(name);
        const calls = flow.filter((n) => n.type === "link call");
        const auth = calls.find((n) => n.links.includes("aiinsight_auth_verify_in"));
        const policy = calls.find((n) => n.links.includes("aiinsight_policy_gate_in"));
        assert.ok(auth, `${name}: verifier link call missing`);
        assert.ok(policy, `${name}: policy link call missing`);
        // the verifier runs before the policy gate: auth -> switch -> declare
        // reads -> policy. The auth link call returns on ONE wire (link call
        // nodes have a single output at run time) into a switch on
        // msg.statusCode: refusals (>=400) go to the error response, the rest
        // continues.
        assert.ok(flow.indexOf(auth) < flow.indexOf(policy), `${name}: auth must come before policy`);
        const swAuth = flow.find((n) => n.id === auth.wires[0][0]);
        assert.ok(swAuth && swAuth.type === "switch" && swAuth.property === "statusCode",
            `${name}: auth return routed by a statusCode switch`);
        const declare = flow.find((n) => n.id === swAuth.wires[1][0]);
        assert.ok(declare && declare.type === "function" && declare.func.includes("_lakehouseReads"),
            `${name}: a node must declare msg._lakehouseReads between auth and policy`);
        assert.deepEqual(declare.wires, [[policy.id]], `${name}: declare -> policy`);
        assert.equal(policy.wires.length, 1, "policy link call returns on one wire only");
        const swPolicy = flow.find((n) => n.id === policy.wires[0][0]);
        assert.ok(swPolicy && swPolicy.type === "switch" && swPolicy.property === "statusCode",
            `${name}: policy return routed by a statusCode switch (denied never continues)`);
        assert.deepEqual(swPolicy.rules, [{ t: "gte", v: "400", vt: "num" }, { t: "else" }]);
        assert.equal(swPolicy.checkall, "false");
    }
});

test("policy gate never reads roles from headers (the header-trust mode is removed)", () => {
    // the single shared copy of PolicyAndRateLimit lives in ai-insight-policy.json
    const policyFlow = readFlow("ai-insight-policy.json");
    const policy = policyFlow.find((n) => n.type === "function" && (n.name || "") === "PolicyAndRateLimit");
    assert.ok(policy, "shared policy node missing in ai-insight-policy.json");
    assert.match(policy.func, /if \(msg\.authRejected\)/);
    assert.match(policy.func, /msg\.identity && Array\.isArray\(msg\.identity\.roles\)/);
    assert.ok(!policy.func.includes("authMode") && !policy.func.includes("ROLE_HEADER"),
        "header-trust path removed — identity comes from msg.identity only");
    // NEG-AI-023: the rate-limit window is keyed by the verified subject only
    assert.match(policy.func, /const limiterKey = subject;/);
    // the endpoint flows must not keep a local copy of the gate anymore
    for (const name of INSIGHT_FLOWS) {
        const flow = readFlow(name);
        assert.ok(!flow.find((n) => n.type === "function" && (n.name || "") === "PolicyAndRateLimit"),
            `${name}: local PolicyAndRateLimit copy must be gone`);
    }
});

test("GET /latest and /outputs are gated behind the verifier and the shared role gate", () => {
    for (const [name, httpInId] of [
        ["ai-insight-latest.json", "http_in_insights_latest_v1"],
        ["ai-insight-outputs.json", "http_in_output_by_id_v1"],
    ]) {
        const flow = readFlow(name);
        const httpIn = flow.find((n) => n.id === httpInId);
        const calls = flow.filter((n) => n.type === "link call");
        const auth = calls.find((n) => n.links.includes("aiinsight_auth_verify_in"));
        const rolegate = calls.find((n) => n.links.includes("aiinsight_role_gate_in"));
        assert.ok(auth, `${name}: verifier link call missing`);
        assert.ok(rolegate, `${name}: role-gate link call missing`);
        assert.deepEqual(httpIn.wires, [[auth.id]], `${name}: http in must feed the verifier`);
        // verifier returns on one wire into a statusCode switch; the allow
        // branch continues to the role gate
        const swAuth = flow.find((n) => n.id === auth.wires[0][0]);
        assert.ok(swAuth && swAuth.type === "switch", `${name}: verifier -> statusCode switch`);
        assert.deepEqual(swAuth.wires[1], [rolegate.id], `${name}: verifier allow -> role gate`);
        assert.equal(rolegate.wires.length, 1, "role-gate link call returns on one wire only");
        const swGate = flow.find((n) => n.id === rolegate.wires[0][0]);
        assert.ok(swGate && swGate.type === "switch" && swGate.property === "statusCode",
            `${name}: role-gate return routed by a statusCode switch (denied never continues)`);
    }
    const roleFlow = readFlow("ai-insight-role-gate.json");
    const gate = roleFlow.find((n) => n.type === "function" && (n.name || "") === "RequireVerifiedRole");
    assert.ok(gate, "shared RequireVerifiedRole node missing in ai-insight-role-gate.json");
    assert.match(gate.func, /msg\.authRejected/);
});

test("openapi spec declares bearerAuth and no x-user-roles parameter", () => {
    const flow = readFlow("ai-insight-openapi.json");
    const fn = flow.find((n) => n.type === "function" && (n.func || "").includes("apiSpec"));
    assert.match(fn.func, /bearerAuth/);
    assert.match(fn.func, /Error401/);
    assert.doesNotMatch(fn.func, /UserRolesHeader/);
});
