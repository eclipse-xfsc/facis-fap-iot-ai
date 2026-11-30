#!/usr/bin/env node
"use strict";

// Local demo mock of the ai-insight-service REST API (Flow D), for a laptop demo
// without Trino/LLM. What is REAL here: bearer-token verification against the
// local guard's JWKS (jose, same checks as the real aiinsight.auth), the OPA
// calls (facis.ai_insight.allow + facis.lakehouse.read) against a local
// `opa run`, the role/agreement/asset gate, the per-sub|agreement rate limit,
// and the decision log events (ai_insight.auth / .decision / .opa_decision,
// credential-free, with correlation id + policy version) — same names and
// shapes as the real flows. What is MOCKED: the Trino rows and the LLM answer
// (canned per insight type), i.e. everything behind GET /api/data and the LLM.
//
// Usage (repo root):
//   services/guard/local/up.sh                                   # guard on :8444
//   opa run --server --addr 127.0.0.1:8181 infrastructure/opa/bundle &
//   node services/ai-insight-service/orce/local/mock-insight-api.js &
//   cd services/ai-insight-ui/ui/app && npm run dev               # UI on :3000 (proxy /api -> :8080)
//   services/guard/local/present.sh data_scientist                # log in from the browser
//
// Env: PORT=8080, ISSUER=http://localhost:8444/, JWKS_URL, AUDIENCE=facis-ai-insight,
//      ROLES_CLAIM=roles, OPA_URL=http://127.0.0.1:8181, POLICY_VERSION=local-demo,
//      RPM=10, REQUIRED_ROLES=administrator,data_scientist,data_analyst

const http = require("http");
const crypto = require("crypto");
const jose = require("jose");

const PORT = Number(process.env.PORT || 8080);
const ISSUER = process.env.ISSUER || "http://localhost:8444/";
const JWKS_URL = process.env.JWKS_URL || ISSUER + ".well-known/jwks.json";
const AUDIENCE = process.env.AUDIENCE || "facis-ai-insight";
const ROLES_CLAIM = process.env.ROLES_CLAIM || "roles";
const OPA_URL = (process.env.OPA_URL || "http://127.0.0.1:8181").replace(/\/+$/, "");
const POLICY_VERSION = process.env.POLICY_VERSION || "local-demo";
const RPM = Math.max(1, Number(process.env.RPM || 10));
const REQUIRED_ROLES = (process.env.REQUIRED_ROLES || "administrator,data_scientist,data_analyst").split(",");

let jwksCache = null;
async function jwks() {
    if (!jwksCache || Date.now() - jwksCache.at > 300000) {
        const r = await fetch(JWKS_URL);
        if (!r.ok) throw new Error("JWKS HTTP " + r.status);
        jwksCache = { keys: (await r.json()).keys, at: Date.now() };
    }
    return jwksCache.keys;
}

async function opaEval(path, input) {
    const r = await fetch(OPA_URL + "/v1/data/" + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input }),
    });
    if (!r.ok) throw new Error("OPA HTTP " + r.status);
    return (await r.json()).result;
}

function log(event, fields) {
    process.stdout.write(JSON.stringify({ event, at: new Date().toISOString(), ...fields }) + "\n");
}

const buckets = new Map(); // sub|agreement -> {windowStart, count}
const outputs = new Map(); // output_id -> insight
const latest = {};         // type -> insight

const CANNED = {
    "energy-summary": {
        insight_type: "energy-summary",
        summary: "Over the last 24h the simulated fleet consumed ~612 kWh (net grid import 8.9 kW average) with a midday PV peak of 14.2 kW; self-consumption covers ~38% of demand.",
        key_findings: [
            "Peak demand 21.7 kW at 13:00, coinciding with the PV peak — self-consumption opportunity",
            "Night baseload ~4.1 kW stable across all zones",
            "Spot price band €0.11–0.29/kWh; cheapest hours 02:00–05:00",
        ],
        recommendations: [
            "Shift deferrable loads to 02:00–05:00 (lowest prices)",
            "Increase battery charging during the 11:00–15:00 PV window",
        ],
        rows_analyzed: 168,
    },
    "anomaly-report": {
        insight_type: "anomaly-report",
        summary: "2 anomalies (robust z > 3.5) detected in gold.net_grid_hourly over the window: a +9.8 kW spike at 13:00 and a −5.2 kW dip at 03:00.",
        key_findings: [
            "Spike at 13:00 correlates with the PV production peak (injection)",
            "Dip at 03:00 is below the night baseload — possible meter dropout",
        ],
        recommendations: [
            "Inspect inverter telemetry for 13:00",
            "Check meter-001 connectivity around 03:00",
        ],
        rows_analyzed: 168,
    },
    "city-status": {
        insight_type: "city-status",
        summary: "City events over the window: 3 events, mostly in zone 'north'; streetlight load stable at 6.4 kW across 12 luminaires; visibility good (fog 8%).",
        key_findings: [
            "Event concentration in zone north between 18:00–20:00",
            "No streetlight faults detected",
        ],
        recommendations: [
            "Review traffic-light timing for zone north in the evening peak",
        ],
        rows_analyzed: 96,
    },
};

function readBody(req) {
    return new Promise((resolve, reject) => {
        let b = "";
        req.on("data", (c) => { b += c; if (b.length > 1e6) req.destroy(); });
        req.on("end", () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(e); } });
        req.on("error", reject);
    });
}

function send(res, code, obj, headers) {
    const body = JSON.stringify(obj);
    res.writeHead(code, { "content-type": "application/json", ...(headers || {}) });
    res.end(body);
}

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const path = url.pathname;
    const correlationId = req.headers["x-correlation-id"] || crypto.randomUUID();
    res.setHeader("x-correlation-id", correlationId);

    try {
        if (req.method === "GET" && path === "/api/v1/health") {
            return send(res, 200, { status: "ok", service: "ai-insight-service (local mock)" });
        }
        if (req.method === "GET" && path === "/api/v1/insights/latest") {
            const auth = await verify(req);
            if (auth.error) return send(res, auth.error.status, { detail: auth.error.detail }, { "www-authenticate": "Bearer" });
            return send(res, 200, { latest });
        }
        const outM = path.match(/^\/api\/ai\/outputs\/(.+)$/);
        if (req.method === "GET" && outM) {
            const auth = await verify(req);
            if (auth.error) return send(res, auth.error.status, { detail: auth.error.detail }, { "www-authenticate": "Bearer" });
            const o = outputs.get(outM[1]);
            return o ? send(res, 200, o) : send(res, 404, { detail: "output not found" });
        }
        const m = path.match(/^\/api\/v1\/insights\/(energy-summary|anomaly-report|city-status)$/);
        if (req.method === "POST" && m) {
            const type = m[1];
            const body = await readBody(req);

            // 1. authenticate: verified bearer token only (same model as aiinsight.auth)
            const auth = await verify(req);
            if (auth.error) {
                log("ai_insight.auth", { correlationId, result: "rejected", code: auth.error.status, detail: auth.error.detail });
                return send(res, auth.error.status, { detail: auth.error.detail }, { "www-authenticate": "Bearer" });
            }
            log("ai_insight.auth", { correlationId, result: "authenticated", sub: auth.identity.sub, roles: auth.identity.roles });

            // 2. local gate: governance headers + required role (verified identity only)
            const agreementId = String(req.headers["x-agreement-id"] || "").trim();
            const assetId = String(req.headers["x-asset-id"] || "").trim();
            if (!agreementId || !assetId) {
                log("ai_insight.decision", { correlationId, result: "denied", code: "missing governance headers", sub: auth.identity.sub });
                return send(res, 403, { detail: "Missing required governance headers" });
            }
            if (!REQUIRED_ROLES.some((r) => auth.identity.roles.includes(r))) {
                log("ai_insight.decision", { correlationId, result: "denied", code: "no required role", sub: auth.identity.sub });
                return send(res, 403, { detail: "Policy denied: none of the required roles (" + REQUIRED_ROLES.join(", ") + ")" });
            }

            // 3. policy engine (OPA): AI purpose, then lakehouse table read
            let d;
            try {
                d = await opaEval("facis/ai_insight/allow", { roles: auth.identity.roles, purpose: auth.identity.purpose });
                log("ai_insight.opa_decision", { correlationId, query: "facis/ai_insight/allow", result: d.allow ? "allowed" : "denied", reason: d.reason, policyVersion: POLICY_VERSION, sub: auth.identity.sub });
                if (!d.allow) return send(res, 403, { detail: "Policy engine denied ai_insight: " + d.reason });
                d = await opaEval("facis/lakehouse/read", { roles: auth.identity.roles, org_did: auth.identity.org_did, layer: "gold", table: "net_grid_hourly", columns: ["hour", "net_grid_kw"] });
                log("ai_insight.opa_decision", { correlationId, query: "facis/lakehouse/read", result: d.allow ? "allowed" : "denied", reason: d.reason, policyVersion: POLICY_VERSION, sub: auth.identity.sub });
                if (!d.allow) return send(res, 403, { detail: "Policy engine denied lakehouse read gold.net_grid_hourly: " + d.reason });
            } catch (e) {
                log("ai_insight.opa_decision", { correlationId, query: "facis/*", result: "denied", reason: String(e.message || e), policyVersion: POLICY_VERSION, sub: auth.identity.sub });
                return send(res, 503, { detail: "policy engine unavailable (fail closed)" });
            }
            log("ai_insight.decision", { correlationId, result: "allowed", sub: auth.identity.sub, roles: auth.identity.roles });

            // 4. rate limit, keyed by verified sub|agreement (prompt-volume side)
            const key = auth.identity.sub + "|" + agreementId;
            const now = Date.now();
            let b = buckets.get(key);
            if (!b || now - b.windowStart >= 60000) b = { windowStart: now, count: 0 };
            if (b.count >= RPM) {
                const retryAfter = Math.max(1, Math.ceil((b.windowStart + 60000 - now) / 1000));
                buckets.set(key, b);
                return send(res, 429, { detail: "Agreement rate limit exceeded" }, { "retry-after": String(retryAfter) });
            }
            b.count += 1;
            buckets.set(key, b);

            // 5. MOCKED data plane + LLM: canned insight (Trino/LLM are not local)
            const c = CANNED[type];
            const insight = {
                output_id: "out-" + crypto.randomUUID().slice(0, 8),
                insight_type: c.insight_type,
                summary: c.summary,
                key_findings: c.key_findings,
                recommendations: c.recommendations,
                metadata: {
                    window: { start_ts: body.start_ts || null, end_ts: body.end_ts || null, timezone: body.timezone || "UTC", rows_analyzed: c.rows_analyzed },
                    note: "local mock: rows/LLM canned; auth + OPA decisions are real",
                },
                data: { rows: [] },
            };
            outputs.set(insight.output_id, insight);
            latest[type] = insight;
            return send(res, 200, insight);
        }
        return send(res, 404, { detail: "not found" });
    } catch (e) {
        return send(res, 500, { detail: String(e.message || e) });
    }
});

async function verify(req) {
    const h = String(req.headers.authorization || "");
    const m = /^Bearer\s+(.+)$/i.exec(h.trim());
    if (!m) return { error: { status: 401, detail: "Authorization: Bearer <access token> is required" } };
    try {
        const keys = await jwks();
        const { payload } = await jose.jwtVerify(m[1], jose.createRemoteJWKSet(new URL(JWKS_URL)), {
            issuer: ISSUER,
            audience: AUDIENCE,
            clockTolerance: 5,
        });
        const rolesValue = ROLES_CLAIM.split(".").reduce((o, k) => (o && typeof o === "object" ? o[k] : undefined), payload);
        const roles = Array.isArray(rolesValue) ? rolesValue.filter((r) => typeof r === "string") : [];
        const pv = payload.purpose;
        const purpose = Array.isArray(pv) ? pv.filter((p) => typeof p === "string") : (typeof pv === "string" ? [pv] : []);
        return { identity: { sub: payload.sub || null, roles, purpose, org_did: typeof payload.org_did === "string" ? payload.org_did : null } };
    } catch (e) {
        const code = e && e.code === "ERR_JWT_EXPIRED" ? "token_expired" : "invalid_token";
        return { error: { status: 401, detail: code + ": " + (e.message || "") } };
    }
}

server.listen(PORT, "127.0.0.1", () => {
    process.stdout.write(JSON.stringify({
        event: "mock_insight_api.listening", port: PORT, issuer: ISSUER, audience: AUDIENCE,
        opa: OPA_URL, policyVersion: POLICY_VERSION, rpm: RPM, note: "Trino/LLM mocked; auth+OPA real",
    }) + "\n");
});
