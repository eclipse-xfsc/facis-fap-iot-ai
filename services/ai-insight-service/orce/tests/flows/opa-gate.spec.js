"use strict";

// Flow D: the policy-engine (OPA) gate in the three insight flows.
// Runs the real function-node bodies of fn_policy_rate_limit* with a mocked
// msg._opaClient (same test-hook pattern as _authJwks in the verifier):
//   - facis.ai_insight.allow is asked first, with the VERIFIED claims
//     (roles, purpose, org_did) — never request headers;
//   - then facis.lakehouse.read per gold table (table/column level);
//   - deny -> 403 with the engine's reason; engine down -> 503 fail closed;
//   - every decision is logged as a credential-free ai_insight.opa_decision
//     event with the request correlation id and the bundle version.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { runNode } = require("../../../../dsp-connector/orce/tests/harness/run-node.js");

const FLOWS = path.join(__dirname, "../../flows");
const GATES = [
    ["ai-insight-anomaly.json", "fn_policy_rate_limit"],
    ["ai-insight-city-status.json", "fn_policy_rate_limit_city"],
    ["ai-insight-energy-summary.json", "fn_policy_rate_limit_energy"],
];
const SCOPE = { "x-agreement-id": "agreement-ui", "x-asset-id": "asset-ui" };
const IDENTITY = { sub: "user-scientist", roles: ["data_scientist"], purpose: ["ai_insight"], org_did: "did:web:facis.city.example" };

function opaMock(handler) {
    const calls = [];
    const client = async (p, b) => { calls.push({ path: p, input: b.input }); return handler(p, b); };
    return { client, calls };
}

async function run(file, id, client, env) {
    const r = await runNode(path.join(FLOWS, file), id, {
        env: Object.assign({ AI_INSIGHT_RATE_LIMIT__ENABLED: "false", AI_INSIGHT_POLICY__BUNDLE_VERSION: "demo-1" }, env || {}),
        globalCtx: new Map(),
        msg: {
            req: { headers: { ...SCOPE }, query: {}, params: {} },
            headers: { ...SCOPE },
            payload: {},
            identity: IDENTITY,
            authRejected: false,
            _authCorrelationId: "corr-demo-1",
            _opaClient: client,
        },
    });
    const outs = r.result != null ? (Array.isArray(r.result) ? r.result : [r.result])
        : (Array.isArray(r.sent[0]) ? r.sent[0] : [r.sent[0]]);
    const events = r.warnings.map((w) => { try { return JSON.parse(w); } catch { return null; } })
        .filter((e) => e && e.event === "ai_insight.opa_decision");
    return { outs, events, sent: r.sent };
}

for (const [file, id] of GATES) {
    test(`opa gate ${id}: allow -> continue, ai_insight asked first with verified claims, lakehouse per table, 2+ events logged`, async () => {
        const { client, calls } = opaMock(async (p, b) => ({
            status: 200,
            body: { result: { allow: true, reason: "ok", columns: (b.input && b.input.columns) || [] } },
        }));
        const { outs, events } = await run(file, id, client);
        assert.ok(outs[0] && !outs[0].statusCode, "first output must be the untouched msg (continue)");
        assert.equal(calls[0].path, "/v1/data/facis/ai_insight/allow");
        // vm-context objects: compare structurally through JSON
        assert.deepEqual(JSON.parse(JSON.stringify(calls[0].input)), { roles: ["data_scientist"], purpose: ["ai_insight"], org_did: "did:web:facis.city.example" });
        assert.ok(calls.slice(1).every((c) => c.path === "/v1/data/facis/lakehouse/read"));
        assert.ok(calls.slice(1).every((c) => c.input.layer === "gold" && c.input.org_did === "did:web:facis.city.example"));
        assert.ok(events.length >= 2);
        assert.ok(events.every((e) => e.result === "allowed" && e.correlationId === "corr-demo-1" && e.policyVersion === "demo-1"));
        assert.ok(events.every((e) => !("token" in e) && !("assertion" in e)), "decision events stay credential-free");
    });

    test(`opa gate ${id}: ai_insight deny (purpose) -> 403 with the engine reason, lakehouse never asked`, async () => {
        const { client, calls } = opaMock(async (p) => p.includes("ai_insight")
            ? { status: 200, body: { result: { allow: false, reason: "the ai_insight purpose must be declared (and all purposes known)" } } }
            : { status: 200, body: { result: { allow: true, reason: "ok" } } });
        const { outs, events } = await run(file, id, client);
        assert.equal(outs[1] && outs[1].statusCode, 403);
        assert.match(outs[1].payload.detail, /ai_insight purpose must be declared/);
        assert.equal(calls.length, 1);
        assert.equal(events.length, 1);
        assert.equal(events[0].result, "denied");
        assert.match(events[0].reason, /purpose/);
    });

    test(`opa gate ${id}: lakehouse deny -> 403 naming layer.table`, async () => {
        const { client } = opaMock(async (p, b) => p.includes("lakehouse") && b.input.table === "streetlight_zone_hourly"
            ? { status: 200, body: { result: { allow: false, reason: "table gold.streetlight_zone_hourly is not in the operator's gold subset" } } }
            : { status: 200, body: { result: { allow: true, reason: "ok", columns: (b.input && b.input.columns) || [] } } });
        const { outs, events } = await run(file, id, client);
        const denied = events.find((e) => e.result === "denied" && e.query === "facis/lakehouse/read");
        if (denied) {
            assert.equal(outs[1] && outs[1].statusCode, 403);
            assert.match(outs[1].payload.detail, /lakehouse read gold\./);
        } else {
            // this action does not read streetlight_zone_hourly: all reads allowed
            assert.ok(outs[0] && !outs[0].statusCode);
        }
    });

    test(`opa gate ${id}: engine unreachable -> 503 fail closed, denial logged`, async () => {
        const { client } = opaMock(async () => { throw new Error("connect ECONNREFUSED policy-engine:8181"); });
        const { outs, events } = await run(file, id, client);
        assert.equal(outs[1] && outs[1].statusCode, 503);
        assert.match(outs[1].payload.detail, /fail closed/);
        assert.equal(events[0].result, "denied");
        assert.match(events[0].reason, /ECONNREFUSED/);
    });

    test(`opa gate ${id}: AI_INSIGHT_POLICY__OPA_ENABLED=false keeps the local-only sync path`, async () => {
        const r = await runNode(path.join(FLOWS, file), id, {
            env: { AI_INSIGHT_RATE_LIMIT__ENABLED: "false", AI_INSIGHT_POLICY__OPA_ENABLED: "false" },
            globalCtx: new Map(),
            msg: { req: { headers: { ...SCOPE }, query: {}, params: {} }, headers: { ...SCOPE }, payload: {}, identity: IDENTITY, authRejected: false },
        });
        const outs = Array.isArray(r.result) ? r.result : [r.result];
        assert.ok(outs[0] && !outs[0].statusCode, "local allow returns synchronously, no OPA call");
    });
}
