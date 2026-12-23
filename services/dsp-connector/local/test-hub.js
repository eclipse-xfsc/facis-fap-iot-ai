#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
"use strict";

// Local test hub: one web interface with a left sidebar menu, replacing the two
// former standalone test UIs (the DSP contract demo panel and the guard login
// test dashboard). Layout and design tokens follow the product UI
// (services/ai-insight-ui: shell.css split layout, tokens.css).
//
//   Menu "Contract"        the DSP contract demo panel, embedded at /panel
//                          (logic lives in demo-contract-panel.js, served here)
//   Menu "CR01 full test"  runs the contract spec suite on demand and shows one
//                          row per test case (node --test on orce/tests/flows)
//   Menu "Login (e2e)"     shows the last e2e guard login report published by CI
//                          and can trigger a new e2e run through the CI API
//
// The spec suite is hermetic (OPA/Trino/pg are stubbed inside the specs), so
// it runs anywhere Node runs. The e2e login suite is NOT run from this page:
// it needs a disposable kind cluster, kubectl and admin secrets, so it stays a
// CI job on a throwaway cluster; this menu only displays its published report
// and triggers new runs via the CI API. The page is meant for local use; when
// deployed on a shared cluster it must sit behind the ICAM guard and a
// NetworkPolicy (see docs/deployment.md).
//
// Run everything with one command: services/dsp-connector/local/run-demo.sh
//
// Hub API (all JSON):
//   GET  /                     this page (sidebar menu)
//   GET  /panel                the contract panel page (iframe source)
//   GET  /demo/* , /callback   delegated to the contract panel handler
//   GET  /api/tests/last       last spec-suite result (null before the first run)
//   POST /api/tests/run        run the spec suite, returns the result
//   GET  /api/e2e/last         last published e2e report (404 if none)
//   POST /api/e2e/run          trigger an e2e run via the CI API (E2E_TRIGGER_URL)
//
// Env: PORT=8091, OPA_URL=http://127.0.0.1:8181,
//      HUB_TESTS_DIR (default <repo>/services/dsp-connector/orce/tests/flows),
//      E2E_REPORT (default <repo>/services/guard/local/e2e-report.json),
//      E2E_TRIGGER_URL (CI endpoint that starts the e2e job; optional)

const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const { panelHandler, PANEL } = require("./demo-contract-panel.js");

const PORT = Number(process.env.PORT || 8091);
const REPO = path.resolve(__dirname, "../../..");
const TESTS_DIR = process.env.HUB_TESTS_DIR || path.join(REPO, "services/dsp-connector/orce/tests/flows");
const E2E_REPORT = process.env.E2E_REPORT || path.join(REPO, "services/guard/local/e2e-report.json");
const E2E_TRIGGER_URL = process.env.E2E_TRIGGER_URL || "";

let lastTests = null;
let testsRunning = false;
let lastE2eTrigger = null;

function send(res, status, obj) {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(obj));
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

// parse the TAP output of one spec file: every ok/not ok line is a test
function parseTapFile(tap, file) {
    const tests = [];
    for (const line of tap.split("\n")) {
        const m = line.match(/^\s*(ok|not ok) \d+ - (.+)$/);
        if (!m) continue;
        let name = m[2];
        let status = m[1] === "ok" ? "pass" : "fail";
        const directive = name.match(/ # (SKIP|TODO)\b/);
        if (directive) {
            status = directive[1] === "SKIP" ? "skip" : "todo";
            name = name.slice(0, directive.index);
        }
        tests.push({ file, name, status });
    }
    return tests;
}

// the default node --test patterns do not match *.spec.js, so expand the
// directory to its spec files explicitly
function specFiles() {
    const stat = fs.statSync(TESTS_DIR);
    if (stat.isFile()) return [TESTS_DIR];
    return fs.readdirSync(TESTS_DIR)
        .filter((f) => f.endsWith(".spec.js"))
        .map((f) => path.join(TESTS_DIR, f))
        .sort();
}

function runOneFile(file, cwd) {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, ["--test", "--test-reporter=tap", path.relative(cwd, file)], {
            cwd,
            env: process.env,
        });
        let out = "", err = "";
        child.stdout.on("data", (c) => { out += c; });
        child.stderr.on("data", (c) => { err += c; });
        child.on("close", (code) => {
            const tests = parseTapFile(out, path.basename(file));
            if (!tests.length && err) tests.push({ file: path.basename(file), name: "(runner error) " + err.slice(0, 300), status: "fail" });
            resolve({ file, exitCode: code, tests });
        });
    });
}

// run each spec file in its own node --test process (the specs rely on the
// orce/tests working directory, as in CI), a few at a time
function runSpecSuite() {
    const files = specFiles();
    const cwd = path.dirname(TESTS_DIR); // as in CI: run from orce/tests, arg flows/<file>
    const startedAt = new Date().toISOString();
    return (async () => {
        const results = [];
        const queue = [...files];
        const workers = Array.from({ length: Math.min(4, files.length) }, async () => {
            while (queue.length) results.push(await runOneFile(queue.shift(), cwd));
        });
        await Promise.all(workers);
        const tests = results.flatMap((r) => r.tests);
        return {
            startedAt,
            finishedAt: new Date().toISOString(),
            exitCode: results.some((r) => r.exitCode !== 0) ? 1 : 0,
            total: tests.length,
            pass: tests.filter((t) => t.status === "pass").length,
            fail: tests.filter((t) => t.status === "fail").length,
            skip: tests.filter((t) => t.status === "skip" || t.status === "todo").length,
            tests,
        };
    })();
}

function readE2eReport() {
    try {
        return JSON.parse(fs.readFileSync(E2E_REPORT, "utf8"));
    } catch (e) {
        return null;
    }
}

const HUB = `<html lang="en"><head><meta charset="utf-8"><title>FACIS test hub</title>
<style>
 /* Same design tokens as the product UI (services/ai-insight-ui/ui/app/src/styles/tokens.css, shell.css) */
 :root{
   --color-canvas:#E1E7EF; --color-surface:#FFFFFF; --color-primary:#005FFF; --color-primary-hover:#2563EB;
   --color-primary-soft:#ECF4FF; --color-text:#1F2937; --color-muted:#6B7280; --color-border:#E5E7EB;
   --color-success-dark:#15803D; --color-success-soft:#DCFCE7;
   --color-danger-dark:#991B1B; --color-danger-soft:#FEF2F2;
   --color-warning-dark:#92400E; --color-warning-light:#FEF3C7;
   --color-surface-2:#F3F4F6; --radius-shell:16px; --radius-control:8px; --radius-small:6px;
   --shadow-soft:0 1px 4px rgba(0,0,0,.10); --facis-sidebar-width:260px;
   --font-sans:-apple-system,BlinkMacSystemFont,'Segoe UI','Roboto','Helvetica Neue',Arial,sans-serif;
   --font-mono:'JetBrains Mono','Fira Code','Cascadia Code',monospace;
 }
 body{font-family:var(--font-sans);margin:0;background:var(--color-canvas);color:var(--color-text);line-height:1.5;min-height:100vh}
 .facis-shell{max-width:1440px;margin:24px auto;background:var(--color-surface);border-radius:var(--radius-shell);overflow:hidden;box-shadow:var(--shadow-soft);min-height:calc(100vh - 48px)}
 .facis-shell-split{display:grid;grid-template-columns:var(--facis-sidebar-width) 1fr;min-height:calc(100vh - 48px)}
 aside.sidebar{border-right:1px solid var(--color-border);padding:20px 12px;background:var(--color-surface)}
 aside.sidebar .brand{font-size:15px;font-weight:700;color:var(--color-text);padding:4px 12px 16px}
 aside.sidebar .brand span{color:var(--color-primary)}
 aside.sidebar button{display:block;width:100%;text-align:left;border:none;background:none;border-radius:var(--radius-small);padding:10px 12px;font-size:13.5px;color:var(--color-muted);cursor:pointer;margin-bottom:2px}
 aside.sidebar button:hover{background:var(--color-surface-2);color:var(--color-text)}
 aside.sidebar button.active{background:var(--color-primary-soft);color:var(--color-primary);font-weight:600}
 main{padding:24px 28px;min-width:0}
 .tab{display:none}
 .tab.active{display:block}
 section.card{background:var(--color-surface);border:1px solid var(--color-border);border-radius:var(--radius-control);padding:20px 24px;box-shadow:var(--shadow-soft);margin-bottom:20px}
 h2{font-size:12.5px;color:var(--color-muted);text-transform:uppercase;letter-spacing:.05em;margin:0 0 12px;font-weight:600}
 button.action{background:var(--color-surface);color:var(--color-text);border:1px solid var(--color-border);border-radius:var(--radius-small);padding:8px 14px;cursor:pointer;font-size:13px}
 button.action:hover{border-color:var(--color-primary);color:var(--color-primary)}
 button.action.primary{background:var(--color-primary);border-color:var(--color-primary);color:#fff;font-weight:600}
 button.action.primary:hover{background:var(--color-primary-hover);color:#fff}
 iframe{width:100%;height:calc(100vh - 140px);border:1px solid var(--color-border);border-radius:var(--radius-control);background:#fff}
 table{border-collapse:collapse;width:100%;font-size:12.5px}
 th,td{text-align:left;padding:6px 10px;border-bottom:1px solid var(--color-border);vertical-align:top}
 th{color:var(--color-muted);font-weight:600;text-transform:uppercase;font-size:11px;letter-spacing:.04em}
 .pill{padding:2px 8px;border-radius:20px;font-size:11.5px;font-weight:600;white-space:nowrap}
 .pill.pass{color:var(--color-success-dark);background:var(--color-success-soft)}
 .pill.fail{color:var(--color-danger-dark);background:var(--color-danger-soft)}
 .pill.skip{color:var(--color-warning-dark);background:var(--color-warning-light)}
 .hint{font-size:12.5px;color:var(--color-muted);margin-left:12px;line-height:1.6}
 .mono{font-family:var(--font-mono);font-size:12px}
 pre{background:var(--color-surface-2);border:1px solid var(--color-border);border-radius:var(--radius-small);padding:12px;max-height:300px;overflow:auto;font-size:12px;white-space:pre-wrap;font-family:var(--font-mono)}
</style></head><body>
<div class="facis-shell"><div class="facis-shell-split">
<aside class="sidebar">
  <div class="brand">FACIS <span>test hub</span></div>
  <button data-tab="contract" class="active" onclick="showTab('contract')">Contract</button>
  <button data-tab="tests" onclick="showTab('tests')">CR01 full test</button>
  <button data-tab="login" onclick="showTab('login')">Login (e2e)</button>
</aside>
<main>
 <div id="tab-contract" class="tab active">
   <iframe src="/panel" title="DSP contract demo panel"></iframe>
 </div>
 <div id="tab-tests" class="tab">
   <section class="card">
     <h2>CR01 full test - one row per test case of the contract spec files (orce/tests/flows)</h2>
     <div>
       <button class="action primary" onclick="runTests()">Run tests</button>
       <span id="testsSummary" class="hint">no run yet</span>
     </div>
     <div id="testsTable"></div>
   </section>
 </div>
 <div id="tab-login" class="tab">
   <section class="card">
     <h2>Guard login e2e - run by CI on a disposable cluster, this page shows its report</h2>
     <div>
       <button class="action primary" onclick="triggerE2e()">Trigger e2e run (CI)</button>
       <span id="e2eTrigger" class="hint"></span>
     </div>
     <div id="e2eStatus" class="hint">loading last report...</div>
     <div id="e2eTable"></div>
   </section>
 </div>
</main>
</div></div>
<script>
function showTab(name) {
  document.querySelectorAll('aside.sidebar button').forEach(function(b){ b.classList.toggle('active', b.dataset.tab === name); });
  document.querySelectorAll('.tab').forEach(function(t){ t.classList.toggle('active', t.id === 'tab-' + name); });
}
async function req(path, opts) {
  opts = opts || {};
  var r = await fetch(path, opts);
  var body = await r.json().catch(function(){ return null; });
  return { status: r.status, body: body };
}
function pill(status) {
  var cls = status === 'pass' ? 'pass' : (status === 'fail' ? 'fail' : 'skip');
  return '<span class="pill ' + cls + '">' + status + '</span>';
}
function renderTests(s) {
  var el = document.getElementById('testsSummary');
  if (!s) { el.textContent = 'no run yet'; return; }
  el.textContent = s.total + ' tests: ' + s.pass + ' pass, ' + s.fail + ' fail, ' + s.skip + ' skip' +
    ' (run ' + s.startedAt + ', exit ' + s.exitCode + ')';
  var t = document.getElementById('testsTable');
  if (!s.tests || !s.tests.length) { t.innerHTML = s.rawError ? '<pre>' + s.rawError + '</pre>' : ''; return; }
  var rows = s.tests.map(function(x){
    return '<tr><td class="mono">' + x.file + '</td><td>' + x.name + '</td><td>' + pill(x.status) + '</td></tr>';
  }).join('');
  t.innerHTML = '<table><tr><th>test file</th><th>test case</th><th>status</th></tr>' + rows + '</table>';
}
async function runTests() {
  document.getElementById('testsSummary').textContent = 'running...';
  var r = await req('/api/tests/run', { method: 'POST' });
  renderTests(r.body);
}
async function loadTestsLast() { renderTests((await req('/api/tests/last')).body); }
function renderE2e(rep, trigger) {
  var st = document.getElementById('e2eStatus');
  if (!rep) { st.textContent = 'no e2e report published yet (set E2E_REPORT or let CI write one)'; }
  else {
    st.textContent = 'last run: ' + (rep.finishedAt || rep.at || '?') + ' - ' +
      (rep.pass || 0) + ' pass, ' + (rep.fail || 0) + ' fail, ' + (rep.skipped || 0) + ' skip' +
      (rep.commit ? ' @ ' + String(rep.commit).slice(0, 8) : '');
  }
  var tr = document.getElementById('e2eTrigger');
  if (trigger) tr.textContent = 'trigger: ' + JSON.stringify(trigger);
  var t = document.getElementById('e2eTable');
  if (rep && rep.checks && rep.checks.length) {
    t.innerHTML = '<table><tr><th>check</th><th>status</th></tr>' + rep.checks.map(function(c){
      return '<tr><td>' + c.name + '</td><td>' + pill(c.ok ? 'pass' : 'fail') + '</td></tr>';
    }).join('') + '</table>';
  } else if (rep && rep.failures && rep.failures.length) {
    t.innerHTML = '<pre>' + rep.failures.join('\\n') + '</pre>';
  } else t.innerHTML = '';
}
async function loadE2e() {
  var r = await req('/api/e2e/last');
  renderE2e(r.status === 200 ? r.body : null, null);
}
async function triggerE2e() {
  var r = await req('/api/e2e/run', { method: 'POST' });
  document.getElementById('e2eTrigger').textContent = 'HTTP ' + r.status + ': ' + JSON.stringify(r.body);
}
loadTestsLast();
loadE2e();
</script></body></html>`;

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const p = url.pathname;
    res.setHeader("x-correlation-id", req.headers["x-correlation-id"] || crypto.randomUUID());

    try {
        if (req.method === "GET" && p === "/") {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            return res.end(HUB);
        }
        if (req.method === "GET" && p === "/panel") {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            return res.end(PANEL);
        }
        if (req.method === "GET" && p === "/api/tests/last") {
            return send(res, 200, lastTests);
        }
        if (req.method === "POST" && p === "/api/tests/run") {
            if (testsRunning) return send(res, 409, { error: "a run is already in progress" });
            testsRunning = true;
            try {
                lastTests = await runSpecSuite();
                return send(res, 200, lastTests);
            } finally {
                testsRunning = false;
            }
        }
        if (req.method === "GET" && p === "/api/e2e/last") {
            const rep = readE2eReport();
            if (!rep) return send(res, 404, { error: "no e2e report at " + E2E_REPORT });
            return send(res, 200, rep);
        }
        if (req.method === "POST" && p === "/api/e2e/run") {
            if (!E2E_TRIGGER_URL) {
                lastE2eTrigger = { at: new Date().toISOString(), status: "not configured: set E2E_TRIGGER_URL to the CI endpoint" };
                return send(res, 202, lastE2eTrigger);
            }
            const r = await fetch(E2E_TRIGGER_URL, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
            lastE2eTrigger = { at: new Date().toISOString(), status: "CI answered HTTP " + r.status };
            return send(res, r.ok ? 202 : 502, lastE2eTrigger);
        }
        // everything else (contract panel API, OAuth2 callback) goes to the panel
        return panelHandler(req, res);
    } catch (e) {
        return send(res, 500, { error: e.message });
    }
});

server.listen(PORT, () => {
    process.stdout.write(JSON.stringify({ event: "test.hub.start", at: new Date().toISOString(), port: PORT, testsDir: TESTS_DIR, e2eReport: E2E_REPORT }) + "\n");
    console.log(`FACIS test hub: http://localhost:${PORT}/  (contract panel embedded, spec suite: ${TESTS_DIR})`);
});
