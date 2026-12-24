// SPDX-License-Identifier: Apache-2.0
"use strict";

// Flow D: the policy-engine (OPA) gate in the shared aiinsight.policy flow
// (flows/ai-insight-policy.json — the single copy of the former
// fn_policy_rate_limit* nodes of the three insight endpoints).
// Runs the real function-node body with a mocked msg._opaClient (same
// test-hook pattern as _authJwks in the verifier):
//   - facis.ai_insight.allow is asked first, with the VERIFIED claims
//     (roles, purpose, org_did) — never request headers;
//   - then facis.lakehouse.read once per table the caller declared in
//     msg._lakehouseReads (table/column level);
//   - a caller that declares no table fails closed (500);
//   - deny -> 403 with the engine's reason; engine down -> 503 fail closed;
//   - every decision is logged as a credential-free ai_insight.opa_decision
//     event with the request correlation id and the bundle version.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { runNode } = require("../../../../dsp-connector/orce/tests/harness/run-node.js");

const FLOW = path.join(__dirname, "../../flows/ai-insight-policy.json");
const NODE = "fn_policy_gate";
const SCOPE = { "x-agreement-id": "agreement-ui", "x-asset-id": "asset-ui" };
const IDENTITY = { sub: "user-scientist", roles: ["data_scientist"], purpose: ["ai_insight"], org_did: "did:web:facis.city.example" };
const READS = [{ layer: "gold", table: "net_grid_hourly", columns: ["hour", "net_grid_kw"] }];

function opaMock(handler) {
    const calls = [];
    // the correlation id is not a claim: compared apart (correlation-id.spec.js)
    const client = async (p, b) => { const { correlation_id, ...input } = b.input; calls.push({ path: p, input, correlation_id }); return handler(p, b); };
    return { client, calls };
}

async function run(client, over) {
    const r = await runNode(FLOW, NODE, {
        env: Object.assign({ AI_INSIGHT_RATE_LIMIT__ENABLED: "false", AI_INSIGHT_POLICY__BUNDLE_VERSION: "demo-1" }, (over && over.env) || {}),
        globalCtx: new Map(),
        msg: Object.assign({
            req: { headers: { ...SCOPE }, query: {}, params: {} },
            headers: { ...SCOPE },
            payload: {},
            identity: IDENTITY,
            authRejected: false,
            _authCorrelationId: "corr-demo-1",
            _opaClient: client,
            _lakehouseReads: (over && over.reads) || READS,
        }, (over && over.msg) || {}),
    });
    const outs = r.result != null ? (Array.isArray(r.result) ? r.result : [r.result])
        : (Array.isArray(r.sent[0]) ? r.sent[0] : [r.sent[0]]);
    const events = r.warnings.map((w) => { try { return JSON.parse(w); } catch { return null; } })
        .filter((e) => e && e.event === "ai_insight.opa_decision");
    return { outs, events, sent: r.sent };
}

test(`opa gate ${NODE}: allow -> continue, ai_insight asked first with verified claims, lakehouse per declared table, 2+ events logged`, async () => {
    const { client, calls } = opaMock(async (p, b) => ({
        status: 200,
        body: { result: { allow: true, reason: "ok", columns: (b.input && b.input.columns) || [] } },
    }));
    const { outs, events } = await run(client);
    assert.ok(outs[0] && !outs[0].statusCode, "first output must be the untouched msg (continue)");
    assert.equal(calls[0].path, "/v1/data/facis/ai_insight/allow");
    // vm-context objects: compare structurally through JSON
    assert.deepEqual(JSON.parse(JSON.stringify(calls[0].input)), { roles: ["data_scientist"], purpose: ["ai_insight"], org_did: "did:web:facis.city.example" });
    assert.ok(calls.slice(1).every((c) => c.path === "/v1/data/facis/lakehouse/request"));
    assert.ok(calls.slice(1).every((c) => c.input.layer === "gold" && c.input.org_did === "did:web:facis.city.example"));
    assert.deepEqual(calls.slice(1).map((c) => c.input.table), ["net_grid_hourly"]);
    assert.ok(events.length >= 2);
    assert.ok(events.every((e) => e.result === "allowed" && e.correlationId === "corr-demo-1" && e.policyVersion === "demo-1"));
    assert.ok(events.every((e) => !("token" in e) && !("assertion" in e)), "decision events stay credential-free");
});

test(`opa gate ${NODE}: ai_insight deny (purpose) -> 403 with the engine reason, lakehouse never asked`, async () => {
    const { client, calls } = opaMock(async (p) => p.includes("ai_insight")
        ? { status: 200, body: { result: { allow: false, reason: "the ai_insight purpose must be declared (and all purposes known)" } } }
        : { status: 200, body: { result: { allow: true, reason: "ok" } } });
    const { outs, events } = await run(client);
    assert.equal(outs[1] && outs[1].statusCode, 403);
    assert.match(outs[1].payload.detail, /ai_insight purpose must be declared/);
    assert.equal(calls.length, 1);
    assert.equal(events.length, 1);
    assert.equal(events[0].result, "denied");
    assert.match(events[0].reason, /purpose/);
});

test(`opa gate ${NODE}: lakehouse deny -> 403 naming layer.table`, async () => {
    const { client } = opaMock(async (p, b) => p.includes("lakehouse") && b.input.table === "streetlight_zone_hourly"
        ? { status: 200, body: { result: { allow: false, reason: "table gold.streetlight_zone_hourly is not in the operator's gold subset" } } }
        : { status: 200, body: { result: { allow: true, reason: "ok", columns: (b.input && b.input.columns) || [] } } });
    const { outs, events } = await run(client, {
        reads: [
            { layer: "gold", table: "net_grid_hourly", columns: ["hour", "net_grid_kw"] },
            { layer: "gold", table: "streetlight_zone_hourly", columns: ["zone_id", "hour"] },
        ],
    });
    const denied = events.find((e) => e.result === "denied" && e.query === "facis/lakehouse/request");
    assert.ok(denied, "a lakehouse denial must be logged");
    assert.equal(outs[1] && outs[1].statusCode, 403);
    assert.match(outs[1].payload.detail, /lakehouse read gold\.streetlight_zone_hourly/);
});

test(`opa gate ${NODE}: no lakehouse reads declared (missing msg._lakehouseReads) -> 500 fail closed, no lakehouse call`, async () => {
    const { client, calls } = opaMock(async () => ({ status: 200, body: { result: { allow: true, reason: "ok" } } }));
    // a missing declaration is a misconfiguration: refuse, never skip the table checks
    const { outs } = await run(client, { msg: { _lakehouseReads: undefined } });
    assert.equal(outs[1] && outs[1].statusCode, 500);
    assert.match(outs[1].payload.detail, /no lakehouse reads declared/);
    assert.equal(calls.filter((c) => c.path.includes("lakehouse")).length, 0);
});

test(`opa gate ${NODE}: an endpoint that declares an empty list reads no table -> continue, no lakehouse call`, async () => {
    const { client, calls } = opaMock(async () => ({ status: 200, body: { result: { allow: true, reason: "ok" } } }));
    const { outs } = await run(client, { reads: [] });
    assert.ok(outs[0] && !outs[0].statusCode, "first output must be the untouched msg (continue)");
    assert.equal(outs[1], null);
    assert.equal(calls.length, 1, "only ai_insight/allow was asked");
    assert.equal(calls[0].path, "/v1/data/facis/ai_insight/allow");
});

test(`opa gate ${NODE}: engine unreachable -> 503 fail closed, denial logged`, async () => {
    const { client } = opaMock(async () => { throw new Error("connect ECONNREFUSED policy-engine:8181"); });
    const { outs, events } = await run(client);
    assert.equal(outs[1] && outs[1].statusCode, 503);
    assert.match(outs[1].payload.detail, /fail closed/);
    assert.equal(events[0].result, "denied");
    assert.match(events[0].reason, /ECONNREFUSED/);
});

test(`opa gate ${NODE}: AI_INSIGHT_POLICY__OPA_ENABLED=false keeps the local-only sync path`, async () => {
    const { client, calls } = opaMock(async () => ({ status: 200, body: { result: { allow: true } } }));
    const r = await runNode(FLOW, NODE, {
        env: { AI_INSIGHT_RATE_LIMIT__ENABLED: "false", AI_INSIGHT_POLICY__OPA_ENABLED: "false" },
        globalCtx: new Map(),
        msg: { req: { headers: { ...SCOPE }, query: {}, params: {} }, headers: { ...SCOPE }, payload: {}, identity: IDENTITY, authRejected: false, _opaClient: client },
    });
    const outs = Array.isArray(r.result) ? r.result : [r.result];
    assert.ok(outs[0] && !outs[0].statusCode, "local allow returns synchronously, no OPA call");
    assert.equal(calls.length, 0);
});

// Real client path: no msg._opaClient — the node's own libs (http/https)
// must carry the call to a live HTTP stub (regression: the node used to
// call http.request with "libs": [] and every request died with 503).
test(`opa gate ${NODE}: real http/https client reaches a live OPA stub (no _opaClient)`, async () => {
    const http = require("node:http");
    const calls = [];
    const stub = http.createServer((req, res) => {
        let b = "";
        req.on("data", (c) => { b += c; });
        req.on("end", () => {
            const { correlation_id, ...claims } = JSON.parse(b).input;
            calls.push({ path: req.url, input: claims, correlation_id });
            const allow = req.url.includes("ai_insight") || req.url.includes("lakehouse");
            const input = JSON.parse(b).input || {};
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ result: { allow, reason: allow ? "ok" : "no", predicate: "", columns: allow ? (input.columns || []) : [] } }));
        });
    });
    await new Promise((r) => stub.listen(0, "127.0.0.1", r));
    try {
        const port = stub.address().port;
        const r = await runNode(FLOW, NODE, {
            env: {
                AI_INSIGHT_RATE_LIMIT__ENABLED: "false",
                AI_INSIGHT_POLICY__BUNDLE_VERSION: "stub-1",
                AI_INSIGHT_POLICY__OPA_URL: `http://127.0.0.1:${port}`,
            },
            globalCtx: new Map(),
            msg: {
                req: { headers: { ...SCOPE }, query: {}, params: {} },
                headers: { ...SCOPE },
                payload: {},
                identity: IDENTITY,
                authRejected: false,
                _authCorrelationId: "corr-real-1",
                _lakehouseReads: READS,
                // no _opaClient on purpose
            },
        });
        const outs = r.result != null ? (Array.isArray(r.result) ? r.result : [r.result])
            : (Array.isArray(r.sent[0]) ? r.sent[0] : [r.sent[0]]);
        assert.ok(outs[0] && !outs[0].statusCode, "allowed through the real HTTP client");
        assert.deepEqual(calls.map((c) => c.path), ["/v1/data/facis/ai_insight/allow", "/v1/data/facis/lakehouse/request"]);
        assert.deepEqual(calls[0].input, { roles: IDENTITY.roles, purpose: IDENTITY.purpose, org_did: IDENTITY.org_did });
        const events = r.warnings.map((w) => { try { return JSON.parse(w); } catch { return null; } })
            .filter((e) => e && e.event === "ai_insight.opa_decision");
        assert.equal(events.length, 2);
        assert.ok(calls.every((c) => c.correlation_id === "corr-real-1"));
        assert.ok(events.every((e) => e.correlationId === "corr-real-1" && e.policyVersion === "stub-1"));
    } finally {
        stub.close();
    }
});
