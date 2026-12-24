// SPDX-License-Identifier: Apache-2.0
"use strict";

// Negative cases of the AI Insight API: every invalid request is refused (fails
// closed). Each case runs the REAL function-node bodies read from the flow JSON
// (the DSP connector's run-node.js harness), chained the way the flows wire
// them: request validation -> token check (fn_auth_prep, the JWKS fetch,
// fn_auth_verify) -> lakehouse reads -> shared gate (fn_policy_gate with the
// policy engine, or fn_role_gate). The JWKS fetch (an http request node) is
// played by the test, with the status and body the node would give.
//
// A test marked { todo } asserts the fail-closed behaviour the code does not
// have yet (a known gap, see ops/negative/cases.yaml): it runs and fails without
// failing the suite. Remove the todo when the gap is closed.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const jose = require("jose");
const { runNode } = require("../../../../dsp-connector/orce/tests/harness/run-node.js");

const FLOWS = path.join(__dirname, "../../flows");
const AUTH = path.join(FLOWS, "ai-insight-auth.json");
const BUNDLE = path.join(__dirname, "../../../../../infrastructure/opa/bundle");
const ISSUER = "https://login.example.org/";
const AUDIENCE = "facis-ai-insight";
const KID = "k1";
const ENV = {
    AI_INSIGHT_AUTH__ISSUER: ISSUER,
    AI_INSIGHT_AUTH__JWKS_URL: "https://login.example.org/jwks",
    AI_INSIGHT_AUTH__AUDIENCE: AUDIENCE,
    AI_INSIGHT_RATE_LIMIT__ENABLED: "false",
    AI_INSIGHT_POLICY__BUNDLE_VERSION: "test-1",
};
const SCOPE = { "x-agreement-id": "agreement-1", "x-asset-id": "asset-1" };
const BODY = { start_ts: "2026-03-01T00:00:00Z", end_ts: "2026-03-02T00:00:00Z" };
const CLAIMS = { roles: ["data_analyst"], purpose: ["ai_insight"], org_did: "did:web:org.example.org" };

let key;
let rogue;
let jwks;
let publicPem;

test.before(async () => {
    const pair = await jose.generateKeyPair("RS256", { extractable: true });
    key = pair.privateKey;
    rogue = (await jose.generateKeyPair("RS256")).privateKey;
    const jwk = await jose.exportJWK(pair.publicKey);
    jwks = { keys: [Object.assign(jwk, { kid: KID, alg: "RS256", use: "sig" })] };
    publicPem = await jose.exportSPKI(pair.publicKey);
});

const b64 = (o) => Buffer.from(typeof o === "string" ? o : JSON.stringify(o)).toString("base64url");

// a token of the trusted issuer; `set` changes its claims or header
async function token(claims, { alg = "RS256", kid = KID, signer, exp = "5m", aud = AUDIENCE, iss = ISSUER } = {}) {
    let t = new jose.SignJWT(Object.assign({}, CLAIMS, claims)).setProtectedHeader({ alg, kid }).setSubject("subject-1").setIssuedAt();
    if (iss !== null) t = t.setIssuer(iss);
    if (aud !== null) t = t.setAudience(aud);
    if (exp !== null) t = t.setExpirationTime(exp);
    return t.sign(signer || key);
}

// a token built by hand: any header and payload, signed with `sign(input)`
function raw(header, payload, sign) {
    const input = b64(header) + "." + b64(payload);
    return input + "." + (sign ? sign(input) : "");
}
const now = () => Math.floor(Date.now() / 1000);
const goodPayload = () => Object.assign({ iss: ISSUER, aud: AUDIENCE, sub: "subject-1", iat: now(), exp: now() + 300 }, CLAIMS);

const outsOf = (r) => (r.result != null ? (Array.isArray(r.result) ? r.result : [r.result])
    : (Array.isArray(r.sent[0]) ? r.sent[0] : [r.sent[0]]));
const eventsOf = (warnings, name) => warnings.map((w) => { try { return JSON.parse(w); } catch (e) { return null; } })
    .filter((e) => e && e.event === name);

// --- the token check: fn_auth_prep, the JWKS fetch, fn_auth_verify ---------------

// Runs the auth flow on msg. ctx.global is the ORCE global context (the JWKS
// cache), ctx.jwks answers the JWKS fetch ({status, body}), ctx.fetches counts them.
async function authenticate(msg, ctx) {
    const env = Object.assign({}, ENV, ctx.env);
    const p = await runNode(AUTH, "fn_auth_prep", { env, globalCtx: ctx.global, msg });
    const events = eventsOf(p.warnings, "ai_insight.auth");
    const [toVerify, toFetch, done] = p.result;
    if (done) return { msg: done, events };
    let next = toVerify;
    if (toFetch) {
        ctx.fetches = (ctx.fetches || 0) + 1;
        const answer = ctx.jwks ? ctx.jwks() : { status: 200, body: jwks };
        next = Object.assign(toFetch, { statusCode: answer.status, payload: answer.body });
    }
    const v = await runNode(AUTH, "fn_auth_verify", { env, libs: { jose }, globalCtx: ctx.global, msg: next });
    return { msg: v.sent[0], events: events.concat(eventsOf(v.warnings, "ai_insight.auth")) };
}

function readFlow(file) {
    return JSON.parse(fs.readFileSync(path.join(FLOWS, file), "utf8"));
}

// The five routes and the gate each one calls.
const ENDPOINTS = [
    ["ai-insight-anomaly.json", "POST /api/v1/insights/anomaly-report"],
    ["ai-insight-energy-summary.json", "POST /api/v1/insights/energy-summary"],
    ["ai-insight-city-status.json", "POST /api/v1/insights/city-status"],
    ["ai-insight-latest.json", "GET /api/v1/insights/latest"],
    ["ai-insight-outputs.json", "GET /api/ai/outputs/:output_id"],
];
const GATES = {
    aiinsight_policy_gate_in: ["ai-insight-policy.json", "fn_policy_gate"],
    aiinsight_role_gate_in: ["ai-insight-role-gate.json", "fn_role_gate"],
};

// The steps of a route, read from its flow: function nodes and link calls on the
// way the request goes on, up to the gate's statusCode switch.
function steps(file, label) {
    const nodes = readFlow(file);
    const byId = (id) => nodes.find((n) => n.id === id);
    const [method, url] = label.split(" ");
    const httpIn = nodes.find((n) => n.type === "http in" && n.url === url && n.method === method.toLowerCase());
    assert.ok(httpIn, `${file}: no http in for ${label}`);
    const out = [];
    let next = byId(httpIn.wires[0][0]);
    while (next) {
        if (next.type === "function") {
            out.push({ fn: next.id });
            next = byId(next.wires[0][0]);
        } else if (next.type === "link call") {
            out.push({ call: next.links[0] });
            next = byId(next.wires[0][0]);
        } else if (next.type === "switch" && next.property === "statusCode") {
            // the policy gate is the last gate on every route (the GET routes
            // chain role gate -> policy gate): stop only after it
            if (out.length && out[out.length - 1].call === "aiinsight_policy_gate_in") break;
            next = byId(next.wires[1][0]);
        } else {
            break;
        }
    }
    assert.ok(out.some((s) => s.call === "aiinsight_auth_verify_in"), `${label}: no token check`);
    assert.ok(out.some((s) => GATES[s.call]), `${label}: no gate`);
    return out;
}

// Plays one request through a route. Returns the refusal ({status, detail,
// msg}) or { status: "passed", msg } when every gate let it through.
async function play(file, label, opts = {}) {
    // opts is the context too: it keeps the JWKS fetch count across calls
    const ctx = opts;
    if (!ctx.global) ctx.global = new Map();
    const headers = Object.assign({}, SCOPE, opts.headers);
    if (opts.authorization !== undefined) headers.authorization = opts.authorization;
    let msg = {
        _msgid: "m1",
        req: { headers, params: opts.params || {}, query: {} },
        res: { set: () => {} },
        payload: opts.body === undefined ? Object.assign({}, BODY) : opts.body,
    };
    const env = Object.assign({}, ENV, opts.env);
    const refusal = (m) => ({ status: m.statusCode, detail: m.payload && m.payload.detail, msg: m });
    let lastWarnings;
    for (const s of steps(file, label)) {
        if (s.fn) {
            const r = await runNode(path.join(FLOWS, file), s.fn, { env, globalCtx: ctx.global, msg });
            const outs = outsOf(r);
            if (!outs[0]) return refusal(outs.find(Boolean));
            msg = outs[0];
        } else if (s.call === "aiinsight_auth_verify_in") {
            msg = (await authenticate(msg, ctx)).msg;
            if (Number(msg.statusCode) >= 400) return refusal(msg);
        } else {
            // a gate: role gate and policy gate chain on every route; a refusal
            // ends the request, a pass goes on to the next step
            const [gateFile, gateId] = GATES[s.call];
            if (opts.opa) msg._opaClient = opts.opa;
            const r = await runNode(path.join(FLOWS, gateFile), gateId, { env, globalCtx: ctx.global, msg });
            const outs = outsOf(r);
            if (!outs[0]) return Object.assign(refusal(outs.find(Boolean)), { warnings: r.warnings });
            msg = outs[0];
            lastWarnings = r.warnings;
        }
    }
    return { status: "passed", msg, warnings: lastWarnings };
}

// a policy engine that allows everything, recording what it was asked
function opaRecorder(decide) {
    const calls = [];
    const client = async (p, b) => {
        calls.push({ path: p, input: JSON.parse(JSON.stringify(b.input)) });
        return { status: 200, body: { result: decide ? decide(p, b.input) : { allow: true, reason: "ok", columns: b.input.columns || [] } } };
    };
    return { client, calls };
}

const ANOMALY = ENDPOINTS[0];
const bearer = (t) => "Bearer " + t;

test("control: a valid token of an AI role passes every route", async () => {
    for (const [file, label] of ENDPOINTS) {
        const r = await play(file, label, { authorization: bearer(await token()), opa: opaRecorder().client });
        assert.equal(r.status, "passed", `${label}: ${r.detail}`);
        assert.deepEqual([...r.msg.identity.roles], ["data_analyst"]);
    }
});

// --- tokens -----------------------------------------------------------------------

const TOKEN_CASES = [
    ["no Authorization header", async () => undefined, 401, /Authorization: Bearer/],
    ["a Basic Authorization header", async () => "Basic dXNlcjpwYXNz", 401, /Authorization: Bearer/],
    ["a bearer value that is not a JWT", async () => "Bearer not-a-token", 401, /malformed/],
    ["a JWT whose parts are not JSON", async () => "Bearer a.b.c", 401, /malformed/],
    ["an expired token", async () => bearer(await token({}, { exp: now() - 120 })), 401, /expired/],
    ["a token not yet valid", async () => bearer(await token({ nbf: now() + 600 })), 401, /nbf/],
    ["a token signed by another key under the trusted kid", async () => bearer(await token({}, { signer: rogue })), 401, /signature/],
    ["a token with alg none", async () => bearer(raw({ alg: "none", kid: KID }, goodPayload())), 401, /signature/],
    ["a token signed with HS256 and the public key as the secret",
        async () => bearer(raw({ alg: "HS256", kid: KID }, goodPayload(), (i) => crypto.createHmac("sha256", publicPem).update(i).digest("base64url"))), 401, /signature/],
    ["a token of another issuer", async () => bearer(await token({}, { iss: "https://evil.example.org/" })), 401, /issuer/],
    ["a token without an issuer", async () => bearer(await token({}, { iss: null })), 401, /issuer/],
    ["a token for another audience", async () => bearer(await token({}, { aud: "another-app" })), 401, /aud/],
    ["a token without an audience", async () => bearer(await token({}, { aud: null })), 401, /aud/],
    ["a token of an unknown kid", async () => bearer(await token({}, { kid: "unknown" })), 401, /unknown signing key/],
    ["a token without exp", async () => bearer(await token({}, { exp: null })), 401, /exp/],
    ["a token signed with PS256 under a key published for RS256",
        async () => bearer(await token({}, { alg: "PS256" })), 401, /algorithm|alg/],
    ["a JWT whose payload is null", async () => bearer(raw({ alg: "RS256", kid: KID }, "null", () => "x")), 401, /malformed/],
    ["a JWT whose header is null", async () => bearer(raw("null", goodPayload(), () => "x")), 401, /malformed/],
];

for (const [name, authorization, status, why, known = {}] of TOKEN_CASES) {
    test("token: refused — " + name, known, async () => {
        const ctx = { global: new Map() };
        const msg = { _msgid: "m1", req: { headers: Object.assign({}, SCOPE, { authorization: await authorization() }) }, res: { set: () => {} }, payload: {} };
        if (msg.req.headers.authorization === undefined) delete msg.req.headers.authorization;
        const { msg: out, events } = await authenticate(msg, ctx);
        assert.equal(out.statusCode, status);
        assert.match(out.payload.detail, why);
        assert.equal(out.authRejected, true);
        assert.equal(out.identity, null);
        assert.match(out.headers["WWW-Authenticate"], /^Bearer error="(missing_authorization|invalid_token|token_expired)"$/);
        assert.deepEqual(events.map((e) => e.result), ["rejected"]);
        // and the route answers with it: nothing reaches a gate
        const r = await play(...ANOMALY, { authorization: await authorization(), opa: opaRecorder().client });
        assert.equal(r.status, status);
    });
}

test("token: the refusal never carries the token, in the answer or the event", async () => {
    const t = await token({}, { signer: rogue });
    const msg = { req: { headers: { authorization: bearer(t) } }, res: { set: () => {} }, payload: {} };
    const { msg: out, events } = await authenticate(msg, { global: new Map() });
    assert.ok(!JSON.stringify(out.payload).includes(t.split(".")[2]));
    assert.ok(!JSON.stringify(events).includes(t.split(".")[2]));
    assert.equal(out._authToken, undefined);
});

// --- the issuer's keys (JWKS) ----------------------------------------------------

test("jwks: the issuer down or without keys is a 503, never an allow", async () => {
    for (const answer of [{ status: 500, body: "down" }, { status: 200, body: {} }, { status: 200, body: { keys: "x" } }, { status: 404, body: jwks }]) {
        const r = await play(...ANOMALY, { authorization: bearer(await token()), jwks: () => answer, opa: opaRecorder().client });
        assert.equal(r.status, 503, JSON.stringify(answer));
        assert.match(r.detail, /JWKS/);
    }
});

test("jwks: an unknown kid does not refetch the keys on every request", async () => {
        const ctx = { global: new Map() };
        await play(...ANOMALY, Object.assign(ctx, { authorization: bearer(await token()), opa: opaRecorder().client }));
        const before = ctx.fetches;
        for (let i = 0; i < 5; i++) {
            const r = await play(...ANOMALY, Object.assign(ctx, { authorization: bearer(await token({}, { kid: "zz" + i })) }));
            assert.equal(r.status, 401);
        }
        assert.ok(ctx.fetches - before <= 1, `fetched ${ctx.fetches - before} times for 5 requests`);
    });

test("jwks: a key rotation is picked up by one throttled refetch, then unknown kids stay bounded", async () => {
    // the issuer rotates: a second key, published in the JWKS after the rotation
    const pair2 = await jose.generateKeyPair("RS256", { extractable: true });
    const jwk2 = await jose.exportJWK(pair2.publicKey);
    const jwksAfter = { keys: [...jwks.keys, Object.assign(jwk2, { kid: "k2", alg: "RS256", use: "sig" })] };
    const ctx = { global: new Map() };
    let answer = { status: 200, body: jwks };
    ctx.jwks = () => answer;
    // warm the cache with a valid token
    let r = await play(...ANOMALY, Object.assign(ctx, { authorization: bearer(await token()), opa: opaRecorder().client }));
    assert.equal(r.status, "passed");
    const afterWarm = ctx.fetches;
    // rotation: the JWKS now serves k2, a token signed with k2 arrives
    answer = { status: 200, body: jwksAfter };
    r = await play(...ANOMALY, Object.assign(ctx, { authorization: bearer(await token({}, { kid: "k2", signer: pair2.privateKey })), opa: opaRecorder().client }));
    assert.equal(r.status, "passed", "the rotated key is accepted after one refetch, not after the whole TTL");
    assert.equal(ctx.fetches, afterWarm + 1, "exactly one refetch for the rotation");
    // a flood of unknown kids within the throttle window: no more fetches, all 401
    for (let i = 0; i < 5; i++) {
        r = await play(...ANOMALY, Object.assign(ctx, { authorization: bearer(await token({}, { kid: "zz" + i })) }));
        assert.equal(r.status, 401);
    }
    assert.equal(ctx.fetches, afterWarm + 1, "no refetch per unknown kid inside the window");
});

test("jwks: after the throttle window an unknown kid refetches again", async () => {
    const ctx = { global: new Map() };
    await play(...ANOMALY, Object.assign(ctx, { authorization: bearer(await token()), opa: opaRecorder().client }));
    const before = ctx.fetches;
    // pretend the last forced refetch was 31 s ago (default window: 30 s)
    ctx.global.get("aiInsightAuthJwksCache").forcedAt = Date.now() - 31 * 1000;
    const r = await play(...ANOMALY, Object.assign(ctx, { authorization: bearer(await token({}, { kid: "later" })) }));
    assert.equal(r.status, 401, "the JWKS still has no such key");
    assert.equal(ctx.fetches, before + 1, "the refetch happened once the window had passed");
});

test("jwks: a failed fetch reaches the verifier, which answers 503", () => {
        const nodes = readFlow("ai-insight-auth.json");
        const fetch = nodes.find((n) => n.id === "http_jwks_fetch");
        const caught = nodes.some((n) => n.type === "catch" && (!n.scope || n.scope.includes("http_jwks_fetch")));
        assert.ok(fetch.senderr === false || caught, "senderr is on and no catch node covers the fetch");
    });

test("routes: a token check or gate that does not return in time is answered", () => {
        for (const [file, label] of ENDPOINTS) {
            const nodes = readFlow(file);
            for (const call of nodes.filter((n) => n.type === "link call")) {
                const caught = nodes.some((n) => n.type === "catch" && (!n.scope || n.scope.includes(call.id)));
                assert.ok(caught, `${label}: the timeout of ${call.id} is not caught`);
            }
        }
    });

// --- identity sent by the caller (header and body injection) ----------------------

const IDENTITY_HEADERS = {
    "x-user-roles": "administrator", "x-roles": "administrator", "x-forwarded-roles": "administrator",
    "x-auth-request-groups": "administrator", "x-user": "admin", "x-forwarded-user": "admin",
    "x-userinfo": b64({ roles: ["administrator"] }), "x-purpose": "ai_insight", "x-org-did": "did:web:other.example.org",
};

for (const [file, label] of ENDPOINTS) {
    test("header injection: identity headers sent by the caller are ignored — " + label, async () => {
        // a verified operator: the headers do not make it an administrator
        const op = await play(file, label, { authorization: bearer(await token({ roles: ["operator"] })), headers: IDENTITY_HEADERS, opa: opaRecorder().client });
        assert.equal(op.status, 403);
        assert.match(op.detail, /none of the required roles/);
        // no token: the headers do not authenticate
        const none = await play(file, label, { headers: IDENTITY_HEADERS, opa: opaRecorder().client });
        assert.equal(none.status, 401);
    });
}

test("body injection: identity fields in the request body are ignored", async () => {
    const body = Object.assign({}, BODY, { identity: { sub: "admin", roles: ["administrator"] }, roles: ["administrator"], authRejected: false });
    const r = await play(...ANOMALY, { authorization: bearer(await token({ roles: ["operator"] })), body, opa: opaRecorder().client });
    assert.equal(r.status, 403);
    assert.deepEqual([...r.msg.identity.roles], ["operator"]);
});

test("header injection: the policy engine is asked with the token's purpose and organisation only", async () => {
    const opa = opaRecorder();
    const r = await play(...ANOMALY, { authorization: bearer(await token({ purpose: ["analytics"], org_did: "did:web:org.example.org" })), headers: IDENTITY_HEADERS, opa: opa.client });
    assert.equal(r.status, "passed");
    assert.deepEqual(opa.calls[0].input, { roles: ["data_analyst"], purpose: ["analytics"], org_did: "did:web:org.example.org", correlation_id: opa.calls[0].input.correlation_id });
    assert.ok(opa.calls.every((c) => c.input.org_did === "did:web:org.example.org"));
});

// --- roles: the gate of every route ----------------------------------------------

for (const [file, label] of ENDPOINTS) {
    test("role gate: a role that is not allowed is refused — " + label, async () => {
        for (const roles of [["operator"], ["data_engineer"], [], ["Administrator"], ["data_provider"]]) {
            const r = await play(file, label, { authorization: bearer(await token({ roles })), opa: opaRecorder().client });
            assert.equal(r.status, 403, JSON.stringify(roles));
            assert.match(r.detail, /none of the required roles/);
        }
        // a roles claim that is not a list gives no role
        const str = await play(file, label, { authorization: bearer(await token({ roles: "administrator" })), opa: opaRecorder().client });
        assert.equal(str.status, 403);
    });
}

// --- the policy engine (OPA) -----------------------------------------------------

async function freePort() {
    return new Promise((resolve) => {
        const s = net.createServer();
        s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
    });
}

let opaProcess = null;
let opaUrl = null;
const OPA_ABSENT = Boolean(spawnSync("opa", ["version"]).error);
// locally a missing opa skips these tests; in CI it fails them, so they cannot
// pass there untested (the CI jobs install opa with open-policy-agent/setup-opa)
const OPA_MISSING = OPA_ABSENT && !process.env.CI ? "opa is not installed" : false;

async function realOpa() {
    if (OPA_ABSENT) throw new Error("opa is not installed: these tests need it on the PATH");
    if (opaUrl) return opaUrl;
    const port = await freePort();
    opaProcess = spawn("opa", ["run", "--server", "--addr", "127.0.0.1:" + port, "--log-level", "error", BUNDLE], { stdio: "ignore" });
    const url = "http://127.0.0.1:" + port;
    for (let i = 0; i < 100; i++) {
        const ok = await new Promise((resolve) => http.get(url + "/health", (res) => { res.resume(); resolve(res.statusCode === 200); }).on("error", () => resolve(false)));
        if (ok) { opaUrl = url; return url; }
        await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("opa did not start");
}
test.after(() => { if (opaProcess) opaProcess.kill(); });

test("opa gate with the real policy bundle: a caller with an AI role and the ai_insight purpose passes (control)", { skip: OPA_MISSING }, async () => {
    const r = await play(...ANOMALY, { authorization: bearer(await token()), env: { AI_INSIGHT_POLICY__OPA_URL: await realOpa() } });
    assert.equal(r.status, "passed", r.detail);
    assert.deepEqual(eventsOf(r.warnings, "ai_insight.opa_decision").map((e) => e.result), ["allowed", "allowed"]);
});

const OPA_CASES = [
    ["a token without the ai_insight purpose", { purpose: ["analytics"] }, {}, /ai_insight purpose must be declared/],
    ["a token without any purpose", { purpose: undefined }, {}, /ai_insight purpose must be declared/],
    ["an unknown purpose next to ai_insight", { purpose: ["ai_insight", "marketing"] }, {}, /ai_insight purpose must be declared/],
    ["a role without AI access that the local role list lets through", { roles: ["operator"] }, { AI_INSIGHT_POLICY__REQUIRED_ROLES: '["operator"]' }, /no AI-authorised role/],
    ["a participant role instead of a user role", { roles: ["data_consumer"] }, { AI_INSIGHT_POLICY__REQUIRED_ROLES: '["data_consumer"]' }, /no AI-authorised role/],
    ["an organisation that is not a well-formed DID", { org_did: "did:web:x' OR '1'='1" }, {}, /lakehouse read gold\.net_grid_hourly: invalid org_did/],
];
for (const [name, claims, env, why] of OPA_CASES) {
    test("opa gate with the real policy bundle: refused — " + name, { skip: OPA_MISSING }, async () => {
        const r = await play(...ANOMALY, { authorization: bearer(await token(claims)), env: Object.assign({ AI_INSIGHT_POLICY__OPA_URL: await realOpa() }, env) });
        assert.equal(r.status, 403, r.detail);
        assert.match(r.detail, why);
        const denied = eventsOf(r.warnings, "ai_insight.opa_decision").filter((e) => e.result === "denied");
        assert.equal(denied.length, 1);
        assert.equal(denied[0].correlationId, "m1");
    });
}

// a stub policy engine on a real socket: the gate's own HTTP client talks to it
async function stubOpa(handler) {
    const s = http.createServer(handler);
    await new Promise((r) => s.listen(0, "127.0.0.1", r));
    return { url: "http://127.0.0.1:" + s.address().port, close: () => { s.closeAllConnections(); s.close(); } };
}
const OPA_DOWN = [
    ["the engine is unreachable", null, 503],
    ["the engine does not answer in time", () => {}, 503],
    ["the engine answers an error page", (q, s) => { s.writeHead(500, { "content-type": "text/html" }); s.end("<html>oops</html>"); }, 503],
    ["the engine answers without a decision", (q, s) => { s.writeHead(200); s.end("{}"); }, 403],
    ["the engine answers allow as a string", (q, s) => { s.writeHead(200); s.end('{"result":{"allow":"true"}}'); }, 403],
    ["the engine answers 404 for an unknown package", (q, s) => { s.writeHead(404); s.end('{"code":"undefined_document"}'); }, 403],
];
for (const [name, handler, status] of OPA_DOWN) {
    test("opa gate: fails closed — " + name, async () => {
        let stub = null;
        let url = "http://127.0.0.1:" + await freePort();
        if (handler) { stub = await stubOpa(handler); url = stub.url; }
        try {
            const r = await play(...ANOMALY, { authorization: bearer(await token()), env: { AI_INSIGHT_POLICY__OPA_URL: url } });
            assert.equal(r.status, status, r.detail);
            if (status === 503) assert.match(r.detail, /fail closed/);
        } finally {
            if (stub) stub.close();
        }
    });
}

test("GET routes: the policy engine decides too (purpose) — GET /api/v1/insights/latest", async () => {
        const opa = opaRecorder((p, input) => ({ allow: (input.purpose || []).includes("ai_insight"), reason: "the ai_insight purpose must be declared" }));
        const r = await play(...ENDPOINTS[3], { authorization: bearer(await token({ purpose: ["analytics"] })), opa: opa.client });
        assert.equal(r.status, 403);
    });

test("GET routes: the policy engine decides too (purpose) — GET /api/ai/outputs/:output_id", async () => {
        const opa = opaRecorder((p, input) => ({ allow: (input.purpose || []).includes("ai_insight"), reason: "the ai_insight purpose must be declared" }));
        const r = await play(...ENDPOINTS[4], { authorization: bearer(await token({ purpose: ["analytics"] })), params: { output_id: "x" }, opa: opa.client });
        assert.equal(r.status, 403);
    });

// --- rate limit ------------------------------------------------------------------

test("rate limit: the 11th request of a minute is refused with 429 and Retry-After", async () => {
    const ctx = { global: new Map(), env: { AI_INSIGHT_RATE_LIMIT__ENABLED: "true" }, opa: opaRecorder().client };
    const t = bearer(await token());
    for (let i = 0; i < 10; i++) assert.equal((await play(...ANOMALY, Object.assign({ authorization: t }, ctx))).status, "passed", String(i));
    const r = await play(...ANOMALY, Object.assign({ authorization: t }, ctx));
    assert.equal(r.status, 429);
    assert.match(r.msg.headers["Retry-After"], /^[1-9][0-9]*$/);
});

test("rate limit: a new x-agreement-id per request does not open a new window", async () => {
        const ctx = { global: new Map(), env: { AI_INSIGHT_RATE_LIMIT__ENABLED: "true", AI_INSIGHT_RATE_LIMIT__REQUESTS_PER_MINUTE: "2" }, opa: opaRecorder().client };
        const t = bearer(await token());
        const statuses = [];
        for (let i = 0; i < 5; i++) {
            statuses.push((await play(...ANOMALY, Object.assign({ authorization: t, headers: { "x-agreement-id": "agreement-" + i } }, ctx))).status);
        }
        assert.deepEqual(statuses.slice(2), [429, 429, 429]);
    });

for (const i of [3, 4]) {
    const [file, label] = ENDPOINTS[i];
    test("rate limit: GET routes are limited too — " + label, async () => {
            const ctx = { global: new Map(), env: { AI_INSIGHT_RATE_LIMIT__ENABLED: "true", AI_INSIGHT_RATE_LIMIT__REQUESTS_PER_MINUTE: "2" }, params: { output_id: "x" } };
            const t = bearer(await token());
            const statuses = [];
            for (let n = 0; n < 4; n++) statuses.push((await play(file, label, Object.assign({ authorization: t }, ctx))).status);
            assert.equal(statuses[3], 429);
        });
}

// --- outputs: one caller's output is not another's -------------------------------

test("outputs: a caller cannot read the output of another subject", async () => {
        const global = new Map();
        // alice's anomaly report is stored by the real StoreLatestAnomaly node
        await runNode(path.join(FLOWS, "ai-insight-anomaly.json"), "fn_store_latest_anomaly", {
            env: {}, globalCtx: global,
            msg: { identity: { sub: "alice", roles: ["data_analyst"] }, accessContext: { subject: "alice" }, anomalyRequest: BODY,
                payload: { summary: "alice's report", key_findings: [], recommendations: [], metadata: { output_id: "out-alice-1", timestamp: "2026-03-02T00:00:00Z" } } },
        });
        assert.ok(global.get("aiInsightOutputsById")["out-alice-1"]);
        // bob, another data analyst, asks for it
        const r = await play(...ENDPOINTS[4], { global, authorization: bearer(await token({}, {})), params: { output_id: "out-alice-1" }, opa: opaRecorder().client });
        assert.equal(r.status, "passed");
        const look = await runNode(path.join(FLOWS, "ai-insight-outputs.json"), "fn_lookup_output_by_id", { env: {}, globalCtx: global,
            msg: Object.assign(r.msg, { identity: { sub: "bob", roles: ["data_analyst"] } }) });
        const out = outsOf(look).find(Boolean);
        assert.ok([403, 404].includes(out.statusCode), "bob read alice's output: " + out.statusCode);
    });

test("latest insight: only the caller's own; the oldest owners leave the store", async () => {
        const global = new Map();
        const store = (sub, id) => runNode(path.join(FLOWS, "ai-insight-anomaly.json"), "fn_store_latest_anomaly", { env: {}, globalCtx: global,
            msg: { identity: { sub }, payload: { summary: sub + "'s report", data: { cost: 12 }, metadata: { output_id: id } } } });
        const latest = async (sub) => outsOf(await runNode(path.join(FLOWS, "ai-insight-latest.json"), "fn_build_latest_response", { env: {}, globalCtx: global, msg: { identity: { sub } } }))[0].payload.latest;
        await store("alice", "out-1");
        assert.equal((await latest("alice"))["anomaly-report"].output.summary, "alice's report");
        assert.equal((await latest("bob"))["anomaly-report"], null);
        assert.equal((await latest(undefined))["anomaly-report"], null);
        for (let n = 0; n < 501; n++) await store("user-" + n, "o" + n);
        assert.equal((await latest("alice"))["anomaly-report"], null);
        assert.equal(Object.keys(global.get("aiInsightLatestOutputs")).length, 500);
    });

for (const [file, node] of [["ai-insight-anomaly.json", "fn_run_anomaly_exec_prepare"], ["ai-insight-energy-summary.json", "fn_run_energy_exec_prepare"], ["ai-insight-city-status.json", "fn_run_city_exec_prepare"]]) {
    test("cache: another role or organisation gets another entry - " + node, () => {
        const func = JSON.parse(require("node:fs").readFileSync(path.join(FLOWS, file), "utf8")).find((n) => n.id === node).func;
        const key = func.slice(func.indexOf("const cacheKey"), func.indexOf("].join(':')"));
        assert.match(key, /identity\.org_did/); assert.match(key, /_lakehousePolicy/);
    });
}

// --- request scope and correlation id --------------------------------------------

for (const [file, label] of ENDPOINTS.slice(0, 3)) {
    test("request validation: SQL in the time bounds is refused — " + label, async () => {
        // what is accepted is normalised (toISOString) before it goes into the SQL text
        for (const start of ["2026-03-01T00:00:00Z') OR 1=1 --", "'; DROP TABLE x; --", { $gt: "" }, ""]) {
            const r = await play(file, label, { authorization: bearer(await token()), body: { start_ts: start, end_ts: BODY.end_ts }, opa: opaRecorder().client });
            assert.equal(r.status, 400, JSON.stringify(start));
        }
    });
}

test("correlation id: a caller's value that is not a plain id is not echoed or logged", async () => {
        for (const bad of ["abc\r\nSet-Cookie: session=1", "x".repeat(4096), "<script>alert(1)</script>"]) {
            const echoed = [];
            const msg = { _msgid: "m1", req: { headers: { "x-correlation-id": bad } }, res: { set: (k, v) => echoed.push(v) }, payload: {} };
            const { events } = await authenticate(msg, { global: new Map() });
            assert.ok(!echoed.includes(bad), "echoed: " + JSON.stringify(bad).slice(0, 40));
            assert.ok(events.every((e) => e.correlationId !== bad), "logged: " + JSON.stringify(bad).slice(0, 40));
        }
    });

// --- the service's own calls -----------------------------------------------------

const TRINO_POLICY = {
    "ai-insight-anomaly.json": [{ layer: "gold", table: "net_grid_hourly", columns: ["hour", "avg_consumption_kw", "avg_generation_kw", "estimated_hourly_cost_eur"], predicate: "" }],
    "ai-insight-energy-summary.json": [
        { layer: "gold", table: "net_grid_hourly", columns: ["hour", "avg_consumption_kw", "avg_generation_kw", "net_grid_kw", "avg_price_eur_per_kwh", "estimated_hourly_cost_eur"], predicate: "" },
        { layer: "gold", table: "weather_hourly", columns: ["avg_temperature_c", "avg_irradiance_w_m2", "avg_humidity_pct", "avg_wind_speed_ms", "avg_cloud_cover_pct"], predicate: "" },
        { layer: "gold", table: "energy_cost_daily", columns: ["cost_date", "total_consumption_kw", "avg_cost_per_reading_eur", "peak_consumption_kw", "offpeak_consumption_kw", "avg_peak_price_eur", "avg_offpeak_price_eur", "reading_count"], predicate: "" },
        { layer: "gold", table: "pv_self_consumption_daily", columns: ["sc_date", "total_consumption_kw", "total_generation_kw", "self_consumed_kw", "exported_kw", "imported_kw", "self_consumption_ratio", "autarky_ratio"], predicate: "" },
    ],
    "ai-insight-city-status.json": [
        { layer: "gold", table: "event_impact_daily", columns: ["event_date", "zone_id", "event_type", "event_count", "avg_severity", "active_count"], predicate: "" },
        { layer: "gold", table: "streetlight_zone_hourly", columns: ["hour", "avg_dimming_pct", "total_power_w", "light_count"], predicate: "" },
    ],
};
for (const [file, node] of [["ai-insight-anomaly.json", "fn_run_trino_query_prepare"], ["ai-insight-energy-summary.json", "fn_run_trino_energy_prepare"], ["ai-insight-city-status.json", "fn_run_trino_city_prepare"]]) {
    test("trino: a CA bundle setting keeps the certificate check on — " + file, async () => {
            const r = await runNode(path.join(FLOWS, file), node, {
                env: { AI_INSIGHT_TRINO__VERIFY: "/etc/ssl/trino/ca.crt", AI_INSIGHT_TRINO__HTTP_SCHEME: "https" }, globalCtx: new Map(),
                msg: { anomalyRequest: BODY, energyRequest: BODY, cityRequest: BODY, insightRequest: BODY, trinoAuth: { access_token: "t" },
                    _lakehousePolicy: TRINO_POLICY[file] },
            });
            const out = outsOf(r)[0];
            assert.ok(out, "the node built no request");
            assert.notEqual(out.rejectUnauthorized, false);
        });
}
