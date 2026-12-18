#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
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
// Demo panel (visual Flow D, no browser wallet): GET http://localhost:8090/demo
//   POST /demo/login   {role}            -> server-side guard login (OAuth2+PKCE+stub),
//                                           returns {accessToken, idToken, claims}
//   POST /demo/opa     {query, input} -> OPA /v1/data/<query> (read-only: writes are refused)
//                                           writes a doc into the local OPA store first
//                                           (used to inject the TC-GOV-001 example row filter)
//   POST /demo/data    {assetId} + Bearer -> OPA facis.lakehouse.enforce with the token's
//                                           verified claims, then applies the returned row
//                                           predicate + column projection to the canned
//                                           net_grid_hourly rows (profile-filtered preview)
//   GET  /demo/events                    -> last decision events (ai_insight.*, demo.*)
// Note: restart the local OPA after pulling the APISIX merge, otherwise
// facis.apisix and facis.lakehouse.row_filter are absent from the bundle store.
//
// Env: PORT=8080, ISSUER=http://localhost:8444/, JWKS_URL, AUDIENCE=facis-ai-insight,
//      ROLES_CLAIM=roles, OPA_URL=http://127.0.0.1:8181, POLICY_VERSION=local-demo,
//      RPM=10, REQUIRED_ROLES=administrator,data_scientist,data_analyst

const http = require("http");
const crypto = require("crypto");
const jose = require("jose");

const PORT = Number(process.env.PORT || 8090);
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
async function opaGet(path) {
    const r = await fetch(OPA_URL + "/v1/data/" + path);
    if (!r.ok) throw new Error("OPA HTTP " + r.status);
    return (await r.json()).result;
}
async function opaDelete(path) {
    const r = await fetch(OPA_URL + "/v1/data/" + path, { method: "DELETE" });
    if (!r.ok && r.status !== 404) throw new Error("OPA HTTP " + r.status);
    return r.status;
}

const eventLog = []; // ring buffer of decision events, shown in the /demo panel
function log(event, fields) {
    const line = JSON.stringify({ event, at: new Date().toISOString(), ...fields });
    process.stdout.write(line + "\n");
    eventLog.push(line);
    if (eventLog.length > 200) eventLog.shift();
}

const GUARD = (process.env.GUARD || "http://localhost:8444").replace(/\/+$/, "");

// Server-side guard login (authorization code + PKCE, stub presentation), so
// the /demo panel can mint a token per role without a browser wallet.
async function guardLogin(role) {
    // Hydra sets a session cookie on the first /oauth2/auth; the redirect hops
    // must carry it (e2e.sh does it with a curl cookie jar — same here).
    const jar = new Map();
    const fetchJ = async (url, opts) => {
        opts = opts || {};
        opts.headers = Object.assign({}, opts.headers || {});
        if (jar.size) opts.headers.cookie = [...jar.entries()].map(([k, v]) => k + "=" + v).join("; ");
        const r = await fetch(url, opts);
        for (const c of r.headers.getSetCookie ? r.headers.getSetCookie() : []) {
            const [pair] = c.split(";");
            const eq = pair.indexOf("=");
            jar.set(pair.slice(0, eq), pair.slice(eq + 1));
        }
        return r;
    };
    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const redirectUri = GUARD + "/callback";
    const state = crypto.randomUUID();
    const authUrl = GUARD + "/oauth2/auth?response_type=code&client_id=facis-ai-insight-ui&redirect_uri="
        + encodeURIComponent(redirectUri) + "&scope=openid&audience=" + AUDIENCE + "&state=" + state
        + "&code_challenge=" + challenge + "&code_challenge_method=S256";
    const r1 = await fetchJ(authUrl, { redirect: "manual" });
    const loc = r1.headers.get("location") || "";
    const loginChallenge = new URL(loc, GUARD).searchParams.get("login_challenge") || "";
    if (!loginChallenge) throw new Error("no login_challenge in " + loc);
    // the login page carries the attempt id and the openid4vp link (stub state)
    const page = await (await fetchJ(GUARD + "/guard/login?login_challenge=" + loginChallenge)).text();
    const id = (page.match(/var id="([0-9a-f]{64})"/) || [])[1] || "";
    const link = (page.match(/href="(openid4vp:[^"]*)"/) || [])[1] || "";
    const stubState = decodeURIComponent((link.match(/request_uri=([^&]*)/) || [])[1] || "")
        .replace(/.*\/proof\/([^/]*)\/request-object.*/, "$1");
    if (!id || !stubState) throw new Error("login page unreadable (id/state missing)");
    const purposes = role === "data_analyst" ? ["analytics"] : ["analytics", "ai_insight"];
    await fetch(GUARD + "/stub/present", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
            state: stubState, roles: [role], org_did: "did:web:org-a.local.test",
            issuer: "did:web:guard-stub-verifier%3A8080", holder: "did:key:z6MkLocalTestHolder",
            purposes,
        }),
    });
    let redirectTo = "";
    for (let i = 0; i < 20 && !redirectTo; i++) {
        const st = await (await fetchJ(GUARD + "/guard/login/status?attempt=" + id)).json();
        if (st.state === "refused") throw new Error("guard refused the login: " + (st.message || ""));
        if (st.state !== "pending") redirectTo = st.redirect_to || "";
        else await new Promise((r) => setTimeout(r, 250));
    }
    // authorization server -> consent -> authorization server -> callback
    let url = redirectTo;
    let code = "";
    for (let i = 0; i < 4 && url && !code; i++) {
        if (url.startsWith(redirectUri)) { code = new URL(url).searchParams.get("code") || ""; break; }
        const rr = await fetchJ(url, { redirect: "manual" });
        url = rr.headers.get("location") || "";
    }
    if (!code) throw new Error("login did not complete (no code)");
    const r2 = await fetch(GUARD + "/oauth2/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
            grant_type: "authorization_code", code, redirect_uri: redirectUri,
            client_id: "facis-ai-insight-ui", code_verifier: verifier,
        }),
    });
    const tok = await r2.json();
    if (!tok.access_token) throw new Error("no access_token: " + JSON.stringify(tok).slice(0, 200));
    const claims = JSON.parse(Buffer.from(tok.id_token.split(".")[1], "base64url").toString());
    return { accessToken: tok.access_token, idToken: tok.id_token, claims };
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

// --- canned lakehouse rows + profile-filtered preview helpers ----------------
// Canned gold.net_grid_hourly rows (the real Trino read is mocked locally).
// Dates deliberately span the two ODRL contract windows: 4 rows in H1 2026
// (analytics contract, data_analyst), 1 row in Aug 2026 (neither contract),
// 4 rows from 2026-10-01 (operations contract, operator).
const NET_GRID_ASSETS = {
    "dataset:facis:net-grid-hourly": { layer: "gold", table: "net_grid_hourly", timeColumn: "hour" },
};
const NET_GRID_ROWS = [
    { hour: "2026-03-10T08:00:00Z", avg_consumption_kw: 12.4, avg_generation_kw: 3.1, net_grid_kw: 9.3, avg_price_eur_per_kwh: 2.48, estimated_hourly_cost_eur: 2.48 },
    { hour: "2026-03-10T13:00:00Z", avg_consumption_kw: 21.7, avg_generation_kw: 14.2, net_grid_kw: 7.5, avg_price_eur_per_kwh: 4.11, estimated_hourly_cost_eur: 4.11 },
    { hour: "2026-05-21T03:00:00Z", avg_consumption_kw: 4.1, avg_generation_kw: 0.0, net_grid_kw: 4.1, avg_price_eur_per_kwh: 0.82, estimated_hourly_cost_eur: 0.82 },
    { hour: "2026-06-30T23:00:00Z", avg_consumption_kw: 9.8, avg_generation_kw: 1.2, net_grid_kw: 8.6, avg_price_eur_per_kwh: 1.96, estimated_hourly_cost_eur: 1.96 },
    { hour: "2026-08-15T12:00:00Z", avg_consumption_kw: 15.2, avg_generation_kw: 8.4, net_grid_kw: 6.8, avg_price_eur_per_kwh: 3.04, estimated_hourly_cost_eur: 3.04 },
    { hour: "2026-10-05T09:00:00Z", avg_consumption_kw: 11.0, avg_generation_kw: 2.2, net_grid_kw: 8.8, avg_price_eur_per_kwh: 2.20, estimated_hourly_cost_eur: 2.20 },
    { hour: "2026-10-05T18:00:00Z", avg_consumption_kw: 18.9, avg_generation_kw: 0.4, net_grid_kw: 18.5, avg_price_eur_per_kwh: 3.78, estimated_hourly_cost_eur: 3.78 },
    { hour: "2026-11-02T07:00:00Z", avg_consumption_kw: 10.6, avg_generation_kw: 1.8, net_grid_kw: 8.8, avg_price_eur_per_kwh: 2.12, estimated_hourly_cost_eur: 2.12 },
    { hour: "2026-11-30T22:00:00Z", avg_consumption_kw: 6.4, avg_generation_kw: 0.0, net_grid_kw: 6.4, avg_price_eur_per_kwh: 1.28, estimated_hourly_cost_eur: 1.28 },
];

// normalize '2026-01-01 00:00:00' / '2026-01-01T00:00:00Z' to a comparable ISO string
function normTs(s) {
    s = String(s).trim();
    if (s.endsWith("Z")) return s;
    return s.replace(" ", "T") + "Z";
}

// evaluate ONE predicate term: <col> <op> TIMESTAMP '<lit>' (op in >= <= != = > <).
// The predicate always comes from OPA (vocabulary), never from the client.
function evalTerm(term, row) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*(>=|<=|!=|=|>|<)\s*TIMESTAMP\s+'([^']+)'$/i.exec(term.trim());
    if (!m) throw new Error("unsupported predicate term: " + term);
    const a = normTs(row[m[1]]);
    const b = normTs(m[3]);
    switch (m[2]) {
        case ">=": return a >= b;
        case "<=": return a <= b;
        case "!=": return a !== b;
        case "=": return a === b;
        case ">": return a > b;
        case "<": return a < b;
    }
    return false;
}

// apply a SQL WHERE fragment (AND of comparison terms) to the canned rows
function applyRowPredicate(rows, predicate) {
    if (!predicate) return rows.slice();
    const terms = predicate.split(/\s+AND\s+/i).map((t) => t.trim().replace(/^\(+|\)+$/g, "").trim());
    return rows.filter((row) => terms.every((t) => evalTerm(t, row)));
}

// project exactly the allowed columns
function projectColumns(rows, columns) {
    if (!Array.isArray(columns) || columns.length === 0) return rows.map((r) => Object.assign({}, r));
    return rows.map((r) => {
        const o = {};
        for (const c of columns) o[c] = r[c];
        return o;
    });
}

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

const DEMO_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Flow D demo: local panel</title>
<style>
 /* Same design tokens as the product UI (services/ai-insight-ui/ui/app/src/styles/tokens.css) */
 :root{
   --color-canvas:#E1E7EF; --color-surface:#FFFFFF; --color-primary:#005FFF; --color-primary-hover:#2563EB;
   --color-primary-soft:#ECF4FF; --color-secondary:#3B82F6; --color-text:#1F2937; --color-muted:#6B7280;
   --color-border:#E5E7EB; --color-success:#10B981; --color-success-dark:#15803D; --color-success-soft:#DCFCE7;
   --color-warning:#F59E0B; --color-warning-dark:#92400E; --color-warning-light:#FEF3C7;
   --color-danger:#EF4444; --color-danger-dark:#991B1B; --color-danger-soft:#FEF2F2; --color-danger-light:#FEE2E2;
   --color-info-dark:#1D4ED8; --color-info-light:#DBEAFE; --color-surface-2:#F3F4F6;
   --radius-control:8px; --radius-small:6px; --shadow-soft:0 1px 4px rgba(0,0,0,.10);
   --font-sans:-apple-system,BlinkMacSystemFont,'Segoe UI','Roboto','Helvetica Neue',Arial,sans-serif;
   --font-mono:'JetBrains Mono','Fira Code','Cascadia Code',monospace;
 }
 body{font-family:var(--font-sans);margin:0;background:var(--color-canvas);color:var(--color-text)}
 header{padding:16px 24px;background:var(--color-surface);border-bottom:1px solid var(--color-border);box-shadow:var(--shadow-soft)}
 header h1{font-size:18px;margin:0 0 4px;color:var(--color-text)}
 header .sub{font-size:12px;color:var(--color-muted)}
 main{padding:24px;display:flex;flex-direction:column;gap:16px;max-width:1100px;margin:0 auto}
 section.card{background:var(--color-surface);border:1px solid var(--color-border);border-radius:var(--radius-control);padding:16px 20px;box-shadow:var(--shadow-soft)}
 h2{font-size:12px;color:var(--color-muted);text-transform:uppercase;letter-spacing:.05em;margin:0 0 10px;font-weight:600}
 button{background:var(--color-surface);color:var(--color-text);border:1px solid var(--color-border);border-radius:var(--radius-small);padding:6px 12px;margin:3px;cursor:pointer;font-size:13px;font-family:var(--font-sans);transition:all .15s}
 button:hover{border-color:var(--color-primary);color:var(--color-primary)}
 button.primary{background:var(--color-primary);border-color:var(--color-primary);color:#fff;font-weight:600}
 button.primary:hover{background:var(--color-primary-hover);color:#fff}
 .ok{color:var(--color-success-dark);background:var(--color-success-soft);padding:1px 6px;border-radius:20px;font-size:12px;font-weight:600}
 .ko{color:var(--color-danger-dark);background:var(--color-danger-soft);padding:1px 6px;border-radius:20px;font-size:12px;font-weight:600}
 .warn{color:var(--color-warning-dark);background:var(--color-warning-light);padding:1px 6px;border-radius:20px;font-size:12px;font-weight:600}
 pre{background:var(--color-surface-2);border:1px solid var(--color-border);border-radius:var(--radius-small);padding:10px;max-height:260px;overflow:auto;font-size:12px;white-space:pre-wrap;font-family:var(--font-mono);color:var(--color-text)}
 #claims{color:var(--color-info-dark)}
 table{border-collapse:collapse;width:100%;font-size:12px;margin-top:10px}
 th{background:var(--color-surface-2);text-align:left;padding:6px 10px;border-bottom:1px solid var(--color-border);font-size:11px;text-transform:uppercase;color:var(--color-muted)}
 td{padding:6px 10px;border-bottom:1px solid var(--color-border);font-family:var(--font-mono)}
 .hint{font-size:12px;color:var(--color-muted);margin-top:6px;line-height:1.5}
</style></head><body>
<header><h1>Flow D demo: Lakehouse &amp; AI access (local)</h1>
<div class="sub">Guard: <span id="guard"></span> · OPA: <span id="opaStatus"></span> · API mock: <span id="api"></span></div></header>
<main>
<section class="card">
<h2>1 · Persona (login via the guard, role presented to the stub)</h2>
<button onclick="login('data_scientist')">data_scientist (200)</button>
<button onclick="login('data_analyst')">data_analyst (403 purpose)</button>
<button onclick="login('operator')">operator (403 role)</button>
<pre id="claims">no token</pre>

</section>
<section class="card">
<h2>2 · Workflow steps (real API calls to the mock on :8090)</h2>
<button class="primary" onclick="stepInsight()">Insight energy-summary (expect 200)</button>
<button onclick="stepNoToken()">No token (expect 401)</button>
<button onclick="stepSpam()">Spam 12× (expect 429)</button>
<pre id="result">-</pre>

</section>
<section class="card">
<h2>3 · Policy engine (OPA) live: table / column / row / APISIX route</h2>
<button onclick="opa('facis/ai_insight/allow', {roles: claims.roles||[], purpose: claims.purpose||[]})">ai_insight.allow (purpose)</button>
<button onclick="opa('facis/lakehouse/read', {roles: claims.roles||[], org_did: claims.org_did||'', layer:'gold', table:'net_grid_hourly', columns:['hour','net_grid_kw']})">lakehouse.read (table/column)</button>
<button onclick="opa('facis/lakehouse/read', {roles: claims.roles||[], org_did: claims.org_did||'', layer:'silver', table:'consumer_load', columns:['load_kw']})">lakehouse.read consumer_load (restricted column)</button>
<button onclick="opaRowFilter()">row_filter (row level, token org_did)</button>
<button onclick="opaRowFilter('did:web:org-b.local.test')">row_filter other org (expect deny)</button>
<button onclick="opaApisix()">route APISIX facis.apisix (/lakehouse/data/…)</button>
<pre id="opa">-</pre>

</section>
<section class="card">
<h2>3b · Filtered data preview: rows and columns per profile (TC-GOV-001)</h2>
<button class="primary" onclick="previewData()">Preview gold.net_grid_hourly as my profile</button>
<div class="hint">Compare personas: <b>data_analyst</b> (H1 2026 rows, no cost_eur), <b>administrator</b> (all 9 rows, all columns: the unfiltered contrast), <b>data_scientist</b> (expect 403: no row filter for that role).</div>
<pre id="preview">-</pre>
<div id="table"></div>
</section>
<section class="card">
<h2>4 · Decision journal (ai_insight.* events, credential-free)</h2>
<pre id="events">-</pre>
</section>
</main>

<script>
var token = null, claims = {};
document.getElementById('guard').textContent = location.origin === 'http://localhost:8090' ? 'http://localhost:8444' : '';
function show(id, obj, cls) {
  var el = document.getElementById(id);
  el.textContent = typeof obj === 'string' ? obj : JSON.stringify(obj, null, 1);
  el.className = cls || '';
}
async function req(path, opts) {
  opts = opts || {};
  opts.headers = Object.assign({ 'Content-Type': 'application/json', 'x-agreement-id': 'agreement-ui', 'x-asset-id': 'asset-ui' }, opts.headers || {});
  if (token && !opts.noAuth) opts.headers.Authorization = 'Bearer ' + token;
  var r = await fetch(path, opts);
  var body = await r.json().catch(function(){ return null; });
  return { status: r.status, headers: r.headers, body: body };
}
async function login(role) {
  show('result', 'login ' + role + '…');
  var r = await req('/demo/login', { method: 'POST', body: JSON.stringify({ role: role }), noAuth: true });
  if (r.status === 200) {
    token = r.body.accessToken; claims = r.body.claims;
    show('claims', claims);
    show('result', 'logged in as ' + role + ': 5 min token, claims roles=' + JSON.stringify(claims.roles) + ' purpose=' + JSON.stringify(claims.purpose) + ' org_did=' + claims.org_did, 'ok');
  } else show('result', r.body, 'ko');
}
async function stepInsight() {
  var r = await req('/api/v1/insights/energy-summary', { method: 'POST', body: JSON.stringify({ start_ts: new Date(Date.now()-86400000).toISOString(), end_ts: new Date().toISOString(), timezone: 'UTC' }) });
  show('result', 'HTTP ' + r.status + (r.status === 200 ? ': insight: ' + r.body.summary : ': ' + JSON.stringify(r.body)), r.status === 200 ? 'ok' : 'ko');
}
async function stepNoToken() {
  var r = await req('/api/v1/insights/energy-summary', { method: 'POST', noAuth: true, body: '{}' });
  show('result', 'HTTP ' + r.status + ' WWW-Authenticate=' + r.headers.get('www-authenticate') + ': ' + JSON.stringify(r.body), r.status === 401 ? 'warn' : 'ko');
}
async function stepSpam() {
  var codes = [];
  for (var i = 0; i < 12; i++) {
    var r = await req('/api/v1/insights/anomaly-report', { method: 'POST', body: '{}' });
    codes.push(r.status);
  }
  show('result', '12 requests: ' + codes.join(' ') + ' (expect 429 + Retry-After after 10)', codes.includes('429') ? 'warn' : '');
}
async function opa(query, input) {
  var r = await req('/demo/opa', { method: 'POST', body: JSON.stringify({ query: query, input: input }), noAuth: true });
  show('opa', query + ' → HTTP ' + r.status + '\\n' + JSON.stringify(r.body && r.body.result, null, 1), r.body && r.body.result && r.body.result.allow ? 'ok' : 'ko');
}
async function opaRowFilter(orgOverride) {
  // inject the example row filter into the local OPA (in-memory store), then evaluate
  await req('/demo/opa', { method: 'POST', noAuth: true, body: JSON.stringify({ put: { path: 'facis/vocabulary/lakehouse/row_filters', value: DEMO_ROW_FILTERS } }) });
  var org = orgOverride || claims.org_did || '';
  var r = await req('/demo/opa', { method: 'POST', noAuth: true, body: JSON.stringify({ query: 'facis/lakehouse/row_filter', input: { roles: claims.roles||[], org_did: org, layer: 'gold', table: 'net_grid_hourly' } }) });
  show('opa', 'facis/lakehouse/row_filter org_did=' + org + ' → HTTP ' + r.status + '\\n' + JSON.stringify(r.body && r.body.result, null, 1), r.body && r.body.result && r.body.result.allow ? 'ok' : 'ko');
}
async function opaApisix() {
  var r = await req('/demo/opa', { method: 'POST', noAuth: true, body: JSON.stringify({
    query: 'facis/apisix/result',
    input: { request: { path: '/lakehouse/data/dataset:facis:net-grid-hourly?x=1', method: 'GET', headers: { authorization: 'Bearer ' + (token || '') } } }
  })});
  show('opa', 'facis/apisix/result (route /lakehouse/data/dataset:facis:net-grid-hourly) → HTTP ' + r.status + '\\n' + JSON.stringify(r.body && r.body.result, null, 1), r.body && r.body.result && r.body.result.allow ? 'ok' : 'ko');
}
async function previewData() {
  var r = await req('/demo/data', { method: 'POST', body: JSON.stringify({ assetId: 'dataset:facis:net-grid-hourly' }) });
  if (r.status !== 200) {
    show('preview', 'HTTP ' + r.status + ': ' + JSON.stringify(r.body), 'ko');
    document.getElementById('table').innerHTML = '';
    return;
  }
  var b = r.body;
  show('preview', 'profile roles=' + JSON.stringify(claims.roles) + '\nrow predicate: ' + (b.predicate || '(none)') + '\ncolumns: ' + b.columns.join(', ') + '\nrows: ' + b.rowCount + ' of ' + 9 + ' canned', 'ok');
  var t = document.getElementById('table');
  if (!b.rows.length) { t.innerHTML = ''; return; }
  var cols = b.columns;
  var html = '<table style="border-collapse:collapse;font-size:12px"><tr>' + cols.map(function(c){ return '<th style="border:1px solid #30363d;padding:3px 8px;background:#161b22">' + c + '</th>'; }).join('') + '</tr>';
  for (var row of b.rows) {
    html += '<tr>' + cols.map(function(c){ return '<td style="border:1px solid #30363d;padding:3px 8px">' + (row[c] === undefined ? '' : row[c]) + '</td>'; }).join('') + '</tr>';
  }
  t.innerHTML = html + '</table>';
}
async function pollEvents() {
  try { var r = await req('/demo/events', { noAuth: true }); show('events', r.body.events.join('\\n')); } catch (e) {}
  setTimeout(pollEvents, 1000);
}
pollEvents();
</script></body></html>`;

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const path = url.pathname;
    const correlationId = req.headers["x-correlation-id"] || crypto.randomUUID();
    res.setHeader("x-correlation-id", correlationId);

    try {
        if (req.method === "GET" && path === "/api/v1/health") {
            return send(res, 200, { status: "ok", service: "ai-insight-service (local mock)" });
        }
        if (path === "/demo") {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            return res.end(DEMO_HTML);
        }
        if (req.method === "POST" && path === "/demo/login") {
            const { role } = await readBody(req);
            try {
                const t = await guardLogin(String(role || "data_scientist"));
                log("demo.login", { result: "ok", role: t.claims.roles, sub: t.claims.sub });
                return send(res, 200, t);
            } catch (e) {
                log("demo.login", { result: "error", reason: String(e.message || e) });
                return send(res, 502, { detail: String(e.message || e) });
            }
        }
        if (req.method === "GET" && path === "/demo/events") {
            return send(res, 200, { events: eventLog.slice(-60) });
        }
        if (req.method === "POST" && path === "/demo/opa") {
            const { query, input, put } = await readBody(req);
            // read-only demo endpoint: writes to the policy engine are refused
            if (put) return send(res, 403, { detail: "demo endpoint is read-only: no writes to the policy engine" });
            try {
                const d = await opaEval(query, input);
                const obj = d && typeof d === "object" ? d : { value: d };
                log("ai_insight.opa_decision", { correlationId, query, result: obj.allow === false ? "denied" : "allowed", reason: obj.reason || "", predicate: obj.predicate || "", policyVersion: POLICY_VERSION, sub: "demo-panel" });
                return send(res, 200, { result: d });
            } catch (e) {
                return send(res, 503, { detail: String(e.message || e) });
            }
        }
        if (req.method === "POST" && path === "/demo/data") {
            // Profile-filtered data preview: verified token -> OPA enforce ->
            // apply the returned row predicate + column projection to the
            // canned rows. Same policy path as the real data plane.
            const auth = await verify(req);
            if (auth.error) return send(res, auth.error.status, { detail: auth.error.detail }, { "www-authenticate": "Bearer" });
            const { assetId } = await readBody(req);
            const asset = NET_GRID_ASSETS[String(assetId || "dataset:facis:net-grid-hourly")];
            if (!asset) return send(res, 404, { detail: "unknown assetId (mocked assets: " + Object.keys(NET_GRID_ASSETS).join(", ") + ")" });
            let d;
            try {
                d = await opaEval("facis/lakehouse/enforce", {
                    roles: auth.identity.roles, org_did: auth.identity.org_did || "",
                    layer: asset.layer, table: asset.table, columns: [],
                });
            } catch (e) {
                log("ai_insight.opa_decision", { correlationId, query: "facis/lakehouse/enforce", result: "denied", reason: String(e.message || e), policyVersion: POLICY_VERSION, sub: auth.identity.sub });
                return send(res, 503, { detail: "policy engine unavailable (fail closed)" });
            }
            log("ai_insight.opa_decision", { correlationId, query: "facis/lakehouse/enforce", result: d.allow ? "allowed" : "denied", reason: d.reason, predicate: d.predicate || "", policyVersion: POLICY_VERSION, sub: auth.identity.sub, roles: auth.identity.roles });
            if (!d.allow) return send(res, 403, { detail: "Policy engine denied: " + d.reason });
            try {
                const filtered = applyRowPredicate(NET_GRID_ROWS, d.predicate || "");
                const rows = projectColumns(filtered, d.columns);
                log("demo.data", { correlationId, assetId: assetId || "dataset:facis:net-grid-hourly", roles: auth.identity.roles, predicate: d.predicate || "", columns: d.columns, rowCount: rows.length });
                return send(res, 200, {
                    assetId: assetId || "dataset:facis:net-grid-hourly", layer: asset.layer, table: asset.table,
                    predicate: d.predicate || "", columns: d.columns || [], rowCount: rows.length, rows,
                });
            } catch (e) {
                return send(res, 502, { detail: "row predicate not applicable locally: " + String(e.message || e) });
            }
        }
        // --- DSP contract path (same policy as the demo panel: facis.contract) ---
        // The three endpoints below let the UI show the data a caller may see
        // THROUGH a DSP contract (date window + columns of the agreement), and
        // revoke it. All Bearer-verified; the provider-side check (the caller's
        // org must be the contract's assignee) mirrors the panel's providerDecision.
        if (req.method === "GET" && path === "/demo/contracts") {
            const auth = await verify(req);
            if (auth.error) return send(res, auth.error.status, { detail: auth.error.detail }, { "www-authenticate": "Bearer" });
            const contracts = (await opaGet("facis/vocabulary/contracts")) || {};
            return send(res, 200, { contracts });
        }
        if (req.method === "POST" && path === "/demo/contract-data") {
            const auth = await verify(req);
            if (auth.error) return send(res, auth.error.status, { detail: auth.error.detail }, { "www-authenticate": "Bearer" });
            const b = await readBody(req);
            const contractType = String(b.contractType || "");
            if (!contractType) return send(res, 422, { detail: "contractType is required" });
            const asset = NET_GRID_ASSETS[String(b.assetId || "dataset:facis:net-grid-hourly")];
            if (!asset) return send(res, 404, { detail: "unknown assetId (mocked assets: " + Object.keys(NET_GRID_ASSETS).join(", ") + ")" });
            const allCols = Object.keys(NET_GRID_ROWS[0] || {});
            let d;
            try {
                d = await opaEval("facis/contract/enforce", {
                    contract_type: contractType, roles: auth.identity.roles,
                    org_did: auth.identity.org_did || "", columns: allCols,
                });
            } catch (e) {
                log("ai_insight.opa_decision", { correlationId, query: "facis/contract/enforce", result: "denied", reason: String(e.message || e), policyVersion: POLICY_VERSION, sub: auth.identity.sub });
                return send(res, 503, { detail: "policy engine unavailable (fail closed)" });
            }
            const contracts = (await opaGet("facis/vocabulary/contracts")) || {};
            const c = contracts[contractType] || null;
            if (d.allow && c && c.assignee && auth.identity.org_did !== c.assignee) {
                d = { allow: false, reason: "no valid agreement with " + (auth.identity.org_did || "(no org)") + " (contract assignee is " + c.assignee + ")", predicate: "", columns: [] };
            }
            log("demo.contract.data", { correlationId, contractType, roles: auth.identity.roles, org_did: auth.identity.org_did, allow: d.allow, reason: d.reason, predicate: d.predicate || "", columns: d.columns, policyVersion: POLICY_VERSION, sub: auth.identity.sub });
            if (!d.allow) return send(res, 403, { decision: d });
            try {
                const filtered = applyRowPredicate(NET_GRID_ROWS, d.predicate || "");
                const rows = projectColumns(filtered, d.columns || []);
                return send(res, 200, { decision: d, contract: c, columns: d.columns || [], rowCount: rows.length, rows });
            } catch (e) {
                return send(res, 502, { detail: "row predicate not applicable locally: " + String(e.message || e) });
            }
        }
        if (req.method === "DELETE" && path === "/demo/contract") {
            const auth = await verify(req);
            if (auth.error) return send(res, auth.error.status, { detail: auth.error.detail }, { "www-authenticate": "Bearer" });
            const b = await readBody(req);
            const contractType = String(b.contractType || "");
            if (!contractType) return send(res, 422, { detail: "contractType is required" });
            await opaDelete("facis/vocabulary/contracts/" + encodeURIComponent(contractType));
            log("demo.contract.revoke", { correlationId, contractType, sub: auth.identity.sub });
            return send(res, 200, { status: "revoked", contractType });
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

async function verifyToken(token) {
    const keys = await jwks();
    // createLocalJWKSet over the fetched keys (not createRemoteJWKSet, which
    // has its own cache): the retry below must really refetch after a guard
    // restart rotated the signing keys.
    return jose.jwtVerify(token, jose.createLocalJWKSet({ keys }), {
        issuer: ISSUER,
        audience: AUDIENCE,
        clockTolerance: 5,
    });
}

async function verify(req) {
    const h = String(req.headers.authorization || "");
    const m = /^Bearer\s+(.+)$/i.exec(h.trim());
    if (!m) return { error: { status: 401, detail: "Authorization: Bearer <access token> is required" } };
    try {
        let payload;
        try {
            ({ payload } = await verifyToken(m[1]));
        } catch (e) {
            // not an expiry problem: the guard may have been restarted with
            // new signing keys while our JWKS cache (5 min) is stale: drop it
            // and retry once against fresh keys before rejecting
            if (e && e.code === "ERR_JWT_EXPIRED") throw e;
            jwksCache = null;
            ({ payload } = await verifyToken(m[1]));
        }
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

// start the server only when run directly, so tests can require the helpers
if (require.main === module) {
    server.listen(PORT, "127.0.0.1", () => {
        process.stdout.write(JSON.stringify({
            event: "mock_insight_api.listening", port: PORT, issuer: ISSUER, audience: AUDIENCE,
            opa: OPA_URL, policyVersion: POLICY_VERSION, rpm: RPM, note: "Trino/LLM mocked; auth+OPA real",
        }) + "\n");
    });
}

module.exports = { NET_GRID_ROWS, NET_GRID_ASSETS, applyRowPredicate, projectColumns, evalTerm, normTs };
