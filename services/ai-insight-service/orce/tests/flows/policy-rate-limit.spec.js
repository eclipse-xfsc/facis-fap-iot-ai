// SPDX-License-Identifier: Apache-2.0
"use strict";

// NF-6 negative evidence (QA tests 14/15/29): authorization decisions must
// derive from the verified token identity; client-supplied role headers are
// ignored, and a header-injection attempt is rejected.
//
// Runs the REAL body of the shared policy gate (flows/ai-insight-policy.json,
// node fn_policy_gate) via the run-node harness — not a hand-copied mirror —
// so these checks cannot drift from the deployed code.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { runNode } = require("../../../../dsp-connector/orce/tests/harness/run-node.js");

const FLOW = path.join(__dirname, "../../flows/ai-insight-policy.json");
const NODE = "fn_policy_gate";

const GOVERNANCE_HEADERS = {
    "x-agreement-id": "agreement-1",
    "x-asset-id": "asset-7",
};
const READS = [{ layer: "gold", table: "net_grid_hourly", columns: ["hour", "net_grid_kw"] }];
const OPA_ALLOW = async (p, b) => ({ status: 200, body: { result: { allow: true, reason: "ok", columns: (b.input && b.input.columns) || [] } } });

const CONSUMER_IDENTITY = {
    sub: "svc-account-facis-orce",
    roles: ["data_analyst"],
};

// Runs one gate call. `shared` carries a globalCtx Map across calls
// (the rate-limit buckets live in the global context).
async function gate({ headers = GOVERNANCE_HEADERS, identity = CONSUMER_IDENTITY, authRejected = false, statusCode = undefined, env = {}, shared = new Map(), opa = OPA_ALLOW } = {}) {
    const msg = {
        req: { headers: { ...headers }, query: {}, params: {} },
        headers: { ...headers },
        payload: {},
        identity,
        authRejected,
        _opaClient: opa,
        _lakehouseReads: READS,
    };
    if (statusCode !== undefined) msg.statusCode = statusCode;
    const r = await runNode(FLOW, NODE, {
        env: Object.assign({ AI_INSIGHT_RATE_LIMIT__ENABLED: "true" }, env),
        globalCtx: shared,
        msg,
    });
    const outs = r.result != null ? (Array.isArray(r.result) ? r.result : [r.result])
        : (Array.isArray(r.sent[0]) ? r.sent[0] : [r.sent[0]]);
    const refused = outs.find((m) => m && Number(m.statusCode) >= 400);
    return {
        outs,
        refused,
        decision: refused ? (refused.statusCode === 429 ? "rate_limited" : "forbidden") : "ok",
        statusCode: refused ? refused.statusCode : undefined,
        detail: refused && refused.payload && refused.payload.detail,
        msg: outs[0] || refused,
    };
}

test("header injection is rejected: forged x-user-roles cannot grant a role", async () => {
    const r = await gate({
        headers: { ...GOVERNANCE_HEADERS, "x-user-roles": "administrator" },
        identity: { sub: "attacker", roles: [] },
    });
    assert.equal(r.decision, "forbidden");
    assert.equal(r.statusCode, 403);
    assert.match(r.detail, /none of the required roles/);
});

test("verified identity with the required role passes without any role header", async () => {
    const r = await gate({});
    assert.equal(r.decision, "ok");
    assert.deepEqual([...r.msg.accessContext.roles], ["data_analyst"]);
    assert.equal(r.msg.accessContext.subject, "svc-account-facis-orce");
});

test("authentication failure passes through on the deny output (401, never 403)", async () => {
    const r = await gate({ authRejected: true, identity: null, statusCode: 401 });
    assert.equal(r.outs[1] && r.outs[1].statusCode, 401);
    assert.ok(!r.outs[0]);
});

test("missing governance headers still yields 403 for an authenticated caller", async () => {
    const r = await gate({ headers: {} });
    assert.equal(r.decision, "forbidden");
    assert.match(r.detail, /Missing required governance headers/);
});

test("agreement and asset allow-lists are enforced", async () => {
    const denied = await gate({ env: { AI_INSIGHT_POLICY__ALLOWED_AGREEMENT_IDS: '["agreement-9"]' } });
    assert.equal(denied.statusCode, 403);
    assert.match(denied.detail, /agreement_id/);

    const deniedAsset = await gate({ env: { AI_INSIGHT_POLICY__ALLOWED_ASSET_IDS: '["asset-1"]' } });
    assert.equal(deniedAsset.statusCode, 403);
    assert.match(deniedAsset.detail, /asset_id/);
});

test("rate limit is keyed by verified subject, not by spoofable headers", async () => {
    const shared = new Map();
    const env = { AI_INSIGHT_RATE_LIMIT__REQUESTS_PER_MINUTE: "2" };

    for (let i = 0; i < 2; i += 1) {
        const ok = await gate({ env, shared });
        assert.equal(ok.decision, "ok");
    }

    const limited = await gate({ env, shared });
    assert.equal(limited.decision, "rate_limited");
    assert.equal(limited.statusCode, 429);
    assert.match(limited.refused.headers["Retry-After"], /^[1-9][0-9]*$/);
    assert.match(limited.detail, /rate limit exceeded/);
    // the bucket key is the verified subject alone (NEG-AI-023: the caller's
    // x-agreement-id header cannot open a new window): a different verified
    // subject has its own window — one caller cannot exhaust another's bucket
    const buckets = shared.get("aiInsightRateLimitBuckets");
    assert.deepEqual(Object.keys(buckets), ["svc-account-facis-orce"]);

    const otherCaller = await gate({ env, shared, identity: { sub: "another-subject", roles: ["data_analyst"] } });
    assert.equal(otherCaller.decision, "ok");
});

test("rate limit window resets after 60s", async () => {
    const shared = new Map();
    const env = { AI_INSIGHT_RATE_LIMIT__REQUESTS_PER_MINUTE: "1" };
    // pre-seed an expired window for this caller
    shared.set("aiInsightRateLimitBuckets", {
        "svc-account-facis-orce": { windowStart: Date.now() - 61000, count: 5 },
    });
    assert.equal((await gate({ env, shared })).decision, "ok");
    assert.equal((await gate({ env, shared })).decision, "rate_limited");
});

test("policy disabled still resolves an access context", async () => {
    const r = await gate({
        headers: {},
        env: { AI_INSIGHT_POLICY__ENABLED: "false", AI_INSIGHT_RATE_LIMIT__ENABLED: "false" },
    });
    assert.equal(r.decision, "ok");
    assert.equal(r.msg.accessContext.agreement_id, "unknown-agreement");
});

test("fail closed: a forged role header with no verified identity grants nothing", async () => {
    const r = await gate({
        headers: { ...GOVERNANCE_HEADERS, "x-user-roles": "data_analyst" },
        identity: null,
    });
    assert.equal(r.decision, "forbidden");
    assert.equal(r.statusCode, 403);
    assert.match(r.detail, /none of the required roles/);
});

test("required roles: any one of them is enough, others are refused", async () => {
    for (const role of ["administrator", "data_scientist", "data_analyst"]) {
        const ok = await gate({ identity: { sub: "s-" + role, roles: [role] } });
        assert.equal(ok.decision, "ok", role);
    }
    const operator = await gate({ identity: { sub: "op", roles: ["operator", "data_engineer"] } });
    assert.equal(operator.decision, "forbidden");
    assert.match(operator.detail, /none of the required roles \(administrator, data_scientist, data_analyst\)/);
});

test("required roles: configured list replaces the default", async () => {
    const env = { AI_INSIGHT_POLICY__REQUIRED_ROLES: '["ai_insight_consumer"]' };
    assert.equal((await gate({ env, identity: { sub: "a", roles: ["ai_insight_consumer"] } })).decision, "ok");
    assert.equal((await gate({ env, identity: { sub: "b", roles: ["data_analyst"] } })).decision, "forbidden");
});

// Review point 6: the gate must use facis.lakehouse/enforce (predicate +
// columns), propagate them in msg._lakehousePolicy for the Trino prepare node,
// and deny (never allow with zero columns) when the policy intersects the
// requested columns to nothing.

test("gate calls facis/lakehouse/enforce and propagates columns+predicate in msg._lakehousePolicy", async () => {
    const calls = [];
    const opa = async (p, b) => {
        calls.push(p);
        return { status: 200, body: { result: { allow: true, reason: "ok", columns: ["hour", "net_grid_kw"], predicate: "hour >= TIMESTAMP '2026-01-01 00:00:00'" } } };
    };
    const r = await gate({ opa });
    assert.equal(r.decision, "ok");
    assert.ok(calls.includes("/v1/data/facis/lakehouse/enforce"), "gate must call lakehouse/enforce");
    assert.ok(!calls.includes("/v1/data/facis/lakehouse/read"), "gate must not use the read-only path anymore");
    assert.equal(JSON.stringify(r.msg._lakehousePolicy), JSON.stringify([
        { layer: "gold", table: "net_grid_hourly", columns: ["hour", "net_grid_kw"], predicate: "hour >= TIMESTAMP '2026-01-01 00:00:00'" },
    ]));
});

test("lakehouse deny still yields 403", async () => {
    const opa = async (p) => p.includes("lakehouse")
        ? { status: 200, body: { result: { allow: false, reason: "no caller role may read layer gold", predicate: "", columns: [] } } }
        : { status: 200, body: { result: { allow: true, reason: "ok" } } };
    const r = await gate({ opa });
    assert.equal(r.decision, "forbidden");
    assert.equal(r.statusCode, 403);
    assert.match(r.detail, /denied lakehouse read gold\.net_grid_hourly/);
});

test("requested columns intersecting to nothing is a 403, not an allow with zero columns", async () => {
    const opa = async (p, b) => ({ status: 200, body: { result: { allow: true, reason: "ok", columns: [], predicate: "" } } });
    const r = await gate({ opa });
    assert.equal(r.statusCode, 403);
    assert.match(r.detail, /granted no columns/);
});
