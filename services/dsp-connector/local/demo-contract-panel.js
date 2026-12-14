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
// returned). Keycloak user creation is out of scope: create the user of the
// other organisation directly in Keycloak (infrastructure/keycloak/), the
// panel only needs its org_did and role.
//
// Usage (repo root):
//   opa run --server --addr 127.0.0.1:8181 infrastructure/opa/bundle &
//   node services/dsp-connector/local/demo-contract-panel.js   # panel on :8091
//   open http://localhost:8091/
//
// Panel API (all JSON):
//   GET  /demo/health
//   POST /demo/contract   {orgDid, role, dateFrom, dateTo, columns[]}
//                         -> 201 {contract} (writes data.facis.vocabulary.contracts)
//   GET  /demo/contracts            -> the contracts currently in the store
//   POST /demo/check      {contractType, role, org_did, columns?}
//                         -> OPA facis.contract/enforce verdict
//   POST /demo/data       {contractType, role, org_did}
//                         -> enforce + applies the returned date predicate and
//                            column projection to the canned rows
//   DELETE /demo/contract {contractType}  -> revocation: removes the contract
//   GET  /demo/events               -> decision journal (credential-free)
//
// Env: PORT=8091, OPA_URL=http://127.0.0.1:8181

const http = require("http");
const crypto = require("crypto");

const PORT = Number(process.env.PORT || 8091);
const OPA_URL = (process.env.OPA_URL || "http://127.0.0.1:8181").replace(/\/+$/, "");

const DATASET = "dataset:facis:net-grid-hourly";
const LAYER = "gold";
const TABLE = "net_grid_hourly";
const TIME_COLUMN = "hour";
const ALL_COLUMNS = ["hour", "zone_id", "consumption_kw", "generation_kw", "net_grid_kw", "cost_eur"];

// canned gold.net_grid_hourly rows: one per month of 2026, deterministic
const CANNED_ROWS = Array.from({ length: 12 }, (_, i) => {
    const mm = String(i + 1).padStart(2, "0");
    const consumption = 40 + i * 3;
    const generation = 10 + i * 2;
    return {
        hour: `2026-${mm}-01T00:00:00Z`,
        zone_id: "zone-" + ((i % 3) + 1),
        consumption_kw: consumption,
        generation_kw: generation,
        net_grid_kw: consumption - generation,
        cost_eur: Math.round((consumption * 0.21 + i) * 100) / 100,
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
    const norm = (s) => s; // canned rows use ISO; predicate uses "YYYY-MM-DD HH:MM:SS"
    const rowTs = (r) => r[TIME_COLUMN].replace("T", " ").replace("Z", "");
    return rows.filter((r) => {
        const t = norm(rowTs(r));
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
 button.danger{border-color:var(--color-danger);color:var(--color-danger-dark)}
 button.danger:hover{background:var(--color-danger-soft)}
 .ok{color:var(--color-success-dark);background:var(--color-success-soft);padding:1px 6px;border-radius:20px;font-size:12px;font-weight:600}
 .ko{color:var(--color-danger-dark);background:var(--color-danger-soft);padding:1px 6px;border-radius:20px;font-size:12px;font-weight:600}
 .warn{color:var(--color-warning-dark);background:var(--color-warning-light);padding:1px 6px;border-radius:20px;font-size:12px;font-weight:600}
 pre{background:var(--color-surface-2);border:1px solid var(--color-border);border-radius:var(--radius-small);padding:10px;max-height:260px;overflow:auto;font-size:12px;white-space:pre-wrap;font-family:var(--font-mono);color:var(--color-text)}
 label{font-size:12px;color:var(--color-muted);display:block;margin-top:8px}
 input,select{font-size:13px;padding:6px 8px;border:1px solid var(--color-border);border-radius:var(--radius-small);font-family:var(--font-mono);width:100%;box-sizing:border-box;margin-top:2px}
 .cols{display:flex;flex-wrap:wrap;gap:4px 14px;margin-top:4px}
 .cols label{display:inline-flex;align-items:center;gap:4px;color:var(--color-text);margin-top:0;font-family:var(--font-mono)}
 table{border-collapse:collapse;width:100%;font-size:12px;margin-top:10px}
 th{background:var(--color-surface-2);text-align:left;padding:6px 10px;border-bottom:1px solid var(--color-border);font-size:11px;text-transform:uppercase;color:var(--color-muted)}
 td{padding:6px 10px;border-bottom:1px solid var(--color-border);font-family:var(--font-mono)}
 .hint{font-size:12px;color:var(--color-muted);margin-top:6px;line-height:1.5}
</style></head><body>
<header><h1>DSP contract demo: create / enforce / revoke (local)</h1>
<div class="sub">OPA: <span id="opaStatus">checking...</span> · panel: <span id="self"></span> · dataset: dataset:facis:net-grid-hourly (gold.net_grid_hourly)</div></header>
<main>
<section class="card">
<h2>1 · Create the contract (terms are read here, enforced by OPA)</h2>
<label>Counterparty organisation DID (assignee)</label>
<input id="fOrg" value="did:web:org-b.local.test">
<label>Role admitted by the contract</label>
<select id="fRole"><option>data_analyst</option><option>operator</option></select>
<label>Date window from (date_from, ISO)</label>
<input id="fFrom" value="2026-01-01T00:00:00Z">
<label>Date window to (date_to, ISO; empty = open-ended)</label>
<input id="fTo" value="2026-07-01T00:00:00Z">
<label>Visible columns (contract term)</label>
<div class="cols" id="fCols"></div>
<button class="primary" onclick="createContract()">Create contract</button>
<pre id="contract">no contract created yet</pre>
<div class="hint">The user of the other organisation is created directly in Keycloak (infrastructure/keycloak/configure-demo-users.sh), not by this panel.</div>
</section>
<section class="card">
<h2>2 · Persona: user of the counterparty organisation</h2>
<button onclick="persona('data_analyst')">data_analyst @ org-b</button>
<button onclick="persona('operator')">operator @ org-b</button>
<pre id="claims">no persona selected</pre>
</section>
<section class="card">
<h2>3 · Verify access under the contract (real OPA enforce + data preview)</h2>
<button class="primary" onclick="check()">Policy check facis.contract/enforce</button>
<button class="primary" onclick="preview()">Preview data (rows in window, columns projected)</button>
<button onclick="checkAllColumns()">Ask for ALL columns (expect projection)</button>
<pre id="check">-</pre>
<div id="table"></div>
</section>
<section class="card">
<h2>4 · Revoke the contract, then verify access is gone</h2>
<button class="danger" onclick="revoke()">Revoke contract (terminate)</button>
<button onclick="check()">Policy check after revocation (expect deny)</button>
<button onclick="preview()">Preview data after revocation (expect deny)</button>
<pre id="revoke">-</pre>
</section>
<section class="card">
<h2>5 · Decision journal (credential-free)</h2>
<pre id="events">-</pre>
</section>
</main>
<script>
var ALL_COLUMNS = ${JSON.stringify(ALL_COLUMNS)};
var contractType = null, personaClaims = { roles: [], org_did: '' };
document.getElementById('self').textContent = location.origin;
var colsDiv = document.getElementById('fCols');
ALL_COLUMNS.forEach(function(c){
  var l = document.createElement('label');
  var cb = document.createElement('input'); cb.type = 'checkbox'; cb.value = c; cb.checked = (c !== 'cost_eur');
  l.appendChild(cb); l.appendChild(document.createTextNode(c)); colsDiv.appendChild(l);
});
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
function selectedCols() {
  return Array.from(document.querySelectorAll('#fCols input:checked')).map(function(cb){ return cb.value; });
}
async function createContract() {
  var body = {
    orgDid: document.getElementById('fOrg').value.trim(),
    role: document.getElementById('fRole').value,
    dateFrom: document.getElementById('fFrom').value.trim(),
    dateTo: document.getElementById('fTo').value.trim(),
    columns: selectedCols()
  };
  var r = await req('/demo/contract', { method: 'POST', body: JSON.stringify(body) });
  if (r.status === 201) {
    contractType = r.body.contract.contractType;
    show('contract', r.body.contract, 'ok');
  } else show('contract', 'HTTP ' + r.status + ': ' + JSON.stringify(r.body), 'ko');
}
function persona(role) {
  personaClaims = { roles: [role], org_did: document.getElementById('fOrg').value.trim() || 'did:web:org-b.local.test' };
  show('claims', personaClaims);
}
function claimsOrDefault() {
  if (!personaClaims.roles.length) personaClaims = { roles: ['data_analyst'], org_did: 'did:web:org-b.local.test' };
  return personaClaims;
}
async function check(extraCols) {
  if (!contractType) { show('check', 'create a contract first (section 1)', 'warn'); return; }
  var c = claimsOrDefault();
  var body = { contractType: contractType, role: c.roles[0], org_did: c.org_did };
  if (extraCols) body.columns = extraCols;
  var r = await req('/demo/check', { method: 'POST', body: JSON.stringify(body) });
  var d = r.body && r.body.decision;
  show('check', 'HTTP ' + r.status + ' facis.contract/enforce\\n' + JSON.stringify(d, null, 1), d && d.allow ? 'ok' : 'ko');
}
async function checkAllColumns() { await check(ALL_COLUMNS); }
async function preview() {
  if (!contractType) { show('check', 'create a contract first (section 1)', 'warn'); return; }
  var c = claimsOrDefault();
  var r = await req('/demo/data', { method: 'POST', body: JSON.stringify({ contractType: contractType, role: c.roles[0], org_did: c.org_did }) });
  if (r.status !== 200) {
    show('check', 'HTTP ' + r.status + ': ' + JSON.stringify(r.body), 'ko');
    document.getElementById('table').innerHTML = '';
    return;
  }
  var b = r.body;
  show('check', 'allow=' + b.decision.allow + '\\npredicate: ' + (b.decision.predicate || '(none)') + '\\ncolumns: ' + b.columns.join(', ') + '\\nrows: ' + b.rows.length + ' of ' + b.totalRows + ' canned', 'ok');
  var t = document.getElementById('table');
  if (!b.rows.length) { t.innerHTML = ''; return; }
  var html = '<table><tr>' + b.columns.map(function(c){ return '<th>' + c + '</th>'; }).join('') + '</tr>';
  for (var row of b.rows) {
    html += '<tr>' + b.columns.map(function(c){ return '<td>' + (row[c] === undefined ? '' : row[c]) + '</td>'; }).join('') + '</tr>';
  }
  t.innerHTML = html + '</table>';
}
async function revoke() {
  if (!contractType) { show('revoke', 'create a contract first (section 1)', 'warn'); return; }
  var r = await req('/demo/contract', { method: 'DELETE', body: JSON.stringify({ contractType: contractType }) });
  show('revoke', 'HTTP ' + r.status + ': ' + JSON.stringify(r.body), r.status === 200 ? 'ok' : 'ko');
}
async function pollEvents() {
  try { var r = await req('/demo/events'); show('events', r.body.events.join('\\n')); } catch (e) {}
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
            const input = {
                contract_type: contractType,
                roles: [String(b.role || "")],
                org_did: String(b.org_did || ""),
            };
            if (Array.isArray(b.columns)) input.columns = b.columns;
            const decision = await opaEval("facis/contract/enforce", input);
            log("demo.contract.check", { contractType, role: input.roles[0], allow: decision.allow, reason: decision.reason, correlationId });
            return send(res, 200, { decision });
        }
        if (req.method === "POST" && path === "/demo/data") {
            const b = await readBody(req);
            const contractType = String(b.contractType || "");
            if (!contractType) return send(res, 422, { error: "contractType is required" });
            const input = {
                contract_type: contractType,
                roles: [String(b.role || "")],
                org_did: String(b.org_did || ""),
                columns: ALL_COLUMNS, // ask for everything: OPA projects what the contract allows
            };
            const decision = await opaEval("facis/contract/enforce", input);
            log("demo.data.preview", { contractType, role: input.roles[0], allow: decision.allow, correlationId });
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
