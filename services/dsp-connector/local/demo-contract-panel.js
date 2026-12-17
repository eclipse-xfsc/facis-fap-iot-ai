#!/usr/bin/env node
"use strict";

// Local demo panel for the DSP contract lifecycle (create -> enforce ->
// revoke), for a laptop demo without a cluster. What is REAL here: every
// decision goes through the local OPA (`opa run --server --addr 127.0.0.1:8181`)
// serving infrastructure/opa/bundle, including facis.contract.enforce with
// the contract's own date window AND columns term. Creating a contract writes
// the agreement into the OPA store exactly where the vocabulary lives
// (data.facis.vocabulary.contracts), the same place the DSP negotiation
// finalization would land it; revoking deletes it. What is MOCKED: the
// connector HTTP endpoints (negotiation/transfer) and the Trino rows (canned
// monthly rows for gold.net_grid_hourly, filtered by the predicate OPA
// returned). The panel lists the active contracts from the OPA store on load,
// so a page reload does not lose them. The test buttons use simulated personas
// (roles/org_did claims); the panel also exposes a real OAuth2 authorization
// code + PKCE login against Keycloak (/demo/auth -> /callback) for manual use.
//
// Run everything with one command: services/dsp-connector/local/run-demo.sh
// Headless check of the whole scenario: services/dsp-connector/local/demo-contract-panel.test.sh
// Scenario doc: docs/demo-scenario-contract.md
//
// Panel API (all JSON unless noted):
//   GET  /demo/health
//   GET  /demo/auth                 -> 302 to Keycloak (starts code + PKCE flow)
//   GET  /callback?code&state       -> token exchange, sets the session cookie
//   GET  /demo/me                   -> 200 {claims} of the session, or 401
//   POST /demo/logout               -> drops the session
//   POST /demo/contract   {orgDid, role, dateFrom, dateTo, columns[]}
//                         -> 201 {contractType, contract}
//   GET  /demo/contracts            -> the contracts currently in the OPA store
//   DELETE /demo/contract {contractType}  -> revocation: removes the contract
//   POST /demo/check      {contractType, role?, org_did?, columns?}
//                         -> provider decision: OPA facis.contract/enforce +
//                            assignee binding check; session claims when no
//                            role/org_did given
//   POST /demo/data       {contractType, role?, org_did?}
//                         -> enforce + applies the returned date predicate and
//                            column projection to the canned rows
//   GET  /demo/events               -> decision journal (credential-free)
//
// Env: PORT=8091, OPA_URL=http://127.0.0.1:8181,
//      KC_URL=http://localhost:8080, KC_REALM=facis, KC_CLIENT=facis-dsp-demo,
//      KC_CLIENT_SECRET (confidential client; empty = public client with PKCE),
//      KC_REDIRECT (default http://localhost:<PORT>/callback)

const http = require("http");
const crypto = require("crypto");

const PORT = Number(process.env.PORT || 8091);
const OPA_URL = (process.env.OPA_URL || "http://127.0.0.1:8181").replace(/\/+$/, "");
const KC_URL = (process.env.KC_URL || "http://localhost:8080").replace(/\/+$/, "");
const KC_REALM = process.env.KC_REALM || "facis";
const KC_CLIENT = process.env.KC_CLIENT || "facis-dsp-demo";
const KC_CLIENT_SECRET = process.env.KC_CLIENT_SECRET || "";
const KC_REDIRECT = process.env.KC_REDIRECT || `http://localhost:${PORT}/callback`;

const DATASET = "dataset:facis:net-grid-hourly";
// Org1 = City, the data owner / assigner of every demo contract (did:web:facis.city.example
// in the shipped contracts.json); Org2 = Energy Coop, the consumer named by DEMO_TERMS.orgDid
const PROVIDER_DID = "did:web:facis.city.example";
const LAYER = "gold";
const TABLE = "net_grid_hourly";
const TIME_COLUMN = "hour";
<<<<<<< HEAD
const ALL_COLUMNS = ["hour", "avg_consumption_kw", "avg_generation_kw", "net_grid_kw", "avg_price_eur_per_kwh", "estimated_hourly_cost_eur"];
=======
const ALL_COLUMNS = ["hour", "zone_id", "consumption_kw", "generation_kw", "net_grid_kw", "cost_eur"];
>>>>>>> fork/fix/apisix-row-column-headers

// the demo contract's terms, fixed so the panel only reads them; they are
// enforced by OPA exactly as displayed
const DEMO_TERMS = {
    orgDid: "did:web:facis.energy-coop.example",
    role: "data_analyst",
    dateFrom: "2026-01-01T00:00:00Z",
    dateTo: "2026-07-01T00:00:00Z",
<<<<<<< HEAD
    columns: ["hour", "avg_consumption_kw", "avg_generation_kw", "net_grid_kw"],
=======
    columns: ["hour", "zone_id", "consumption_kw", "net_grid_kw"],
>>>>>>> fork/fix/apisix-row-column-headers
};

// canned gold.net_grid_hourly rows: one per month of 2026, deterministic
const CANNED_ROWS = Array.from({ length: 12 }, (_, i) => {
    const mm = String(i + 1).padStart(2, "0");
<<<<<<< HEAD
    const avg_consumption_kw = 40 + i * 3;
    const avg_generation_kw = 10 + i * 2;
    const net_grid_kw = avg_consumption_kw - avg_generation_kw;
    const avg_price_eur_per_kwh = Math.round((18 + i) * 0.01 * 100) / 100;
    return {
        hour: `2026-${mm}-01T00:00:00Z`,
        avg_consumption_kw,
        avg_generation_kw,
        net_grid_kw,
        avg_price_eur_per_kwh,
        estimated_hourly_cost_eur: Math.round(net_grid_kw * avg_price_eur_per_kwh * 100) / 100,
=======
    const consumption = 40 + i * 3;
    const generation = 10 + i * 2;
    return {
        hour: `2026-${mm}-01T00:00:00Z`,
        zone_id: "zone-" + ((i % 3) + 1),
        consumption_kw: consumption,
        generation_kw: generation,
        net_grid_kw: consumption - generation,
        cost_eur: Math.round((consumption * 0.21 + i) * 100) / 100,
>>>>>>> fork/fix/apisix-row-column-headers
    };
});

const eventLog = []; // ring buffer of decision events, shown in the panel
function log(event, fields) {
    const line = JSON.stringify({ event, at: new Date().toISOString(), ...fields });
    process.stdout.write(line + "\n");
    eventLog.push(line);
    if (eventLog.length > 200) eventLog.shift();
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

async function opaPut(path, value) {
    const r = await fetch(OPA_URL + "/v1/data/" + path, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(value),
    });
    if (!r.ok) throw new Error("OPA PUT HTTP " + r.status);
}

async function opaDelete(path) {
    const r = await fetch(OPA_URL + "/v1/data/" + path, { method: "DELETE" });
    if (!r.ok && r.status !== 404) throw new Error("OPA DELETE HTTP " + r.status);
}

async function opaGet(path) {
    const r = await fetch(OPA_URL + "/v1/data/" + path);
    if (!r.ok) throw new Error("OPA GET HTTP " + r.status);
    return (await r.json()).result;
}

// apply the SQL date predicate OPA returned to the canned rows: extract the
// TIMESTAMP bounds on the time column (gteq / lt) and filter the rows
function applyDatePredicate(predicate, rows) {
    if (!predicate) return rows;
    let lo = null, hi = null;
    const ge = predicate.match(new RegExp(TIME_COLUMN + " >= TIMESTAMP '([^']+)'"));
    const lt = predicate.match(new RegExp(TIME_COLUMN + " < TIMESTAMP '([^']+)'"));
    if (ge) lo = ge[1];
    if (lt) hi = lt[1];
    const rowTs = (r) => r[TIME_COLUMN].replace("T", " ").replace("Z", "");
    return rows.filter((r) => {
        const t = rowTs(r);
        if (lo && t < lo) return false;
        if (hi && t >= hi) return false;
        return true;
    });
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        let data = "";
        req.on("data", (c) => { data += c; if (data.length > 1e6) req.destroy(); });
        req.on("end", () => {
            try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(new Error("invalid JSON body")); }
        });
        req.on("error", reject);
    });
}

function send(res, status, obj) {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(obj));
}

// Provider-side decision: OPA enforces the contract terms (role, date window,
// columns), and the provider additionally checks that the caller's organisation
// is the agreement's assignee, the check the DSP data path documents as done
// separately from facis.contract (see contract.rego, enforce_org comment): a
// valid contract exists only between the assigner (City) and the assignee.
async function providerDecision(contractType, input) {
    let decision = await opaEval("facis/contract/enforce", input);
    if (decision.allow) {
        const contracts = (await opaGet("facis/vocabulary/contracts")) || {};
        const c = contracts[contractType];
        if (c && c.assignee && input.org_did !== c.assignee) {
            decision = {
                allow: false,
                reason: "no valid agreement between " + (c.assigner || PROVIDER_DID) + " and " + input.org_did + " (the contract's assignee is " + c.assignee + ")",
                predicate: "",
                columns: [],
            };
        }
    }
    return decision;
}

// in-memory sessions and pending login flows (local demo, single process)
const sessions = new Map();   // sessionId -> claims
const pendingLogins = new Map(); // state -> {verifier, nonce}

function readSession(req) {
    const cookie = req.headers.cookie || "";
    const m = cookie.match(/demo_session=([a-f0-9]+)/);
    if (!m) return null;
    return sessions.get(m[1]) || null;
}

function decodeJwtPayload(token) {
    return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
}

const PANEL = `<html lang="en"><head><meta charset="utf-8"><title>DSP contract demo: local panel</title>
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
 body{font-family:var(--font-sans);margin:0;background:var(--color-canvas);color:var(--color-text);line-height:1.5}
 header{padding:20px 28px;background:var(--color-surface);border-bottom:1px solid var(--color-border);box-shadow:var(--shadow-soft)}
 header h1{font-size:20px;margin:0 0 6px;color:var(--color-text)}
 header .sub{font-size:13px;color:var(--color-muted);line-height:1.6}
 main{padding:28px;display:flex;gap:20px;max-width:1360px;margin:0 auto;align-items:flex-start}
 .left{flex:1;display:flex;flex-direction:column;gap:20px;min-width:0}
 aside.journal{width:360px;flex-shrink:0;position:sticky;top:20px}
 aside.journal pre{max-height:75vh;font-size:11px}
 section.card,aside.card{background:var(--color-surface);border:1px solid var(--color-border);border-radius:var(--radius-control);padding:20px 24px;box-shadow:var(--shadow-soft)}
 h2{font-size:12.5px;color:var(--color-muted);text-transform:uppercase;letter-spacing:.05em;margin:0 0 14px;font-weight:600}
 h3{font-size:12.5px;color:var(--color-muted);margin:20px 0 10px;font-weight:600}
 .desc{font-size:14px;line-height:1.6;margin-bottom:12px}
 .contract-item{font-size:12.5px;padding:10px 0;line-height:1.6;border-bottom:1px solid var(--color-border)}
 .contract-item:last-child{border-bottom:none}
 .contract-item .hint{font-family:var(--font-mono)}
 .btn-row{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}
 button{background:var(--color-surface);color:var(--color-text);border:1px solid var(--color-border);border-radius:var(--radius-small);padding:8px 14px;cursor:pointer;font-size:13px;font-family:var(--font-sans);transition:all .15s}
 button:hover{border-color:var(--color-primary);color:var(--color-primary)}
 button.primary{background:var(--color-primary);border-color:var(--color-primary);color:#fff;font-weight:600}
 button.primary:hover{background:var(--color-primary-hover);color:#fff}
 button.danger{border-color:var(--color-danger);color:var(--color-danger-dark)}
 button.danger:hover{background:var(--color-danger-soft)}
 button.small{padding:3px 10px;font-size:11.5px;margin-left:10px}
 .ok{color:var(--color-success-dark);background:var(--color-success-soft);padding:2px 8px;border-radius:20px;font-size:12px;font-weight:600}
 .ko{color:var(--color-danger-dark);background:var(--color-danger-soft);padding:2px 8px;border-radius:20px;font-size:12px;font-weight:600}
 .warn{color:var(--color-warning-dark);background:var(--color-warning-light);padding:2px 8px;border-radius:20px;font-size:12px;font-weight:600}
 pre{background:var(--color-surface-2);border:1px solid var(--color-border);border-radius:var(--radius-small);padding:12px;margin:14px 0 0;max-height:280px;overflow:auto;font-size:12.5px;white-space:pre-wrap;font-family:var(--font-mono);color:var(--color-text)}
 details{margin-top:12px}
 summary{cursor:pointer;font-size:12.5px;color:var(--color-muted)}
 details pre{margin-top:8px}
 .hint{font-size:12.5px;color:var(--color-muted);margin-top:8px;line-height:1.6}
</style></head><body>
<header><h1>DSP contract demo: create / revoke (local)</h1>
<div class="sub">OPA: <span id="opaStatus">checking...</span> · panel: <span id="self"></span> · Org1 City (data owner): did:web:facis.city.example · Org2 Energy Coop (consumer): did:web:facis.energy-coop.example · dataset: dataset:facis:net-grid-hourly (gold.net_grid_hourly)</div></header>
<main>
<div class="left">
<section class="card">
<h2>1 · Create the contract between City (Org1, data owner) and Energy Coop (Org2, consumer)</h2>
<div id="contractDesc" class="desc">-</div>
<details><summary>raw JSON</summary><pre id="terms">-</pre></details>
<div class="btn-row"><button class="primary" onclick="createContract()">Create contract</button></div>
<pre id="out1">-</pre>
</section>
<section class="card">
<h2>2 · Active contracts — test access, then revoke one</h2>
<div id="contracts"><span class="hint">loading...</span></div>
<h3>Test access (single output)</h3>
<div id="testsWith">
<span class="hint">an active demo contract exists: the Energy Coop analyst must be allowed</span>
<div class="btn-row">
<button onclick="testUser(0)">Energy Coop user · data_analyst (expect allow)</button>
<button onclick="testUser(1)">Energy Coop user · operator (expect deny: role not in contract)</button>
<button onclick="testUser(2)">Mobility Lab user · data_analyst (expect deny: no contract City-Mobility Lab)</button>
</div>
</div>
<div id="testsWithout" style="display:none">
<span class="hint">no active demo contract: everything must be denied</span>
<div class="btn-row">
<button onclick="testAfterRevoke('check')">Policy check as Energy Coop analyst (expect deny)</button>
<button onclick="testAfterRevoke('data')">Data preview as Energy Coop analyst (expect deny)</button>
</div>
</div>
<pre id="out2">-</pre>
</section>
</div>
<aside class="card journal">
<h2>Journal (credential-free)</h2>
<pre id="events">-</pre>
</aside>
</main>
<script>
var ALL_COLUMNS = ${JSON.stringify(ALL_COLUMNS)};
var DEMO_TERMS = ${JSON.stringify(DEMO_TERMS)};
var lastCreate = '', lastRevoked = '', contractsCache = {};
var USERS = [
  { label: 'Energy Coop user · data_analyst', role: 'data_analyst', org: DEMO_TERMS.orgDid, expect: true },
  { label: 'Energy Coop user · operator',     role: 'operator',     org: DEMO_TERMS.orgDid, expect: false },
  { label: 'Mobility Lab user · data_analyst', role: 'data_analyst', org: 'did:web:facis.mobility-lab.example', expect: false }
];
document.getElementById('self').textContent = location.origin;
renderTerms(DEMO_TERMS);
loadContracts();
fetch('/demo/health', {headers:{'x-probe':'1'}}).then(function(r){return r.json()}).then(function(h){
  document.getElementById('opaStatus').textContent = h.opa;
}).catch(function(){ document.getElementById('opaStatus').textContent = 'UNREACHABLE'; });
function show(id, obj, cls) {
  var el = document.getElementById(id);
  el.textContent = typeof obj === 'string' ? obj : JSON.stringify(obj, null, 1);
  el.className = cls || '';
}
async function req(path, opts) {
  opts = opts || {};
  opts.headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
  var r = await fetch(path, opts);
  var body = await r.json().catch(function(){ return null; });
  return { status: r.status, body: body };
}
// one-line English description of the contract terms; the raw JSON sits
// collapsed in the <details> block under the gray frame
function describeTerms(t) {
  var org = t.assignee || t.orgDid;
  var provider = t.assigner || 'City (did:web:facis.city.example)';
  var role = t.roles ? t.roles.join(', ') : t.role;
  var dataset = t.dataset || 'dataset:facis:net-grid-hourly';
  var from = t.date_from || t.dateFrom || '';
  var to = t.date_to || t.dateTo || '';
  var win = from && to ? 'from ' + from + ' to ' + to
    : from ? 'from ' + from + ' (open-ended)'
    : 'with no date bound';
  var cols = (t.columns && t.columns.length) ? t.columns.join(', ') : 'all columns';
  var id = t.contractType ? 'Contract ' + t.contractType : 'Demo contract';
  return id + ': ' + provider + ' grants ' + org + ' the right to use ' + dataset + ' as ' + role + ', ' + win + ', columns: ' + cols + '.';
}
function renderTerms(t) {
  document.getElementById('contractDesc').textContent = describeTerms(t);
  document.getElementById('terms').textContent = JSON.stringify(t, null, 1);
}
// the active contracts, read from the OPA store: they survive a page reload
async function loadContracts() {
  var r = await req('/demo/contracts');
  contractsCache = (r.body && r.body.contracts) || {};
  renderContracts();
  updateTestButtons();
}
// show only the test buttons that match the current state: with an active
// demo contract the analyst must be allowed, without one everything is denied
function updateTestButtons() {
  var has = !!currentContract();
  document.getElementById('testsWith').style.display = has ? '' : 'none';
  document.getElementById('testsWithout').style.display = has ? 'none' : '';
}
// the contract the test buttons run against: the most recent demo contract
function currentContract() {
  var demoKeys = Object.keys(contractsCache).filter(function(k){ return k.indexOf(':demo-') > 0; });
  return demoKeys.length ? demoKeys[demoKeys.length - 1] : null;
}
function renderContracts() {
  var el = document.getElementById('contracts');
  var keys = Object.keys(contractsCache);
  if (!keys.length) { el.innerHTML = '<span class="hint">none</span>'; return; }
  el.innerHTML = '';
  keys.forEach(function(k) {
    var c = contractsCache[k];
    var div = document.createElement('div');
    div.className = 'contract-item';
    var span = document.createElement('span');
    span.className = 'hint';
    span.textContent = describeTerms(Object.assign({ contractType: k }, c));
    div.appendChild(span);
    var b = document.createElement('button');
    b.textContent = 'revoke';
    b.className = 'danger small';
    b.onclick = function(){ revoke(k); };
    div.appendChild(b);
    el.appendChild(div);
  });
}
async function createContract() {
  var r = await req('/demo/contract', { method: 'POST', body: JSON.stringify(DEMO_TERMS) });
  if (r.status === 201) {
    r.body.contract.contractType = r.body.contractType;
    lastCreate = 'created: ' + r.body.contractType;
    renderTerms(r.body.contract);
    show('out1', lastCreate, 'ok');
  } else {
    lastCreate = 'HTTP ' + r.status + ': ' + JSON.stringify(r.body);
    show('out1', lastCreate + ' (is OPA running? see the header)', 'ko');
  }
  loadContracts();
}
function needContract(outId) {
  if (currentContract()) return false;
  show(outId, 'no active demo contract: create one in block 1' + (lastCreate ? ' | last create result: ' + lastCreate : ''), 'warn');
  return true;
}
async function testUser(i) {
  if (needContract('out2')) return;
  var u = USERS[i], ct = currentContract();
  var r = await req('/demo/check', { method: 'POST', body: JSON.stringify({ contractType: ct, role: u.role, org_did: u.org }) });
  var d = (r.body && r.body.decision) || {};
  var pass = d.allow === u.expect;
  show('out2', u.label + ' [' + u.role + ' @ ' + u.org + '] on ' + ct + ' -> allow=' + d.allow + ', ' + (pass ? 'OK' : 'UNEXPECTED') + (d.reason ? ' | ' + d.reason : ''), pass ? 'ok' : 'ko');
}
async function revoke(ct) {
  var r = await req('/demo/contract', { method: 'DELETE', body: JSON.stringify({ contractType: ct }) });
  if (r.status === 200) lastRevoked = ct;
  show('out2', 'revoke ' + ct + ' -> HTTP ' + r.status + ': ' + JSON.stringify(r.body), r.status === 200 ? 'ok' : 'ko');
  loadContracts();
}
async function testAfterRevoke(kind) {
  var u = USERS[0], ct = currentContract() || lastRevoked;
  if (!ct) { show('out2', 'nothing to test yet: create a contract in block 1 first', 'warn'); return; }
  if (kind === 'check') {
    var r = await req('/demo/check', { method: 'POST', body: JSON.stringify({ contractType: ct, role: u.role, org_did: u.org }) });
    var d = (r.body && r.body.decision) || {};
    var denied = d.allow === false;
    show('out2', 'policy check [' + u.role + ' @ ' + u.org + '] on ' + ct + ' -> allow=' + d.allow + ', ' + (denied ? 'deny OK' : 'UNEXPECTED') + (d.reason ? ' | ' + d.reason : ''), denied ? 'ok' : 'ko');
  } else {
    var r2 = await req('/demo/data', { method: 'POST', body: JSON.stringify({ contractType: ct, role: u.role, org_did: u.org }) });
    var ok = r2.status === 403;
    show('out2', 'data preview on ' + ct + ' -> HTTP ' + r2.status + ', ' + (ok ? 'deny OK' : 'UNEXPECTED') + ' | ' + JSON.stringify((r2.body && r2.body.decision) || r2.body), ok ? 'ok' : 'ko');
  }
}
async function pollEvents() {
  try { var r = await req('/demo/events'); show('events', r.body.events.join('\\\\n')); } catch (e) {}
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
        if (req.method === "GET" && path === "/") {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            return res.end(PANEL);
        }
        if (req.method === "GET" && path === "/demo/health") {
            let opa = "ok";
            try { await opaGet("facis/vocabulary/contracts"); } catch (e) { opa = "UNREACHABLE: " + e.message; }
            return send(res, 200, { status: "ok", opa, opaUrl: OPA_URL, panel: "http://localhost:" + PORT + "/" });
        }
        if (req.method === "GET" && path === "/demo/auth") {
            const state = crypto.randomUUID();
            const nonce = crypto.randomUUID();
            const verifier = crypto.randomBytes(32).toString("base64url");
            pendingLogins.set(state, { verifier, nonce });
            const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
            const q = new URLSearchParams({
                response_type: "code",
                client_id: KC_CLIENT,
                redirect_uri: KC_REDIRECT,
                scope: "openid",
                state,
                nonce,
                code_challenge: challenge,
                code_challenge_method: "S256",
            });
            res.writeHead(302, { location: `${KC_URL}/realms/${KC_REALM}/protocol/openid-connect/auth?${q}` });
            return res.end();
        }
        if (req.method === "GET" && path === "/callback") {
            const code = url.searchParams.get("code") || "";
            const state = url.searchParams.get("state") || "";
            const pending = pendingLogins.get(state);
            if (!code || !pending) return send(res, 400, { error: "unknown or expired login state" });
            pendingLogins.delete(state);
            const r = await fetch(`${KC_URL}/realms/${KC_REALM}/protocol/openid-connect/token`, {
                method: "POST",
                headers: { "content-type": "application/x-www-form-urlencoded" },
                body: new URLSearchParams({
                    grant_type: "authorization_code",
                    client_id: KC_CLIENT,
                    ...(KC_CLIENT_SECRET ? { client_secret: KC_CLIENT_SECRET } : {}),
                    code,
                    redirect_uri: KC_REDIRECT,
                    code_verifier: pending.verifier,
                }),
            });
            if (!r.ok) return send(res, 502, { error: "Keycloak token endpoint answered HTTP " + r.status });
            const payload = decodeJwtPayload((await r.json()).access_token);
            const claims = {
                sub: payload.sub,
                roles: (payload.realm_access && payload.realm_access.roles) || payload.roles || [],
                org_did: payload.org_did || "",
                purpose: payload.purpose || [],
            };
            const sessionId = crypto.randomBytes(16).toString("hex");
            sessions.set(sessionId, claims);
            log("demo.login", { sub: claims.sub, roles: claims.roles, org_did: claims.org_did, flow: "authorization_code+pkce", correlationId });
            res.writeHead(200, {
                "content-type": "text/html; charset=utf-8",
                "set-cookie": `demo_session=${sessionId}; Path=/; HttpOnly`,
            });
            return res.end(`<html><body style="font-family:sans-serif"><p>Logged in. Claims from the access token:</p><pre>${JSON.stringify(claims, null, 1)}</pre><p><a href="/">back to the panel</a></p></body></html>`);
        }
        if (req.method === "GET" && path === "/demo/me") {
            const claims = readSession(req);
            if (!claims) return send(res, 401, { error: "no session" });
            return send(res, 200, { claims });
        }
        if (req.method === "POST" && path === "/demo/logout") {
            const cookie = req.headers.cookie || "";
            const m = cookie.match(/demo_session=([a-f0-9]+)/);
            if (m) sessions.delete(m[1]);
            res.writeHead(200, { "content-type": "application/json", "set-cookie": "demo_session=; Path=/; Max-Age=0" });
            return res.end(JSON.stringify({ status: "logged out" }));
        }
        if (req.method === "POST" && path === "/demo/contract") {
            const b = await readBody(req);
            const orgDid = String(b.orgDid || "").trim();
            const role = String(b.role || "").trim();
            const dateFrom = String(b.dateFrom || "").trim();
            const dateTo = String(b.dateTo || "").trim();
            const columns = Array.isArray(b.columns) ? b.columns.filter((c) => ALL_COLUMNS.includes(c)) : [];
            if (!/^did:(web|key):[A-Za-z0-9._%:-]+$/.test(orgDid)) return send(res, 422, { error: "orgDid must be a well-formed DID" });
            if (!role) return send(res, 422, { error: "role is required" });
            if (dateFrom && isNaN(Date.parse(dateFrom))) return send(res, 422, { error: "dateFrom must be ISO 8601" });
            if (dateTo && isNaN(Date.parse(dateTo))) return send(res, 422, { error: "dateTo must be ISO 8601" });
            if (!columns.length) return send(res, 422, { error: "select at least one visible column" });
            const contractType = `urn:facis:contract:net-grid-hourly:demo-${Date.now().toString(36)}`;
            const contract = {
                type: "odrl:Agreement",
                dataset: DATASET,
                layer: LAYER,
                table: TABLE,
                time_column: TIME_COLUMN,
                roles: [role],
                date_from: dateFrom,
                date_to: dateTo,
                columns: columns,
                assigner: PROVIDER_DID,
                assignee: orgDid,
            };
            await opaPut("facis/vocabulary/contracts/" + encodeURIComponent(contractType), contract);
            log("demo.contract.create", { contractType, assignee: orgDid, role, date_from: dateFrom, date_to: dateTo, columns, correlationId });
            return send(res, 201, { status: "created", contractType, contract });
        }
        if (req.method === "GET" && path === "/demo/contracts") {
            const contracts = (await opaGet("facis/vocabulary/contracts")) || {};
            return send(res, 200, { contracts });
        }
        if (req.method === "DELETE" && path === "/demo/contract") {
            const b = await readBody(req);
            const contractType = String(b.contractType || "");
            if (!contractType) return send(res, 422, { error: "contractType is required" });
            await opaDelete("facis/vocabulary/contracts/" + encodeURIComponent(contractType));
            log("demo.contract.revoke", { contractType, correlationId });
            return send(res, 200, { status: "revoked", contractType });
        }
        if (req.method === "POST" && path === "/demo/check") {
            const b = await readBody(req);
            const contractType = String(b.contractType || "");
            if (!contractType) return send(res, 422, { error: "contractType is required" });
            const session = readSession(req);
            const input = {
                contract_type: contractType,
                roles: b.role ? [String(b.role)] : (session ? session.roles : []),
                org_did: String(b.org_did || (session ? session.org_did : "")),
            };
            if (Array.isArray(b.columns)) input.columns = b.columns;
            const decision = await providerDecision(contractType, input);
            log("demo.contract.check", { contractType, role: input.roles[0], org_did: input.org_did, allow: decision.allow, reason: decision.reason, correlationId });
            return send(res, 200, { decision });
        }
        if (req.method === "POST" && path === "/demo/data") {
            const b = await readBody(req);
            const contractType = String(b.contractType || "");
            if (!contractType) return send(res, 422, { error: "contractType is required" });
            const session = readSession(req);
            const input = {
                contract_type: contractType,
                roles: b.role ? [String(b.role)] : (session ? session.roles : []),
                org_did: String(b.org_did || (session ? session.org_did : "")),
                columns: ALL_COLUMNS, // ask for everything: OPA projects what the contract allows
            };
            const decision = await providerDecision(contractType, input);
            log("demo.data.preview", { contractType, role: input.roles[0], org_did: input.org_did, allow: decision.allow, correlationId });
            if (!decision.allow) return send(res, 403, { decision });
            const rows = applyDatePredicate(decision.predicate, CANNED_ROWS)
                .map((r) => Object.fromEntries(decision.columns.map((c) => [c, r[c]])));
            return send(res, 200, { decision, columns: decision.columns, rows, totalRows: CANNED_ROWS.length });
        }
        if (req.method === "GET" && path === "/demo/events") {
            return send(res, 200, { events: eventLog.slice(-50) });
        }
        return send(res, 404, { error: "not found: " + path });
    } catch (e) {
        log("demo.error", { error: e.message, path, correlationId });
        return send(res, 500, { error: e.message });
    }
});

server.listen(PORT, () => {
    process.stdout.write(JSON.stringify({ event: "demo.panel.start", at: new Date().toISOString(), port: PORT, opaUrl: OPA_URL }) + "\n");
    console.log(`DSP contract demo panel: http://localhost:${PORT}/  (OPA ${OPA_URL})`);
});
