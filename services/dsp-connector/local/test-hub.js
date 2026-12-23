#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
"use strict";

// Local test hub: one web interface with a left sidebar menu, replacing the two
// former standalone test UIs (the DSP contract demo panel and the guard login
// test dashboard). Layout and design tokens follow the product UI
// (services/ai-insight-ui: shell.css split layout, tokens.css).
//
//   Menu "DSP contract demo" the DSP contract demo panel, embedded at /panel
//                          (logic lives in demo-contract-panel.js, served here)
//   Menu "CR01 full test run" runs all flow spec suites on demand (node --test
//                          on every services/*/orce/tests/flows, as in CI)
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
//      HUB_TESTS_DIR (single-dir override; default: every services/*/orce/tests/flows),
//      the CR01 acceptance criteria are hardcoded in CR_TESTS (one row per
//      test in the UI); each row's status is computed from the real run,
//      E2E_REPORT (default <repo>/services/guard/local/e2e-report.json),
//      E2E_TRIGGER_URL (CI endpoint that starts the e2e job; optional)

const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const { spawn } = require("child_process");

const { panelHandler, PANEL } = require("./demo-contract-panel.js");

const PORT = Number(process.env.PORT || 8091);
// bind to localhost by default: the hub is meant to run behind an ICAM guard
// login proxy on the validation cluster, never exposed directly on a laptop
const HOST = process.env.HOST || "127.0.0.1";
const REPO = path.resolve(__dirname, "../../..");
// all flow spec suites, as in CI (node --test flows/*.spec.js per service);
// HUB_TESTS_DIR overrides with a single directory
const TESTS_DIRS = process.env.HUB_TESTS_DIR
    ? [process.env.HUB_TESTS_DIR]
    : fs.readdirSync(path.join(REPO, "services"))
        .map((svc) => path.join(REPO, "services", svc, "orce/tests/flows"))
        .filter((d) => fs.existsSync(d) && fs.statSync(d).isDirectory());
// The final acceptance test list of CR01 (from
// CR/Specifications/Final_CR01_Acceptance_Tests_FR_NFR.xlsx), hardcoded so
// the page always shows the client's criteria. The status column is computed
// from the real test run, never hardcoded. The "code tests" column is
// computed from the in-process run (simulated services); the "cluster run"
// column comes from the e2e report, the live suite and the probes.
const CR_TESTS = [
    { id: "TC-IAM-001", name: "Participant VC issued by OCM W-Stack; did:web keys in TSA" },
    { id: "TC-DCP-001", name: "VP verification in DSP negotiation" },
    { id: "TC-ORC-001", name: "Builder chaining in ORCE" },
    { id: "TC-SCH-001", name: "Credential schemas and issuer metadata" },
    { id: "TC-IAM-005", name: "Role credential issue, reissue and revoke" },
    { id: "TC-SSO-001", name: "Wallet login to every FAP GUI via Keycloak (OID4VP)" },
    { id: "TC-ACC-001", name: "Keycloak is the single token broker" },
    { id: "TC-PCM-001", name: "PCM Cloud onboarding and wallet sync" },
    { id: "TC-SVC-001", name: "Machine identities without static secrets" },
    { id: "TC-GOV-001", name: "Lakehouse access with VC-derived tokens" },
    { id: "TC-AI-003", name: "One OPA policy bundle for all planes" },
    { id: "TC-AUD-001", name: "ICAM audit events" },
    { id: "NFR-ICAM-01", name: "TLS and secrets" },
    { id: "NFR-ICAM-02", name: "VP verification performance" },
    { id: "NFR-ICAM-03", name: "Availability and break-glass" },
    { id: "NFR-ICAM-04", name: "Personal-data minimisation" },
    { id: "NFR-ICAM-05", name: "Licence and repository" },
    { id: "QA-01", name: "Traceability and evidence" },
];

// spec files that evidence each acceptance test (from the "Local evidence"
// column of docs/traceability-matrix.md); a criterion is PASS when every
// matching technical test passes, FAIL when any fails, "not run" when none
const CR_EVIDENCE = {
    "TC-IAM-001": ["services/dsp-connector/orce/tests/flows/iam-issue-wstack.spec.js"],
    "TC-DCP-001": ["services/dsp-connector/orce/tests/flows/iam-verify-wstack.spec.js", "services/dsp-connector/orce/tests/flows/dsp-consumer-iam-gate.spec.js", "services/dsp-connector/orce/tests/flows/dsp-consumer-vp-auth.spec.js"],
    "TC-ORC-001": ["ops/acceptance/orce-idempotent.sh"],
    "TC-SCH-001": ["services/dsp-connector/orce/tests/flows/dsp-dataset-dcat.spec.js"],
    "TC-IAM-005": ["services/dsp-connector/orce/tests/flows/iam-issue-wstack.spec.js", "services/dsp-connector/orce/tests/flows/iam-admin-wstack.spec.js"],
    "TC-SSO-001": ["services/dsp-connector/orce/tests/flows/audit-correlation-id.spec.js", "services/guard/orce/tests/flows/guard-login.spec.js", "services/ai-insight-service/orce/tests/flows/auth.spec.js"],
    "TC-ACC-001": ["services/dsp-connector/orce/tests/flows/dsp-consumer-iam-gate.spec.js", "services/ai-insight-service/orce/tests/flows/policy-rate-limit.spec.js"],
    "TC-PCM-001": ["ops/acceptance/pcm-onboarding.sh"],
    "TC-SVC-001": ["services/dsp-connector/orce/tests/flows/dsp-consumer-iam-gate.spec.js", "services/dsp-connector/orce/tests/flows/iam-enforce-off-parity.spec.js", "services/ai-insight-service/orce/tests/flows/trino-token-grant.spec.js"],
    "TC-GOV-001": ["services/dsp-connector/orce/tests/flows/dsp-data-verify-harness.spec.js", "services/dsp-connector/orce/tests/flows/dsp-data-trino-harness.spec.js", "services/ai-insight-service/orce/tests/flows/opa-gate.spec.js", "services/ai-insight-service/orce/tests/flows/policy-rate-limit.spec.js", "services/ai-insight-service/orce/tests/flows/outputs.spec.js", "services/ai-insight-ui/orce/tests/flows/ui-negative.spec.js"],
    "TC-AI-003": ["services/dsp-connector/orce/tests/flows/route-gates.spec.js", "services/ai-insight-service/orce/tests/flows/negative.spec.js"],
    "TC-AUD-001": ["services/dsp-connector/orce/tests/flows/audit-correlation-id.spec.js", "services/ai-insight-service/orce/tests/flows/negative.spec.js"],
    "NFR-ICAM-01": ["ops/acceptance/tls-scan.sh"],
    "NFR-ICAM-02": ["perf/k6/vp-verify.js"],
    "NFR-ICAM-03": ["ops/acceptance/failover-probe.sh"],
    "NFR-ICAM-04": ["schemas/credentials/tools/check-minimisation.py"],
    "NFR-ICAM-05": ["ops/license-check.sh"],
    "QA-01": ["ops/acceptance/check-traceability.py"],
};

// for criteria that are validated by human review (not executable tests),
// the UI shows the documents to review
const CR_MANUAL = {
    "NFR-ICAM-04": ["schemas/credentials/ (FapIotAiRoleCredential schema, examples)", "docs/icam/dsp-identity-profile.md"],
    "NFR-ICAM-05": ["LICENSE", "NOTICE.md", ".github/workflows/sbom.yml", ".github/workflows/eclipse-dash.yml"],
    "QA-01": ["docs/traceability-matrix.md", "docs/qa-self-assessment.md", "docs/test-strategy.md"],
    "TC-PCM-001": ["docs/traceability-matrix.md (FR-IAM-007)"],
    "TC-ORC-001": ["docs/architecture/icam-flows.md (F0)", "services/dsp-connector/orce/flows/"],
};
// criteria that cannot be executed at all right now get an explicit
// "blocked" status with the reason, instead of a misleading "not run"
const CR_BLOCKED = {};

// files served by /api/file: exactly the evidence paths listed in CR_MANUAL,
// nothing else from the repository
const EVIDENCE_FILES = new Set(Object.values(CR_MANUAL).flat().map((d) => d.split(/\s+/)[0]));

const E2E_REPORT = process.env.E2E_REPORT || path.join(REPO, "services/guard/local/e2e-report.json");
const E2E_TRIGGER_URL = process.env.E2E_TRIGGER_URL || "";
// Local e2e run ON THE CLUSTER where the hub is deployed (validation cluster
// only, behind the ICAM guard + NetworkPolicy): the hub spawns the e2e script
// itself, parses its output and publishes the JSON report. Off by default.
// Note: e2e.sh restarts the login provider and clears lockouts in its own
// namespace (E2E_NAMESPACE) - never enable this against a production guard.
const E2E_RUN_LOCALLY = process.env.E2E_RUN_LOCALLY === "1";
const E2E_CMD = process.env.E2E_CMD || "bash services/guard/local/e2e.sh";
const E2E_TIMEOUT_MS = Number(process.env.E2E_TIMEOUT_MINUTES || 30) * 60 * 1000;
// live probes get a much shorter cap so a hanging probe cannot block the
// whole "Run tests" for the e2e duration
const PROBE_TIMEOUT_MS = Number(process.env.PROBE_TIMEOUT_MINUTES || 5) * 60 * 1000;
// Acceptance probes run WHEREVER the hub runs: on the dev machine they target
// the local cluster/endpoints (kind context, http://127.0.0.1:...), on the
// validation cluster the same probes target the client endpoints. Endpoints
// come from env vars (NEG_TARGET, TLS_ENDPOINTS, VERIFIER_BASE_URL, KUBE_CONTEXT,
// NAMESPACE, E2E_BASE); the defaults below are the local ones.
// default to the local target file when present, so the live suites and the
// TLS scan have endpoints to probe on a dev machine (on the validation
// cluster NEG_TARGET points at the client target file)
const NEG_TARGET = process.env.NEG_TARGET || (fs.existsSync(path.join(REPO, "ops/negative/targets/local.env")) ? path.join(REPO, "ops/negative/targets/local.env") : "");
const NEG_REPORT_DIR = process.env.NEG_REPORT_DIR || path.join(REPO, "ops/negative/.report");
const ACCEPT_REPORT = process.env.ACCEPT_REPORT || path.join(REPO, "services/guard/local/acceptance-report.json");

let lastTests = null;
let testsRunning = false;
let lastE2eTrigger = null;
let e2eRunning = false;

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

// the default node --test patterns do not match *.spec.js, so expand each
// directory to its spec files explicitly
function specFiles() {
    const files = [];
    for (const dir of TESTS_DIRS) {
        if (fs.statSync(dir).isFile()) { files.push(dir); continue; }
        for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".spec.js")).sort()) {
            files.push(path.join(dir, f));
        }
    }
    return files;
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
        child.on("error", (e) => {
            resolve({ file, exitCode: 127, tests: [{ file: path.relative(REPO, file), name: "(spawn error) " + e.message, status: "fail" }] });
        });
        child.on("close", (code) => {
            const tests = parseTapFile(out, path.relative(REPO, file));
            if (!tests.length && err) tests.push({ file: path.relative(REPO, file), name: "(runner error) " + err.slice(0, 300), status: "fail" });
            resolve({ file, exitCode: code, tests });
        });
    });
}

// run each spec file in its own node --test process (the specs rely on the
// orce/tests working directory, as in CI), a few at a time
// extra suites run by the negative-suite CI job, integrated here too:
// the catalogue check, the runner's python unittest suite, and the node
// specs of ops/negative/tests
function extraSuites() {
    const negTests = path.join(REPO, "ops/negative/tests");
    const nodeSpecs = fs.existsSync(negTests)
        ? fs.readdirSync(negTests).filter((f) => f.endsWith(".spec.js")).sort().map((f) => "ops/negative/tests/" + f)
        : [];
    return [
        { file: "ops/license-check.sh", cmd: "bash", args: ["ops/license-check.sh"], cwd: REPO, kind: "exit" },
        { file: "schemas/credentials/tools/check-minimisation.py", cmd: "python3", args: ["schemas/credentials/tools/check-minimisation.py"], cwd: REPO, kind: "exit" },
        { file: "ops/acceptance/check-traceability.py", cmd: "python3", args: ["ops/acceptance/check-traceability.py"], cwd: REPO, kind: "exit" },
        { file: "ops/negative/check_catalogue.py", cmd: "python3", args: ["ops/negative/check_catalogue.py"], cwd: REPO, kind: "exit" },
        { file: "ops/negative/tests (python unittest)", cmd: "python3", args: ["-m", "unittest", "discover", "-s", "ops/negative/tests", "-v"], cwd: REPO, kind: "unittest" },
        ...(nodeSpecs.length ? [{ file: "ops/negative/tests (node)", cmd: process.execPath, args: ["--test", "--test-reporter=tap", ...nodeSpecs], cwd: REPO, kind: "tap" }] : []),
    ];
}

function runExtra(suite) {
    return new Promise((resolve) => {
        const child = spawn(suite.cmd, suite.args, { cwd: suite.cwd, env: process.env });
        let out = "", err = "";
        child.stdout.on("data", (c) => { out += c; });
        child.stderr.on("data", (c) => { err += c; });
        child.on("error", (e) => {
            resolve({ exitCode: 127, tests: [{ file: suite.file, name: "(spawn error) " + e.message, status: "fail" }] });
        });
        child.on("close", (code) => {
            let tests;
            if (suite.kind === "tap") {
                tests = parseTapFile(out, suite.file);
            } else if (suite.kind === "unittest") {
                tests = [];
                for (const line of (out + err).split("\n")) {
                    const m = line.match(/^(test_\S+)\s+\([^)]*\)\s+\.\.\.\s+(ok|FAILED|ERROR)/);
                    if (m) tests.push({ file: suite.file, name: m[1], status: m[2] === "ok" ? "pass" : "fail" });
                }
                if (!tests.length) tests.push({ file: suite.file, name: "(runner error) " + (err || out).slice(0, 300), status: code === 0 ? "pass" : "fail" });
            } else {
                tests = [{ file: suite.file, name: path.basename(suite.args[0] || suite.file), status: code === 0 ? "pass" : "fail" }];
            }
            resolve({ exitCode: code, tests });
        });
    });
}

function runSpecSuite() {
    const files = specFiles();
    const startedAt = new Date().toISOString();
    return (async () => {
        const results = [];
        const queue = [...files];
        const workers = Array.from({ length: Math.min(6, files.length) }, async () => {
            while (queue.length) {
                const file = queue.shift();
                const cwd = path.dirname(path.dirname(file)); // as in CI: run from orce/tests, arg flows/<file>
                results.push(await runOneFile(file, cwd));
            }
        });
        await Promise.all(workers);
        const extraResults = await Promise.all(extraSuites().map(runExtra));
        results.push(...extraResults);
        const tests = results.flatMap((r) => r.tests);
        const contractTests = mapContractTests(tests);
        // acceptance status comes from REAL runs on the cluster, not from the
        // stubbed unit specs: when an e2e report exists (produced on the
        // validation cluster), it overrides the criteria it covers
        const accept = readAcceptanceReport();
        if (accept && accept.live && accept.live.criteria) {
            for (const [crit, rows] of Object.entries(accept.live.criteria)) {
                const row = contractTests.find((t) => t.id === crit);
                if (!row) continue;
                const fails = rows.filter((r) => r.status === "fail").length;
                const passes = rows.filter((r) => r.status === "pass").length;
                const played = passes + fails;
                row.cluster = { status: played ? (fails ? "fail" : "pass") : "not run", source: "live suite on cluster " + (accept.live.finishedAt || accept.live.at),
                    counts: { pass: passes, fail: fails, todo: rows.filter((r) => r.status === "todo" || r.status === "skip").length }, matched: rows };
            }
        }
        const e2e = readE2eReport();
        if (e2e && e2e.checks && e2e.checks.length) {
            const e2eRow = contractTests.find((t) => t.id === "TC-SSO-001");
            if (e2eRow) {
                const e2eOk = e2e.exitCode === 0 && !e2e.fail && e2e.pass > 0;
                e2eRow.cluster = { status: e2e.fail || e2e.exitCode !== 0 ? "fail" : (e2eOk ? "pass" : "not run"), source: "e2e report " + (e2e.finishedAt || e2e.at) + " (exit " + e2e.exitCode + ")",
                    counts: { pass: e2e.pass, fail: e2e.fail, todo: e2e.skipped },
                    matched: e2e.checks.map((c) => ({ file: "e2e on cluster (" + (e2e.command || "e2e.sh") + ")", name: c.name, status: c.ok ? "pass" : "fail" })) };
            }
        }
        // live probes run with every "Run tests": on this machine they target
        // the local cluster/endpoints, on the validation cluster the client
        // endpoints; the row status reflects the endpoints of the moment
        const probeResults = await Promise.all(TARGET_PROBES.map(runProbe));
        for (const pr of probeResults) {
            const crit = TARGET_PROBES.find((t) => t.file === pr.file.replace("probe ", "")).criterion;
            const row = contractTests.find((t) => t.id === crit);
            if (!row) continue;
            const prev = row.cluster || { counts: { pass: 0, fail: 0, todo: 0 }, matched: [] };
            const c = { pass: pr.status === "pass" ? 1 : 0, fail: pr.status === "fail" ? 1 : 0, todo: (pr.status === "skip" || pr.status === "todo" || pr.status === "not run") ? 1 : 0 };
            row.cluster = { status: pr.status, source: "live probe on " + (os.hostname ? os.hostname() : "this host") + " " + new Date().toISOString(),
                counts: { pass: prev.counts.pass + c.pass, fail: prev.counts.fail + c.fail, todo: prev.counts.todo + c.todo }, matched: prev.matched.concat([pr]) };
        }
        return {
            startedAt,
            finishedAt: new Date().toISOString(),
            exitCode: results.some((r) => r.exitCode !== 0) ? 1 : 0,
            total: tests.length,
            pass: tests.filter((t) => t.status === "pass").length,
            fail: tests.filter((t) => t.status === "fail").length,
            skip: tests.filter((t) => t.status === "skip" || t.status === "todo").length,
            contract: { tests: contractTests },
            tests,
        };
    })();
}

// map each contractual test to the technical spec results: a technical test
// matches when its name carries the contractual test id
function mapContractTests(tests) {
    return CR_TESTS.map((ct) => {
        const evFiles = CR_EVIDENCE[ct.id] || [];
        const matched = tests.filter((t) => (t.ids && t.ids.includes(ct.id)) || t.name.includes(ct.id) || evFiles.includes(t.file));
        const counts = {
            pass: matched.filter((t) => t.status === "pass").length,
            fail: matched.filter((t) => t.status === "fail").length,
            todo: matched.filter((t) => t.status === "todo" || t.status === "skip").length,
        };
        let status = "not run";
        if (matched.length) status = counts.fail ? "fail" : (counts.pass ? "pass" : "todo");
        const blocked = CR_BLOCKED[ct.id];
        if (!matched.length && blocked) status = "blocked";
        return { id: ct.id, name: ct.name, status, reason: blocked, counts, matched: matched.map((t) => ({ file: t.file, name: t.name, status: t.status })) };
    });
}

// parse the e2e script output ("  ok    <label>" / "  FAIL  <label>" /
// "  skip  <label>" lines + the "N passed, M failed, K skipped" summary)
function parseE2eOutput(out) {
    const checks = [];
    let pass = 0, fail = 0, skipped = 0;
    for (const line of out.split("\n")) {
        let m = line.match(/^\s+ok\s+(.+)$/);
        if (m) { checks.push({ name: m[1].trim(), ok: true }); pass++; continue; }
        m = line.match(/^\s+FAIL\s+(.+)$/);
        if (m) { checks.push({ name: m[1].trim(), ok: false }); fail++; continue; }
        m = line.match(/^\s+skip\s+(.+)$/);
        if (m) { checks.push({ name: m[1].trim(), ok: true, skipped: true }); skipped++; }
    }
    return { checks, pass, fail, skipped };
}

// run the e2e script on this cluster, publish the JSON report to E2E_REPORT
function runE2eLocally() {
    return new Promise((resolve) => {
        const startedAt = new Date().toISOString();
        const child = spawn("bash", ["-c", E2E_CMD], {
            cwd: REPO,
            env: { ...process.env, BASE: process.env.E2E_BASE || process.env.BASE, NAMESPACE: process.env.E2E_NAMESPACE, KUBE_CONTEXT: process.env.E2E_KUBE_CONTEXT },
        });
        let out = "", err = "";
        child.stdout.on("data", (c) => { out += c; });
        child.stderr.on("data", (c) => { err += c; });
        const timer = setTimeout(() => { child.kill("SIGTERM"); }, E2E_TIMEOUT_MS);
        child.on("error", (e) => {
            clearTimeout(timer);
            resolve({ at: startedAt, finishedAt: new Date().toISOString(), command: E2E_CMD, exitCode: 127, pass: 0, fail: 1, skipped: 0, checks: [{ name: "(spawn error) " + e.message, ok: false }], logTail: String(e && e.stack || e) });
        });
        child.on("close", (code) => {
            clearTimeout(timer);
            const parsed = parseE2eOutput(out);
            const report = {
                at: startedAt,
                finishedAt: new Date().toISOString(),
                mode: "local-cluster",
                command: E2E_CMD,
                exitCode: code,
                pass: parsed.pass,
                fail: parsed.fail,
                skipped: parsed.skipped,
                checks: parsed.checks,
                logTail: (out + err).slice(-4000),
            };
            try { fs.writeFileSync(E2E_REPORT, JSON.stringify(report, null, 2)); } catch (e) { report.writeError = e.message; }
            resolve(report);
        });
    });
}

// FR requirement -> acceptance criterion (from docs/traceability-matrix.md)
const FR_TO_CRITERION = {
    "FR-IAM-002": "TC-DCP-001", "FR-IAM-004": "TC-SCH-001", "FR-IAM-005": "TC-IAM-005",
    "FR-IAM-006": "TC-SSO-001", "FR-DL-010": "TC-ACC-001", "FR-IAM-007": "TC-PCM-001",
    "FR-IAM-008": "TC-SVC-001", "FR-DL-011": "TC-GOV-001", "FR-IAM-009": "TC-AI-003",
    "FR-IAM-010": "TC-AUD-001", "FR-IAM-003": "TC-ORC-001",
};

// case id -> acceptance criteria it evidences (from ops/negative/cases.yaml)
function caseCriteria() {
    const map = {};
    let text;
    try { text = fs.readFileSync(path.join(REPO, "ops/negative/cases.yaml"), "utf8"); } catch (e) { return map; }
    for (const block of text.split(/\n  - id: /).slice(1)) {
        const id = block.split("\n", 1)[0].trim();
        const rm = block.match(/requirements: \[([^\]]*)\]/);
        if (!rm) continue;
        const crits = rm[1].split(",").map((x) => x.trim()).filter(Boolean)
            .map((r) => (/^(TC|NFR|QA)-/.test(r) ? r : FR_TO_CRITERION[r])).filter(Boolean);
        if (crits.length) map[id] = crits;
    }
    return map;
}

// run the live negative suite against the deployed cluster target and map
// its verdicts to the acceptance criteria
function runLiveAcceptance() {
    return new Promise((resolve) => {
        if (!NEG_TARGET) { resolve({ skipped: "NEG_TARGET not set" }); return; }
        const startedAt = new Date().toISOString();
        const child = spawn("python3", ["ops/negative/run.py", "--target", NEG_TARGET, "--report", NEG_REPORT_DIR], { cwd: REPO, env: process.env });
        let out = "", err = "";
        child.stdout.on("data", (c) => { out += c; });
        child.stderr.on("data", (c) => { err += c; });
        const timer = setTimeout(() => { child.kill("SIGTERM"); }, E2E_TIMEOUT_MS);
        child.on("error", (e) => { clearTimeout(timer); resolve({ skipped: "spawn error: " + e.message }); });
        child.on("close", (code) => {
            clearTimeout(timer);
            let results = [];
            if (code !== 0) {
                resolve({ skipped: "live suite exited " + code + " (stale report not published)", finishedAt: new Date().toISOString() });
                return;
            }
            try {
                const rep = JSON.parse(fs.readFileSync(path.join(NEG_REPORT_DIR, "results.json"), "utf8"));
                results = rep.results || [];
            } catch (e) { err += "no results.json: " + e.message; }
            const verdictStatus = require("../../../ops/negative/verdict-map.js").VERDICT_STATUS;
            const byCase = {};
            for (const r of results) {
                const cid = r.case && (r.case.id || r.case.case_id) || r.id || r.case_id;
                if (cid) byCase[cid] = { name: (r.case && (r.case.title || r.case.id)) || cid, status: verdictStatus[r.verdict] || "fail" };
            }
            const c2crit = caseCriteria();
            const criteria = {};
            for (const [cid, info] of Object.entries(byCase)) {
                for (const crit of (c2crit[cid] || [])) {
                    (criteria[crit] = criteria[crit] || []).push({ file: "live probe " + cid, name: info.name, status: info.status });
                }
            }
            resolve({ at: startedAt, finishedAt: new Date().toISOString(), exitCode: code, counts: (results.length ? undefined : null), criteria, logTail: (out + err).slice(-3000) });
        });
    });
}

// run the acceptance battery on the machine/cluster the hub runs on:
// e2e login (only when E2E_RUN_LOCALLY=1, it is slow and restarts the login
// provider) + live negative suite + live probes against the local endpoints
async function runAcceptanceOnCluster() {
    const e2e = E2E_RUN_LOCALLY ? await runE2eLocally() : { skipped: "e2e disabled (E2E_RUN_LOCALLY unset); use the Guard login e2e tab" };
    const live = await runLiveAcceptance();
    const probes = await Promise.all(TARGET_PROBES.map(runProbe));
    live.criteria = live.criteria || {};
    for (const pr of probes) {
        const crit = TARGET_PROBES.find((t) => t.file === pr.file.replace("probe ", "")).criterion;
        live.criteria[crit] = (live.criteria[crit] || []).concat([pr]);
    }
    const report = { at: new Date().toISOString(), e2e, live };
    try { fs.writeFileSync(ACCEPT_REPORT, JSON.stringify(report, null, 2)); } catch (e) {}
    return report;
}

// live probes against the endpoints of the machine/cluster the hub runs on;
// each maps to its acceptance criterion
// read-only probes, run with every "Run tests" (they only read from the
// machine/cluster the hub runs on)
const TARGET_PROBES = [
    { criterion: "NFR-ICAM-01", file: "ops/acceptance/tls-scan.sh", cmd: "bash", args: ["ops/acceptance/tls-scan.sh"], env: { NEG_TARGET } },
    { criterion: "NFR-ICAM-02", file: "perf/k6/vp-verify.js", cmd: "k6", args: ["run", "perf/k6/vp-verify.js"], env: { K6_TARGET: process.env.VP_VERIFY_URL || "", VERIFIER_BASE_URL: process.env.VERIFIER_BASE_URL || "http://127.0.0.1:28083" } },
    { criterion: "TC-PCM-001", file: "ops/acceptance/pcm-onboarding.sh", cmd: "bash", args: ["ops/acceptance/pcm-onboarding.sh"] },
];
// destructive probes (scale the login provider to 0, install a helm release):
// NEVER in "Run tests"; only via POST /api/probes/destructive/run, which
// requires DESTRUCTIVE_PROBES=1 and an explicit PROBE_KUBE_CONTEXT, and
// runs in PROBE_NAMESPACE (default hub-probes) which the scripts clean up
const DESTRUCTIVE_PROBES = [
    { criterion: "NFR-ICAM-03", file: "ops/acceptance/failover-probe.sh", cmd: "bash", args: ["ops/acceptance/failover-probe.sh"] },
    { criterion: "TC-ORC-001", file: "ops/acceptance/orce-idempotent.sh", cmd: "bash", args: ["ops/acceptance/orce-idempotent.sh"] },
];
const DESTRUCTIVE_PROBES_ENABLED = process.env.DESTRUCTIVE_PROBES === "1";
const PROBE_KUBE_CONTEXT = process.env.PROBE_KUBE_CONTEXT || "";

function runProbe(probe) {
    return new Promise((resolve) => {
        const child = spawn(probe.cmd, probe.args, { cwd: REPO, env: { ...process.env, ...(probe.env || {}) } });
        let out = "";
        child.stdout.on("data", (c) => { out += c; });
        child.stderr.on("data", (c) => { out += c; });
        let timedOut = false;
        const timer = setTimeout(() => { timedOut = true; child.kill("SIGTERM"); }, PROBE_TIMEOUT_MS);
        child.on("error", (e) => {
            clearTimeout(timer);
            resolve({ file: "probe " + probe.file, name: probe.criterion + " probe", status: "not run", output: "(tool missing or spawn error) " + e.message });
        });
        child.on("close", (code) => {
            clearTimeout(timer);
            const status = timedOut ? "fail" : (code === 0 ? (/^SKIP: /m.test(out) ? "skip" : "pass") : "fail");
            const output = (timedOut ? "TIMEOUT after " + Math.round(PROBE_TIMEOUT_MS / 60000) + " min\n" : "") + out.slice(-500);
            resolve({ file: "probe " + probe.file, name: probe.criterion + " probe", status, output });
        });
    });
}

function readAcceptanceReport() {
    try { return JSON.parse(fs.readFileSync(ACCEPT_REPORT, "utf8")); } catch (e) { return null; }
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
 .app-topbar__title{font-size:1.05rem;font-weight:600;color:var(--facis-text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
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
 .pill.unit{color:var(--color-warning-dark);background:var(--color-warning-light)}
 .hint{font-size:12.5px;color:var(--facis-text-secondary);margin-left:12px;line-height:1.6}
 .mono{font-family:var(--font-mono);font-size:12px}
 a.filelink{cursor:pointer;text-decoration:none;border-bottom:1px dashed var(--facis-primary);color:var(--facis-primary)}
 a.filelink:hover{text-decoration:none;border-bottom-style:solid}
 .fileview{display:none;margin-top:6px;max-height:340px;overflow:auto;background:var(--facis-surface-2);border:1px solid var(--facis-border);border-radius:var(--facis-radius-sm);padding:.6rem .75rem;font-family:var(--font-mono);font-size:11.5px;line-height:1.45;white-space:pre-wrap;word-break:break-word;color:var(--facis-text)}
 .logview{display:none;margin:4px 0 0;max-height:340px;overflow:auto;padding:0;background:none;border:none;font-family:var(--font-mono);font-size:11.5px;line-height:1.45;white-space:pre-wrap;word-break:break-word;color:var(--facis-text);text-align:left}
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
        <h2>CR01 acceptance criteria</h2>
        <p class="hint" style="margin-top:2px">Code tests run in this page's process with simulated services (OPA, Trino, Postgres, verifier): the result is the same wherever the hub runs. The acceptance value comes from the runs on the validation cluster; rows sourced from a cluster run or an e2e report show their source next to the status.</p>
        <div>
          <button class="action primary" onclick="runTests()">Run tests</button>
          <button class="action" onclick="runAcceptance()">Run full acceptance here (e2e + live negative suite; read-only probes already run with "Run tests")</button>
          ${DESTRUCTIVE_PROBES_ENABLED ? '<button class="action" onclick="runDestructiveProbes()">Run destructive probes (failover + ORCE idempotence) on ' + PROBE_KUBE_CONTEXT + '</button>' : ''}
          <span id="testsSummary" class="hint">no run yet</span>
        </div>
        <div id="contractTable"></div>
        <div id="testsTable" class="hint" style="margin-top:14px"></div>
      </section>
      <section class="card" style="margin-top:16px">
        <h2>Guard login e2e - long run on a disposable cluster, this section shows its report</h2>
        <div>
          ${E2E_RUN_LOCALLY
            ? '<button class="action primary" onclick="triggerE2e()">Run e2e on this cluster</button>'
            : '<button class="action primary" onclick="loadE2e()">Refresh e2e report</button>'}
          ${(!E2E_RUN_LOCALLY && E2E_TRIGGER_URL) ? '<button class="action" onclick="triggerE2e()">Trigger e2e run (CI)</button>' : ''}
          <span id="e2eTrigger" class="hint">${E2E_RUN_LOCALLY ? 'runs the e2e script on this cluster (validation cluster only, behind the ICAM guard)' : (E2E_TRIGGER_URL ? '' : 'no e2e runner configured (E2E_RUN_LOCALLY / E2E_TRIGGER_URL): this page only shows the last published report')}</span>
        </div>
        <div id="e2eStatus" class="hint">loading last report...</div>
        <div id="e2eTable"></div>
      </section>
    </div>
  </div>
</div>
</div>
<script>
var CR_MANUAL = ${JSON.stringify(CR_MANUAL)};
var EVIDENCE_FILES = ${JSON.stringify([...EVIDENCE_FILES])};
var TAB_TITLES = { contract: ['DSP contract demo', ''], tests: ['CR01 full test run', 'CR01 acceptance criteria + guard login e2e report; code tests run here with simulated services, acceptance status comes from the validation-cluster reports'] };
function contractSub(opa) {
  return 'create, test and revoke a DSP contract between two organisations - OPA: ' + opa +
    ' - Org1 City (data owner) did:web:facis.city.example - Org2 Energy Coop (consumer) did:web:facis.energy-coop.example' +
    ' - dataset: dataset:facis:net-grid-hourly (gold.net_grid_hourly)';
}
function showTab(name) {
  document.querySelectorAll('.sidebar-item').forEach(function(b){ b.classList.toggle('sidebar-item--active', b.dataset.tab === name); });
  document.querySelectorAll('.tab').forEach(function(t){ t.classList.toggle('active', t.id === 'tab-' + name); });
  document.getElementById('topbarTitle').textContent = TAB_TITLES[name][0];
  document.getElementById('topbarSub').textContent = TAB_TITLES[name][1] || (name === 'contract' ? contractSub('checking...') : '');
  if (name === 'contract') refreshOpaStatus();
}
async function refreshOpaStatus() {
  try {
    var r = await req('/demo/health');
    document.getElementById('topbarSub').textContent = contractSub(r.body && r.body.opa ? r.body.opa : 'UNREACHABLE');
  } catch (e) {
    document.getElementById('topbarSub').textContent = contractSub('UNREACHABLE');
  }
}
async function req(path, opts) {
  opts = opts || {};
  var r = await fetch(path, opts);
  var body = await r.json().catch(function(){ return null; });
  return { status: r.status, body: body };
}
function toggleCrit(i) {
  var el = document.getElementById('crit-' + i);
  if (el) el.style.display = el.style.display === 'none' ? '' : 'none';
}
async function toggleFile(el, ci, di) {
  var pre = document.getElementById('fv-' + ci + '-' + di);
  var hint = document.getElementById('fh-' + ci + '-' + di);
  if (!pre) return;
  if (pre.style.display !== 'none') {
    pre.style.display = 'none';
    if (hint) hint.textContent = ' (click to view inline)';
    return;
  }
  var path = el.textContent;
  var r = await req('/api/file?path=' + encodeURIComponent(path));
  pre.textContent = r.status === 200 && r.body ? r.body.content : ('HTTP ' + r.status + ': ' + JSON.stringify(r.body));
  pre.style.display = 'block';
  if (hint) hint.textContent = ' (click to hide)';
}
function pill(status) {
  var cls = status === 'pass' ? 'pass' : (status === 'fail' ? 'fail' : 'skip');
  return '<span class="pill ' + cls + '">' + status + '</span>';
}
function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function pillWithReason(x) {
  return pill(x.status) + (x.reason ? ' <span class="hint" style="margin:0">' + x.reason + '</span>' : '');
}
function renderTests(s) {
  var el = document.getElementById('testsSummary');
  if (!s) { el.textContent = 'no run yet'; return; }
  el.textContent = s.total + ' technical tests: ' + s.pass + ' pass, ' + s.fail + ' fail, ' + s.skip + ' skip' +
    ' (run ' + s.startedAt + ', exit ' + s.exitCode + ')';
  // main table: one row per test of the final contractual test file
  var c = document.getElementById('contractTable');
  if (!s.contract || !s.contract.tests.length) {
    c.innerHTML = '';
  } else {
    var crows = s.contract.tests.map(function(x, i){
      var manual = (window.CR_MANUAL && window.CR_MANUAL[x.id]) || [];
      var detail = (x.matched && x.matched.length)
        ? x.matched.map(function(m){ return '<div><span class="mono">' + m.file + '</span> - ' + m.name + ' ' + pill(m.status) + '</div>'; }).join('')
        : '<div class="hint">' + (x.reason || 'no automated test mapped to this criterion: it requires a manual review') + '</div>';
      if (x.cluster && x.cluster.matched && x.cluster.matched.length) {
        detail += '<div style="margin-top:6px"><b>Cluster run evidence:</b><br>' + x.cluster.matched.map(function(m){ return '<div><span class="mono">' + m.file + '</span> - ' + m.name + ' ' + pill(m.status) + '</div>'; }).join('') + '</div>';
      }
      if (manual.length) {
        detail += '<div style="margin-top:6px"><b>To validate (manual review):</b><br>' + manual.map(function(d, di){
          var m = d.match(/^([^ ]+)\s*(.*)$/);
          var path = m[1], label = m[2] || '';
          return '<div>- <a href="#" onclick="toggleFile(this,' + i + ',' + di + ');return false" class="mono filelink" id="fl-' + i + '-' + di + '">' + path + '</a>' +
            '<span class="hint" id="fh-' + i + '-' + di + '"> (click to view inline)</span> ' + label +
            '<pre class="fileview" id="fv-' + i + '-' + di + '"></pre></div>';
        }).join('') + '</div>';
      }
      return '<tr class="crit" data-i="' + i + '" onclick="toggleCrit(' + i + ')" style="cursor:pointer">' +
        '<td class="mono">' + x.id + '</td><td>' + x.name + '</td><td>' + pillWithReason(x) + (x.counts && x.counts.todo ? ' <span class="hint" style="margin:0">(' + x.counts.todo + ' todo)</span>' : '') + '</td><td>' + (x.cluster ? pill(x.cluster.status) + (x.cluster.counts && x.cluster.counts.todo ? ' <span class="hint" style="margin:0">(' + x.cluster.counts.todo + ' todo)</span>' : '') + ' <span class="hint" style="margin:0">' + x.cluster.source + '</span>' : '<span class="hint" style="margin:0">-</span>') + '</td><td class="hint" style="margin:0">' + (x.matched ? x.matched.length : 0) + ' test(s)</td></tr>' +
        '<tr class="crit-detail" id="crit-' + i + '" style="display:none"><td></td><td colspan="3"><div style="padding:6px 0">' + detail + '</div></td></tr>';
    }).join('');
    c.innerHTML = '<table><tr><th>test id</th><th>contractual test</th><th>code tests</th><th>cluster run</th><th></th></tr>' + crows + '</table>';
  }
  // one-line overview of the technical run (per-criterion detail is in the
  // clickable rows above)
  var t = document.getElementById('testsTable');
  if (!s.tests || !s.tests.length) { t.textContent = s.rawError ? s.rawError : ''; return; }
  var files = {};
  s.tests.forEach(function(x){ files[x.file] = true; });
  t.textContent = s.total + ' unit-level checks executed across ' + Object.keys(files).length +
    ' suites (flow specs + negative suite, external dependencies stubbed): ' + s.pass + ' pass, ' + s.fail + ' fail, ' + s.skip + ' skip';
}
async function runDestructiveProbes() {
  document.getElementById('testsSummary').textContent = 'destructive probes in progress (they stop the login provider briefly)...';
  var r = await req('/api/probes/destructive/run', { method: 'POST' });
  document.getElementById('testsSummary').textContent = 'destructive probes done: HTTP ' + r.status + ' - reloading criteria...';
  await runTests();
}
async function runAcceptance() {
  document.getElementById('testsSummary').textContent = 'acceptance run on this cluster in progress (can take ~30 min)...';
  var r = await req('/api/acceptance/run', { method: 'POST' });
  document.getElementById('testsSummary').textContent = 'acceptance run done: HTTP ' + r.status + ' - reloading criteria...';
  await runTests();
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
    t.innerHTML = '<table><tr><th>check</th><th>status</th></tr>' + rep.checks.map(function(c, i){
      var status = c.skipped ? 'skip' : (c.ok ? 'pass' : 'fail');
      var detail = '(no raw log stored in this report)';
      if (rep.logTail && c.name) {
        var lines = rep.logTail.split('\\n').filter(function(l){ return l.indexOf(c.name) !== -1; });
        detail = lines.length ? lines.join('\\n') : '(no raw log line matched this check name)';
      }
      return '<tr class="crit" onclick="toggleCrit(&quot;e2e&quot; + ' + i + ')" style="cursor:pointer">' +
        '<td>' + escapeHtml(c.name) + '</td><td>' + pill(status) + '</td></tr>' +
        '<tr class="crit-detail" id="crit-e2e' + i + '" style="display:none"><td></td><td colspan="2">' +
        '<pre class="logview" style="display:block">' + escapeHtml(detail) + '</pre></td></tr>';
    }).join('') + '</table>' +
    (rep.logTail ? '<div style="margin-top:8px"><a href="#" onclick="toggleCrit(&quot;e2elog&quot;);return false">show full log tail</a>' +
      '<pre class="logview" id="crit-e2elog">' + escapeHtml(rep.logTail) + '</pre></div>' : '');
  } else if (rep && rep.failures && rep.failures.length) {
    t.innerHTML = '<pre>' + escapeHtml(rep.failures.join('\\n')) + '</pre>';
  } else t.innerHTML = '';
}
async function loadE2e() {
  var r = await req('/api/e2e/last');
  renderE2e(r.status === 200 ? r.body : null, null);
}
async function triggerE2e() {
  document.getElementById('e2eTrigger').textContent = 'e2e running (can take ~20 min)...';
  var r = await req('/api/e2e/run', { method: 'POST' });
  document.getElementById('e2eTrigger').textContent = 'HTTP ' + r.status;
  renderE2e(r.status === 200 ? r.body : null, null);
}
loadTestsLast();
loadE2e();
refreshOpaStatus();
</script></html>`;

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const p = url.pathname;
    // the hub is a local/single-user tool behind a login proxy: reject
    // cross-site POSTs (a foreign page must not drive the runs or write
    // contracts into the demo OPA)
    if (req.method === "POST") {
        const ct = String(req.headers["content-type"] || "");
        if (!ct.includes("application/json")) return send(res, 415, { error: "POST requires application/json" });
        const host = String(req.headers.host || "");
        if (!/^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:\d+)?$/.test(host) && host !== HOST + ":" + PORT) return send(res, 403, { error: "unexpected Host" });
        const origin = req.headers.origin;
        if (origin && !origin.startsWith("http://localhost") && !origin.startsWith("http://127.0.0.1") && !origin.includes("://" + host.split(":")[0])) return send(res, 403, { error: "unexpected Origin" });
    }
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
            if (!fs.existsSync(logo)) return send(res, 404, { error: "logo not found" });
            res.writeHead(200, { "content-type": "image/svg+xml" });
            const stream = fs.createReadStream(logo);
            stream.on("error", () => { if (!res.headersSent) send(res, 500, { error: "logo read error" }); else res.destroy(); });
            return stream.pipe(res);
        }
        if (req.method === "GET" && p === "/api/tests/last") {
            return send(res, 200, lastTests);
        }
        // read-only view of the evidence files listed in CR_MANUAL, for the
        // manual-review boxes; only those files are served, nothing else
        if (req.method === "GET" && p === "/api/file") {
            const rel = url.searchParams.get("path") || "";
            if (!EVIDENCE_FILES.has(rel)) return send(res, 403, { error: "file not in the evidence list" });
            const abs = path.resolve(REPO, rel);
            let st;
            try { st = fs.statSync(abs); } catch { return send(res, 404, { error: "not found: " + rel }); }
            if (st.isDirectory()) {
                const listing = fs.readdirSync(abs).map((f) => rel + "/" + f).join("\n");
                return send(res, 200, { path: rel, content: "(directory listing)\n" + listing });
            }
            if (!st.isFile() || st.size > 512 * 1024) return send(res, 404, { error: "not a readable file: " + rel });
            return send(res, 200, { path: rel, content: fs.readFileSync(abs, "utf8") });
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
        if (req.method === "POST" && p === "/api/acceptance/run") {
            if (process.env.ACCEPT_RUN_LOCALLY !== "1") return send(res, 202, { status: "not configured: set ACCEPT_RUN_LOCALLY=1 (validation cluster only)" });
            if (e2eRunning) return send(res, 409, { error: "a run is already in progress" });
            e2eRunning = true;
            try {
                lastE2eTrigger = await runAcceptanceOnCluster();
                return send(res, 200, lastE2eTrigger);
            } finally {
                e2eRunning = false;
            }
        }
        if (req.method === "POST" && p === "/api/probes/destructive/run") {
            if (!DESTRUCTIVE_PROBES_ENABLED || !PROBE_KUBE_CONTEXT) return send(res, 202, { status: "not configured: set DESTRUCTIVE_PROBES=1 and PROBE_KUBE_CONTEXT" });
            if (e2eRunning) return send(res, 409, { error: "a run is already in progress" });
            e2eRunning = true;
            try {
                const ns = process.env.PROBE_NAMESPACE || "hub-probes";
                const probes = await Promise.all(DESTRUCTIVE_PROBES.map((pr) => runProbe({ ...pr, env: { ...(pr.env || {}), KUBE_CONTEXT: PROBE_KUBE_CONTEXT, NAMESPACE: ns } })));
                const rep = readAcceptanceReport() || { at: new Date().toISOString(), live: { criteria: {} } };
                rep.live = rep.live || {}; rep.live.criteria = rep.live.criteria || {};
                rep.live.finishedAt = new Date().toISOString();
                for (const pr of probes) {
                    const crit = DESTRUCTIVE_PROBES.find((t) => t.file === pr.file.replace("probe ", "")).criterion;
                    rep.live.criteria[crit] = (rep.live.criteria[crit] || []).concat([pr]);
                }
                try { fs.writeFileSync(ACCEPT_REPORT, JSON.stringify(rep, null, 2)); } catch (e) {}
                lastE2eTrigger = { at: new Date().toISOString(), context: PROBE_KUBE_CONTEXT, namespace: ns, probes };
                return send(res, 200, lastE2eTrigger);
            } finally { e2eRunning = false; }
        }
        if (req.method === "GET" && p === "/api/acceptance/last") {
            const rep = readAcceptanceReport();
            if (!rep) return send(res, 404, { error: "no acceptance report at " + ACCEPT_REPORT });
            return send(res, 200, rep);
        }
        if (req.method === "POST" && p === "/api/e2e/run") {
            if (E2E_RUN_LOCALLY) {
                if (e2eRunning) return send(res, 409, { error: "an e2e run is already in progress" });
                e2eRunning = true;
                try {
                    lastE2eTrigger = await runE2eLocally();
                    return send(res, 200, lastE2eTrigger);
                } finally {
                    e2eRunning = false;
                }
            }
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

server.listen(PORT, HOST, () => {
    process.stdout.write(JSON.stringify({ event: "test.hub.start", at: new Date().toISOString(), host: HOST, port: PORT, testsDirs: TESTS_DIRS, e2eReport: E2E_REPORT }) + "\n");
    console.log(`FACIS test hub: http://${HOST}:${PORT}/  (contract panel embedded, spec suites: ${TESTS_DIRS.length} dirs)`);
});
