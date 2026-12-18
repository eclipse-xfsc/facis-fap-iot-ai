#!/usr/bin/env node
"use strict";

// Local test hub: one web interface with a left sidebar menu, replacing the two
// former standalone test UIs (the DSP contract demo panel and the guard login
// test dashboard). Layout and design tokens follow the product UI
// (services/ai-insight-ui: shell.css split layout, tokens.css).
//
//   Menu "DSP contract demo" the DSP contract demo panel, embedded at /panel
//                          (logic lives in demo-contract-panel.js, served here)
//   Menu "CR01 full test run" runs the contract spec suite on demand and shows one
//                          row per test case (node --test on orce/tests/flows)
//   Menu "Guard login e2e (CI)" shows the last e2e guard login report published by CI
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
//      CR_TESTS_FILE (default <repo>/CR/Specifications/final-tests.md): the
//                     final contractual test list, one row per test in the UI,
//      E2E_REPORT (default <repo>/services/guard/local/e2e-report.json),
//      E2E_TRIGGER_URL (CI endpoint that starts the e2e job; optional)

const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { spawn } = require("child_process");

const { panelHandler, PANEL } = require("./demo-contract-panel.js");

const PORT = Number(process.env.PORT || 8091);
const REPO = path.resolve(__dirname, "../../..");
const TESTS_DIR = process.env.HUB_TESTS_DIR || path.join(REPO, "services/dsp-connector/orce/tests/flows");
// default: the client's final acceptance test file, next to the repo
// (<parent>/CR/Specifications/Final_CR01_Acceptance_Tests_FR_NFR.xlsx);
// falls back to the repo traceability matrix (QA-01); override with
// CR_TESTS_FILE (xlsx or markdown)
const CR_XLSX = path.join(REPO, "..", "CR", "Specifications", "Final_CR01_Acceptance_Tests_FR_NFR.xlsx");
const CR_TESTS_FILE = process.env.CR_TESTS_FILE || (fs.existsSync(CR_XLSX) ? CR_XLSX : path.join(REPO, "docs/traceability-matrix.md"));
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
        const ids = [...name.matchAll(/\b(?:TC|NEG|QA|FR)-[A-Z]+-\d+\b/g)].map((x) => x[0]);
        let status = m[1] === "ok" ? "pass" : "fail";
        const directive = name.match(/ # (SKIP|TODO)\b/);
        if (directive) {
            status = directive[1] === "SKIP" ? "skip" : "todo";
            name = name.slice(0, directive.index);
        }
        tests.push({ file, name, status, ids });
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
        const contract = parseContractTests();
        return {
            startedAt,
            finishedAt: new Date().toISOString(),
            exitCode: results.some((r) => r.exitCode !== 0) ? 1 : 0,
            total: tests.length,
            pass: tests.filter((t) => t.status === "pass").length,
            fail: tests.filter((t) => t.status === "fail").length,
            skip: tests.filter((t) => t.status === "skip" || t.status === "todo").length,
            contract: { file: contract.file, found: contract.found, tests: mapContractTests(contract, tests) },
            tests,
        };
    })();
}

// --- minimal xlsx reader (no dependencies): zip central directory + the
// sharedStrings and sheet XML parts we need
function unzipEntries(buf) {
    let eocd = -1;
    for (let i = buf.length - 22; i >= 0; i--) {
        if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error("not a zip/xlsx file");
    const count = buf.readUInt16LE(eocd + 10);
    let off = buf.readUInt32LE(eocd + 16);
    const files = {};
    for (let i = 0; i < count; i++) {
        if (buf.readUInt32LE(off) !== 0x02014b50) break;
        const method = buf.readUInt16LE(off + 10);
        const csize = buf.readUInt32LE(off + 20);
        const nameLen = buf.readUInt16LE(off + 28);
        const extraLen = buf.readUInt16LE(off + 30);
        const commentLen = buf.readUInt16LE(off + 32);
        const lho = buf.readUInt32LE(off + 42);
        const name = buf.toString("utf8", off + 46, off + 46 + nameLen);
        const lnameLen = buf.readUInt16LE(lho + 26);
        const lextraLen = buf.readUInt16LE(lho + 28);
        const dataStart = lho + 30 + lnameLen + lextraLen;
        let data = buf.slice(dataStart, dataStart + csize);
        files[name] = method === 8 ? zlib.inflateRawSync(data) : data;
        off += 46 + nameLen + extraLen + commentLen;
    }
    return files;
}

function xmlText(s) {
    return s
        .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
        .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
        .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}

function colIndex(ref) {
    let n = 0;
    for (const ch of ref.replace(/[0-9]/g, "")) n = n * 26 + (ch.charCodeAt(0) - 64);
    return n - 1;
}

function parseSheet(xml, shared) {
    const rows = [];
    for (const rm of xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
        const cells = [];
        for (const cm of rm[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>|<c\b([^>]*)\/>/g)) {
            const attrs = cm[1] || cm[3] || "";
            const body = cm[2] || "";
            const ref = (attrs.match(/r="([A-Z]+\d+)"/) || [])[1] || "A1";
            const t = (attrs.match(/t="([^"]+)"/) || [])[1] || "";
            let val = "";
            if (t === "s") {
                const v = (body.match(/<v>(\d+)<\/v>/) || [])[1];
                if (v !== undefined) val = shared[Number(v)] || "";
            } else if (t === "inlineStr") {
                val = xmlText((body.match(/<t[^>]*>([\s\S]*?)<\/t>/) || [])[1] || "");
            } else {
                val = xmlText((body.match(/<v>([\s\S]*?)<\/v>/) || [])[1] || "");
            }
            cells[colIndex(ref)] = val;
        }
        rows.push(cells);
    }
    return rows;
}

// read the test-case rows (ID column starting with TC-/NFR-/QA-) from every
// sheet of the final xlsx; the display name is the "Criterion" column
function parseXlsxTests(file) {
    const files = unzipEntries(fs.readFileSync(file));
    const sharedXml = (files["xl/sharedStrings.xml"] || Buffer.from("")).toString("utf8");
    const shared = [...sharedXml.matchAll(/<si>([\s\S]*?)<\/si>/g)]
        .map((m) => xmlText([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join("")));
    const wb = (files["xl/workbook.xml"] || Buffer.from("")).toString("utf8");
    const rels = (files["xl/_rels/workbook.xml.rels"] || Buffer.from("")).toString("utf8");
    const relMap = {};
    for (const m of rels.matchAll(/<Relationship\b[^>]*>/g)) {
        const id = (m[0].match(/Id="([^"]+)"/) || [])[1];
        const target = (m[0].match(/Target="([^"]+)"/) || [])[1];
        if (id && target) relMap[id] = target;
    }
    const tests = [];
    for (const sm of wb.matchAll(/<sheet\b[^>]*>/g)) {
        const rid = (sm[0].match(/r:id="([^"]+)"/) || [])[1];
        const target = relMap[rid] || "";
        const part = "xl/" + target.replace(/^\//, "").replace(/^xl\//, "");
        const xml = (files[part] || Buffer.from("")).toString("utf8");
        if (!xml) continue;
        const rows = parseSheet(xml, shared);
        const header = rows.find((r) => r[0] === "ID") || [];
        const critCol = header.findIndex((h) => /criterion/i.test(h));
        const passCol = header.findIndex((h) => /pass condition/i.test(h));
        for (const row of rows) {
            const id = (row[0] || "").trim();
            if (!/^(TC|NFR|QA)-/.test(id)) continue;
            if (tests.some((t) => t.id === id)) continue;
            const name = ((critCol >= 0 && row[critCol]) || (passCol >= 0 && row[passCol]) || id).trim();
            tests.push({ id, name });
        }
    }
    return tests;
}

// parse the final contractual test file (xlsx, or markdown table rows / list
// items each carrying a test-case id such as TC-DCP-001 or NEG-DSP-023): one
// entry per test, in file order
function parseContractTests() {
    if (CR_TESTS_FILE.endsWith(".xlsx")) {
        try {
            return { file: CR_TESTS_FILE, found: true, tests: parseXlsxTests(CR_TESTS_FILE) };
        } catch (e) {
            return { file: CR_TESTS_FILE, found: false, tests: [] };
        }
    }
    let text;
    try {
        text = fs.readFileSync(CR_TESTS_FILE, "utf8");
    } catch (e) {
        return { file: CR_TESTS_FILE, found: false, tests: [] };
    }
    const tests = [];
    for (const line of text.split("\n")) {
        const m = line.match(/\b((?:TC|NEG|QA)-[A-Z]+-\d+)\b/);
        if (!m) continue;
        const id = m[1];
        if (tests.some((t) => t.id === id)) continue;
        let name = "";
        if (line.trim().startsWith("|")) {
            const cells = line.split("|").map((c) => c.trim());
            const idx = cells.findIndex((c) => c.includes(id));
            if (idx >= 0 && cells[idx + 1]) name = cells[idx + 1];
        }
        if (!name) name = line.replace(/^\s*[-*|]+\s*/, "").replace(/[*_`#]/g, "").trim();
        if (!name || name === id) name = id;
        tests.push({ id, name });
    }
    return { file: CR_TESTS_FILE, found: true, tests };
}

// map each contractual test to the technical spec results: a technical test
// matches when its name carries the contractual test id
function mapContractTests(contract, tests) {
    if (!contract.found) return [];
    return contract.tests.map((ct) => {
        const matched = tests.filter((t) => (t.ids && t.ids.includes(ct.id)) || t.name.includes(ct.id));
        let status = "not run";
        if (matched.length) {
            status = matched.some((t) => t.status === "fail") ? "fail"
                : matched.every((t) => t.status === "pass") ? "pass" : "skip";
        }
        return { id: ct.id, name: ct.name, status, matched: matched.length };
    });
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
 /* Mirrors the product UI shell: services/ai-insight-ui App.vue + tokens.css + shell.css */
 :root{
   --color-canvas:#E1E7EF; --color-surface:#FFFFFF; --color-primary:#005FFF; --color-primary-hover:#2563EB;
   --color-primary-soft:#ECF4FF; --color-text:#1F2937; --color-muted:#6B7280; --color-text-soft:#9CA3AF;
   --color-border:#E5E7EB; --color-success-dark:#15803D; --color-success-soft:#DCFCE7;
   --color-danger-dark:#991B1B; --color-danger-soft:#FEF2F2;
   --color-warning-dark:#92400E; --color-warning-light:#FEF3C7;
   --color-surface-2:#F3F4F6; --radius-small:6px; --radius-control:8px;
   --shadow-soft:0 1px 4px rgba(0,0,0,.10);
   --facis-sidebar-width:260px; --facis-topbar-height:64px;
   --facis-primary:var(--color-primary); --facis-primary-light:var(--color-primary-soft);
   --facis-surface:var(--color-surface); --facis-surface-2:var(--color-surface-2);
   --facis-text:var(--color-text); --facis-text-secondary:var(--color-muted);
   --facis-border:var(--color-border); --facis-radius-sm:var(--radius-small);
   --font-sans:-apple-system,BlinkMacSystemFont,'Segoe UI','Roboto','Helvetica Neue',Arial,sans-serif;
   --font-mono:'JetBrains Mono','Fira Code','Cascadia Code',monospace;
 }
 body{font-family:var(--font-sans);margin:0;background:var(--color-canvas);color:var(--facis-text);line-height:1.5;min-height:100vh}
 .app-layout{display:flex;min-height:100vh}
 .app-sidebar{width:var(--facis-sidebar-width);height:100vh;background:var(--facis-surface);border-right:1px solid var(--facis-border);display:flex;flex-direction:column;flex-shrink:0;position:sticky;top:0}
 .sidebar-logo{display:flex;align-items:center;gap:.75rem;padding:1rem;height:var(--facis-topbar-height);border-bottom:1px solid var(--facis-border);flex-shrink:0;overflow:hidden}
 .sidebar-logo__img{height:28px;width:auto;flex-shrink:0}
 .sidebar-logo__text{font-size:15px;font-weight:700;color:var(--facis-text)}
 .sidebar-nav{flex:1;overflow-y:auto;padding:.75rem .5rem;display:flex;flex-direction:column;gap:2px}
 .sidebar-item{display:flex;align-items:center;gap:.75rem;padding:.6rem .75rem;border-radius:var(--facis-radius-sm);cursor:pointer;border:none;background:transparent;width:100%;color:var(--facis-text-secondary);font-size:.875rem;font-weight:500;text-align:left;transition:all .12s;white-space:nowrap;overflow:hidden;font-family:var(--font-sans)}
 .sidebar-item:hover{background:var(--facis-surface-2);color:var(--facis-text)}
 .sidebar-item--active{background:var(--facis-primary-light);color:var(--facis-primary)}
 .sidebar-item--active .sidebar-item__icon{color:var(--facis-primary)}
 .sidebar-item__icon{font-size:1rem;flex-shrink:0;width:20px;text-align:center;display:inline-flex}
 .app-main{flex:1;display:flex;flex-direction:column;overflow:hidden;min-width:0}
 .app-topbar{height:var(--facis-topbar-height);background:var(--facis-surface);border-bottom:1px solid var(--facis-border);display:flex;align-items:center;gap:1rem;padding:0 1.25rem;flex-shrink:0}
 .app-topbar__title{font-size:1.05rem;font-weight:600;color:var(--facis-text)}
 .app-topbar__sub{font-size:.8rem;color:var(--facis-text-secondary)}
 .app-content{padding:1.5rem 1.75rem;flex:1}
 .tab{display:none}
 .tab.active{display:block}
 section.card{background:var(--facis-surface);border:1px solid var(--facis-border);border-radius:var(--radius-control);padding:20px 24px;box-shadow:var(--shadow-soft);margin-bottom:20px}
 h2{font-size:12.5px;color:var(--facis-text-secondary);text-transform:uppercase;letter-spacing:.05em;margin:0 0 12px;font-weight:600}
 button.action{background:var(--facis-surface);color:var(--facis-text);border:1px solid var(--facis-border);border-radius:var(--facis-radius-sm);padding:8px 14px;cursor:pointer;font-size:13px}
 button.action:hover{border-color:var(--facis-primary);color:var(--facis-primary)}
 button.action.primary{background:var(--facis-primary);border-color:var(--facis-primary);color:#fff;font-weight:600}
 button.action.primary:hover{background:var(--color-primary-hover);color:#fff}
 iframe{width:100%;height:calc(100vh - 170px);border:1px solid var(--facis-border);border-radius:var(--radius-control);background:#fff}
 table{border-collapse:collapse;width:100%;font-size:12.5px}
 th,td{text-align:left;padding:6px 10px;border-bottom:1px solid var(--facis-border);vertical-align:top}
 th{color:var(--facis-text-secondary);font-weight:600;text-transform:uppercase;font-size:11px;letter-spacing:.04em}
 .pill{padding:2px 8px;border-radius:20px;font-size:11.5px;font-weight:600;white-space:nowrap}
 .pill.pass{color:var(--color-success-dark);background:var(--color-success-soft)}
 .pill.fail{color:var(--color-danger-dark);background:var(--color-danger-soft)}
 .pill.skip{color:var(--color-warning-dark);background:var(--color-warning-light)}
 .hint{font-size:12.5px;color:var(--facis-text-secondary);margin-left:12px;line-height:1.6}
 .mono{font-family:var(--font-mono);font-size:12px}
 pre{background:var(--facis-surface-2);border:1px solid var(--facis-border);border-radius:var(--facis-radius-sm);padding:12px;max-height:300px;overflow:auto;font-size:12px;white-space:pre-wrap;font-family:var(--font-mono)}
</style></head><body>
<div class="app-layout">
<aside class="app-sidebar">
  <div class="sidebar-logo">
    <img src="/facis-logo.svg" alt="FACIS" class="sidebar-logo__img" />
    <span class="sidebar-logo__text">FACIS Test hub</span>
  </div>
  <nav class="sidebar-nav" role="navigation">
    <button class="sidebar-item sidebar-item--active" data-tab="contract" onclick="showTab('contract')">
      <span class="sidebar-item__icon"><svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M4 1.5h5.5L13 5v9.5H4z" stroke="currentColor" stroke-width="1.3"/><path d="M9.5 1.5V5H13" stroke="currentColor" stroke-width="1.3"/></svg></span>
      <span class="sidebar-item__label">DSP contract demo</span>
    </button>
    <button class="sidebar-item" data-tab="tests" onclick="showTab('tests')">
      <span class="sidebar-item__icon"><svg width="16" height="16" viewBox="0 0 16 16" fill="none"><rect x="1.5" y="1.5" width="13" height="13" rx="2" stroke="currentColor" stroke-width="1.3"/><path d="M5 8.2l2 2 4-4.4" stroke="currentColor" stroke-width="1.3"/></svg></span>
      <span class="sidebar-item__label">CR01 full test run</span>
    </button>
    <button class="sidebar-item" data-tab="login" onclick="showTab('login')">
      <span class="sidebar-item__icon"><svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M6 2H3v12h3M9 5l3 3-3 3M12 8H6" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg></span>
      <span class="sidebar-item__label">Guard login e2e (CI)</span>
    </button>
  </nav>
</aside>
<div class="app-main">
  <header class="app-topbar">
    <span class="app-topbar__title" id="topbarTitle">DSP contract demo</span>
    <span class="app-topbar__sub" id="topbarSub">DSP contract lifecycle demo</span>
  </header>
  <div class="app-content">
    <div id="tab-contract" class="tab active">
      <iframe src="/panel" title="DSP contract demo panel"></iframe>
    </div>
    <div id="tab-tests" class="tab">
      <section class="card">
        <h2>CR01 full test run - one row per test of the final test file</h2>
        <div>
          <button class="action primary" onclick="runTests()">Run tests</button>
          <span id="testsSummary" class="hint">no run yet</span>
        </div>
        <div id="contractTable"></div>
        <details id="techDetails" style="margin-top:14px">
          <summary class="hint" style="cursor:pointer">Technical test detail (per spec file, node --test)</summary>
          <div id="testsTable"></div>
        </details>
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
  </div>
</div>
</div>
<script>
var TAB_TITLES = { contract: ['DSP contract demo', 'create, test and revoke a DSP contract between two organisations'], tests: ['CR01 full test run', 'one row per test of the final test file (CR/Specifications)'], login: ['Guard login e2e (CI)', 'guard login e2e report published by the CI job on a disposable cluster'] };
function showTab(name) {
  document.querySelectorAll('.sidebar-item').forEach(function(b){ b.classList.toggle('sidebar-item--active', b.dataset.tab === name); });
  document.querySelectorAll('.tab').forEach(function(t){ t.classList.toggle('active', t.id === 'tab-' + name); });
  document.getElementById('topbarTitle').textContent = TAB_TITLES[name][0];
  document.getElementById('topbarSub').textContent = TAB_TITLES[name][1];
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
  el.textContent = s.total + ' technical tests: ' + s.pass + ' pass, ' + s.fail + ' fail, ' + s.skip + ' skip' +
    ' (run ' + s.startedAt + ', exit ' + s.exitCode + ')';
  // main table: one row per test of the final contractual test file
  var c = document.getElementById('contractTable');
  if (!s.contract || !s.contract.found) {
    c.innerHTML = '<p class="hint">final test file not found at <span class="mono">' + (s.contract ? s.contract.file : 'CR_TESTS_FILE') + '</span> - set CR_TESTS_FILE to the final test file path</p>';
  } else if (!s.contract.tests.length) {
    c.innerHTML = '<p class="hint">no test ids found in ' + s.contract.file + '</p>';
  } else {
    var crows = s.contract.tests.map(function(x){
      return '<tr><td class="mono">' + x.id + '</td><td>' + x.name + '</td><td>' + pill(x.status) + '</td><td class="hint" style="margin:0">' + x.matched + ' mapped</td></tr>';
    }).join('');
    c.innerHTML = '<table><tr><th>test id</th><th>contractual test</th><th>status</th><th></th></tr>' + crows + '</table>';
  }
  // collapsed by default: per-spec-file technical rows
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
</script></html>`;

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
        if (req.method === "GET" && p === "/facis-logo.svg") {
            // same logo as the product UI (services/ai-insight-ui/ui/app/public)
            const logo = path.join(REPO, "services/ai-insight-ui/ui/app/public/facis-logo.svg");
            res.writeHead(200, { "content-type": "image/svg+xml" });
            return fs.createReadStream(logo).pipe(res);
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
