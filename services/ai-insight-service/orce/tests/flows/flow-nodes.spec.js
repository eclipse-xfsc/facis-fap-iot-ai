"use strict";

// Runs the real function-node bodies of the flow JSON (not the mirrors in
// helpers/) for the token verifier and the five role gates, with the DSP
// connector's run-node.js harness: the roles claim, the default required
// roles (any one of the schema roles) and the configured override.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const jose = require("jose");
const { runNode } = require("../../../../dsp-connector/orce/tests/harness/run-node.js");

const FLOWS = path.join(__dirname, "../../flows");
const ISSUER = "https://issuer.example.org";
const KID = "k1";
let privateKey;
let jwks;

test.before(async () => {
    const pair = await jose.generateKeyPair("RS256");
    privateKey = pair.privateKey;
    const jwk = await jose.exportJWK(pair.publicKey);
    jwk.kid = KID;
    jwk.alg = "RS256";
    jwks = { keys: [jwk] };
});

async function token(claims) {
    return new jose.SignJWT(claims)
        .setProtectedHeader({ alg: "RS256", kid: KID })
        .setIssuer(ISSUER)
        .setSubject("subject-1")
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(privateKey);
}

async function verify(claims, env) {
    const r = await runNode(path.join(FLOWS, "ai-insight-auth.json"), "fn_auth_verify", {
        env: env || {},
        libs: { jose },
        msg: { _authToken: await token(claims), _authKid: KID, _authIssuer: ISSUER, _authJwks: jwks, _authOrigPayload: {} },
    });
    assert.equal(r.sent.length, 1);
    return r.sent[0];
}

test("verifier node: default roles claim is the top-level roles (guard tokens), strings only", async () => {
    const m = await verify({ realm_access: { roles: ["data_analyst"] }, roles: ["data_scientist", 7] });
    assert.equal(m.authRejected, false);
    assert.deepEqual([...m.identity.roles], ["data_scientist"]);
});

test("verifier node: AI_INSIGHT_AUTH__ROLES_CLAIM=realm_access.roles reads Keycloak realm roles", async () => {
    const m = await verify({ realm_access: { roles: ["data_analyst"] }, roles: ["administrator"] }, { AI_INSIGHT_AUTH__ROLES_CLAIM: "realm_access.roles" });
    assert.deepEqual([...m.identity.roles], ["data_analyst"]);
});

test("verifier node: a roles claim that is missing or not a list gives no roles", async () => {
    let m = await verify({ roles: "administrator" });
    assert.deepEqual([...m.identity.roles], []);
    m = await verify({}, { AI_INSIGHT_AUTH__ROLES_CLAIM: "a.b.c" });
    assert.equal(m.authRejected, false);
    assert.deepEqual([...m.identity.roles], []);
});

async function prep(env, claims) {
    const r = await runNode(path.join(FLOWS, "ai-insight-auth.json"), "fn_auth_prep", {
        env: env, globalCtx: new Map(),
        msg: { req: { headers: { authorization: "Bearer " + await token(claims || {}) } }, payload: {} },
    });
    return r.result;
}

test("token prep node: without AI_INSIGHT_AUTH__ISSUER or __JWKS_URL every call fails closed (503)", async () => {
    for (const env of [{}, { AI_INSIGHT_AUTH__ISSUER: ISSUER }, { AI_INSIGHT_AUTH__JWKS_URL: "https://issuer.example.org/.well-known/jwks.json" }]) {
        const out = await prep(env);
        const m = out.find((x) => x);
        assert.equal(m.statusCode, 503, JSON.stringify(env));
        assert.match(m.payload.detail, /AI_INSIGHT_AUTH__ISSUER and AI_INSIGHT_AUTH__JWKS_URL/);
        assert.equal(m.authRejected, true);
    }
});

test("token prep node: the audience is required, except with the local opt-out", async () => {
    const env = { AI_INSIGHT_AUTH__ISSUER: ISSUER, AI_INSIGHT_AUTH__JWKS_URL: "https://issuer.example.org/jwks" };
    const m = (await prep(env)).find((x) => x);
    assert.equal(m.statusCode, 503);
    assert.match(m.payload.detail, /AI_INSIGHT_AUTH__AUDIENCE/);
    assert.ok((await prep({ ...env, AI_INSIGHT_AUTH__ALLOW_ANY_AUDIENCE: "true" }))[1]);
});

test("token prep node: the removed off mode is a server misconfiguration (503), logged", async () => {
    const r = await runNode(path.join(FLOWS, "ai-insight-auth.json"), "fn_auth_prep", { env: { AI_INSIGHT_AUTH__MODE: "off" }, globalCtx: new Map(), msg: { req: { headers: {} }, payload: {} } });
    assert.equal(r.result[2].statusCode, 503);
    assert.match(r.result[2].payload.detail, /AI_INSIGHT_AUTH__MODE=off/);
    assert.equal(r.warnings.filter((w) => String(w).includes('"ai_insight.auth"')).length, 1);
});

test("token prep node: with both set, the JWKS is fetched from the configured URL only", async () => {
    const out = await prep({ AI_INSIGHT_AUTH__ISSUER: ISSUER, AI_INSIGHT_AUTH__JWKS_URL: "https://issuer.example.org/.well-known/jwks.json", AI_INSIGHT_AUTH__AUDIENCE: "a" });
    assert.equal(out[1].url, "https://issuer.example.org/.well-known/jwks.json");
});

// The shared policy gate (single copy of the former fn_policy_rate_limit*
// nodes) carries the schema-roles contract on this branch. The shared role
// gate (latest/outputs) keeps this branch's older contract and is tested
// separately at the end of this file.
const GATES = [
    ["ai-insight-policy.json", "fn_policy_gate"],
];
const SCOPE = { "x-agreement-id": "agreement-1", "x-asset-id": "asset-7" };
const READS = [{ layer: "gold", table: "net_grid_hourly", columns: ["hour", "net_grid_kw"] }];

async function gate(file, id, roles, env) {
    const r = await runNode(path.join(FLOWS, file), id, {
        env: Object.assign({ AI_INSIGHT_RATE_LIMIT__ENABLED: "false" }, env || {}),
        globalCtx: new Map(),
        msg: { req: { headers: { ...SCOPE }, query: {}, params: {} }, headers: { ...SCOPE }, payload: {},
            identity: { sub: "subject-" + roles.join("-"), roles, purpose: ["ai_insight"], org_did: "did:web:facis.city.example" },
            authRejected: false,
            // test hook for the OPA gate (mirrors _authJwks in the verifier): allow everything
            _opaClient: async (p, b) => ({ status: 200, body: { result: { allow: true, reason: "ok", columns: (b.input && b.input.columns) || [] } } }),
            _lakehouseReads: READS,
        },
    });
    // sync deny paths return the array; the allow path is async and sends [msg, null, null]
    const outs = r.result != null ? (Array.isArray(r.result) ? r.result : [r.result])
        : (Array.isArray(r.sent[0]) ? r.sent[0] : [r.sent[0]]);
    const denied = outs.find((m) => m && m.statusCode === 403);
    return denied ? { decision: "forbidden", detail: denied.payload && denied.payload.detail } : { decision: "ok" };
}

for (const [file, id] of GATES) {
    test(`role gate ${id}: any one schema role passes, others are refused`, async () => {
        for (const role of ["administrator", "data_scientist", "data_analyst"]) {
            assert.equal((await gate(file, id, [role])).decision, "ok", role);
        }
        const refused = await gate(file, id, ["operator", "data_engineer", "ai_insight_consumer"]);
        assert.equal(refused.decision, "forbidden");
        assert.match(refused.detail, /none of the required roles \(administrator, data_scientist, data_analyst\)/);
    });

    test(`role gate ${id}: a configured list replaces the default`, async () => {
        const env = { AI_INSIGHT_POLICY__REQUIRED_ROLES: '["ai_insight_consumer"]' };
        assert.equal((await gate(file, id, ["ai_insight_consumer"], env)).decision, "ok");
        assert.equal((await gate(file, id, ["data_analyst"], env)).decision, "forbidden");
    });
}

// --- verifier: refusals, and one event with the correlation id each ---------------

async function verifyRaw(msg, env) {
    const r = await runNode(path.join(FLOWS, "ai-insight-auth.json"), "fn_auth_verify", { env: env || {}, libs: { jose }, globalCtx: new Map(),
        msg: { _authKid: KID, _authIssuer: ISSUER, _authJwks: jwks, _authOrigPayload: {}, _authCorrelationId: "corr-1", ...msg } });
    const events = r.warnings.map((w) => { try { return JSON.parse(w); } catch (e) { return {}; } }).filter((e) => e.event === "ai_insight.auth");
    return { m: r.sent[0], events };
}
const custom = (set) => set(new jose.SignJWT({ roles: ["data_analyst"] }).setProtectedHeader({ alg: "RS256", kid: KID }).setSubject("s")).sign(privateKey);

test("verifier node: audience mismatch, expiry, unknown key, JWKS failure: refused, one event each", async () => {
    const good = (t) => t.setIssuer(ISSUER).setIssuedAt().setExpirationTime("5m");
    const cases = [
        [{ _authToken: await custom((t) => good(t).setAudience("another")) }, 401, /aud/],
        [{ _authToken: await custom((t) => t.setIssuer(ISSUER).setAudience("api").setExpirationTime(1000)) }, 401, /expired/],
        [{ _authToken: await custom((t) => good(t).setAudience("api")), _authKid: "zz" }, 401, /unknown signing key/],
        [{ _authToken: "x.y.z", _authJwksFetched: true, statusCode: 500, payload: "down" }, 503, /JWKS/],
    ];
    for (const [msg, status, why] of cases) {
        const { m, events } = await verifyRaw(msg, { AI_INSIGHT_AUTH__AUDIENCE: "api" });
        assert.equal(m.statusCode, status, String(why));
        assert.match(m.payload.detail, why);
        assert.equal(m.authRejected, true);
        assert.equal(events.length, 1, String(why));
        assert.equal(events[0].result, "rejected");
        assert.equal(events[0].correlationId, "corr-1");
    }
});

test("verifier node: accepted is 'authenticated', and the correlation id stays for the gate", async () => {
    const t = await custom((x) => x.setIssuer(ISSUER).setIssuedAt().setExpirationTime("5m").setAudience("api"));
    const { m, events } = await verifyRaw({ _authToken: t }, { AI_INSIGHT_AUTH__AUDIENCE: "api" });
    assert.equal(m.authRejected, false);
    assert.deepEqual(events.map((e) => [e.result, e.sub, e.correlationId]), [["authenticated", "s", "corr-1"]]);
    assert.equal(m._authCorrelationId, "corr-1");
    assert.ok(!JSON.stringify(events).includes(t), "never the token");
});

for (const [file, id] of GATES) {
    test(`role gate ${id}: logs its decision once, with the correlation id; nothing when already rejected`, async () => {
        const run = async (over) => {
            const r = await runNode(path.join(FLOWS, file), id, { env: { AI_INSIGHT_RATE_LIMIT__ENABLED: "false" }, globalCtx: new Map(),
                msg: { req: { headers: { ...SCOPE }, query: {}, params: {} }, headers: { ...SCOPE }, payload: {}, _authCorrelationId: "corr-2", authRejected: false,
                    _opaClient: async (p, b) => ({ status: 200, body: { result: { allow: true, reason: "ok", columns: (b.input && b.input.columns) || [] } } }),
                    _lakehouseReads: READS, ...over } });
            return r.warnings.map((w) => { try { return JSON.parse(w); } catch (e) { return {}; } }).filter((e) => e.event === "ai_insight.decision");
        };
        const [yes, ...more] = await run({ identity: { sub: "s", roles: ["data_analyst"] } });
        assert.equal(more.length, 0);
        assert.deepEqual([yes.result, yes.correlationId, yes.sub], ["allowed", "corr-2", "s"]);
        const [no] = await run({ identity: { sub: "s", roles: ["operator"] } });
        assert.equal(no.result, "denied");
        assert.match(no.code, /required roles/);
        assert.deepEqual(await run({ authRejected: true, identity: null, statusCode: 401, payload: { detail: "x" } }), []);
    });
}

// --- shared role gate (latest/outputs): this branch's own contract ----------
// default required role ai_insight_consumer, ALL listed roles required,
// dev-only _authMode=off branch, no decision event logged.

const ROLE_FILE = "ai-insight-role-gate.json";
const ROLE_ID = "fn_role_gate";

async function roleGate(over, env) {
    const r = await runNode(path.join(FLOWS, ROLE_FILE), ROLE_ID, {
        env: Object.assign({ AI_INSIGHT_RATE_LIMIT__ENABLED: "false" }, env || {}),
        globalCtx: new Map(),
        msg: { req: { headers: { ...SCOPE }, query: {}, params: {} }, headers: { ...SCOPE }, payload: {}, _authCorrelationId: "corr-3", authRejected: false, ...over },
    });
    const outs = r.result != null ? (Array.isArray(r.result) ? r.result : [r.result]) : r.sent;
    return { outs, warnings: r.warnings };
}

test("role gate fn_role_gate: default accepts any AI role (not all), others refused", async () => {
    // any ONE of the default roles passes — requiring all of them would 403
    // everybody once the chart default lists three roles
    for (const role of ["administrator", "data_scientist", "data_analyst"]) {
        const ok = await roleGate({ identity: { sub: "s", roles: [role] } });
        assert.ok(ok.outs[0] && !ok.outs[0].statusCode, role + " passes");
    }
    const denied = await roleGate({ identity: { sub: "s", roles: ["ai_insight_consumer", "operator"] } });
    assert.equal(denied.outs[1] && denied.outs[1].statusCode, 403);
    assert.match(denied.outs[1].payload.detail, /none of the required roles/);
});

test("role gate fn_role_gate: a configured list replaces the default", async () => {
    const ok = await roleGate({ identity: { sub: "s", roles: ["data_analyst"] } }, { AI_INSIGHT_POLICY__REQUIRED_ROLES: '["data_analyst"]' });
    assert.ok(ok.outs[0] && !ok.outs[0].statusCode);
});

test("role gate fn_role_gate: authRejected passes through on the deny output, _authMode=off allows (dev branch)", async () => {
    const rej = await roleGate({ authRejected: true, identity: null, statusCode: 401 });
    assert.equal(rej.outs[1] && rej.outs[1].statusCode, 401);
    assert.ok(!rej.outs[0]);
    const off = await roleGate({ identity: { sub: "s", roles: [] }, _authMode: "off" });
    assert.ok(off.outs[0] && !off.outs[0].statusCode, "off mode allows without roles");
    assert.equal(off.warnings.length, 0, "this gate logs no decision event");
});
