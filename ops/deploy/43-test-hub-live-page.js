// SPDX-License-Identifier: Apache-2.0
// Applied by the init container of 43-test-hub.sh to the hub's source: its third page shows the
// report of the live suite (44-live-suite.sh) instead of the local login e2e. To drop once the
// hub has a page for results from the cluster (PR #60). Fails if the source has changed.
'use strict';
const fs = require('fs');
const file = process.argv[2];
let s = fs.readFileSync(file, 'utf8');
const swap = (a, b) => { const n = s.split(a).length - 1; if (n !== 1) throw new Error(`expected once, found ${n}: ${a.slice(0, 60)}`); s = s.replace(a, () => b); };
swap('<span class="sidebar-item__label">Guard login e2e (CI)</span>', '<span class="sidebar-item__label">Live results (cluster)</span>');
swap('<h2>Guard login e2e - run by CI on a disposable cluster, this page shows its report</h2>',
    '<h2>Live test results from this cluster</h2><p class="hint" style="margin:2px 0 10px">Invalid requests played against the real services of this cluster: each one must be refused. Not a simulation.</p>');
swap("login: ['Guard login e2e (CI)', 'guard login e2e report published by the CI job on a disposable cluster']", "login: ['Live results (cluster)', 'last published run of the live suite against the deployed services']");
swap('>Refresh e2e report<', '>Refresh<');
swap("'no e2e runner configured (E2E_RUN_LOCALLY / E2E_TRIGGER_URL): this page only shows the last published report'", "'This page shows the last published run. It does not start one.'");
swap("tests: ['CR01 full test run', 'CR01 acceptance criteria, validated by the automated test run']", "tests: ['CR01 code tests', 'code tests with simulated services: for results from this cluster, see Live results']");
swap('<span class="sidebar-item__label">CR01 full test run</span>', '<span class="sidebar-item__label">CR01 code tests (simulated)</span>');
swap('<h2>CR01 acceptance criteria - status after the test run</h2>', '<h2>CR01 criteria - code tests with simulated services</h2>');
const from = s.indexOf('function renderE2e(rep, trigger) {'), to = s.indexOf('async function loadE2e() {');
if (from < 0 || to < from) throw new Error('renderE2e not found');
s = s.slice(0, from) + `function esc(x) { var d = document.createElement('div'); d.textContent = x == null ? '' : String(x); return d.innerHTML; }
function renderE2e(rep) {
  var st = document.getElementById('e2eStatus'), t = document.getElementById('e2eTable');
  if (!rep || !rep.cases) { st.textContent = 'no report published yet'; t.innerHTML = ''; return; }
  var n = rep.counts || {};
  st.textContent = 'Run of ' + rep.finishedAt + ' on ' + rep.cluster + ', version ' + rep.commit + ': ' + n.pass + ' passed, ' + n.fail + ' failed, ' +
    n.other + ' refused by another control, ' + n.gap + ' known gaps, ' + n.error + ' without verdict, ' + n.skip + ' not played, ' + n.planned + ' not written yet';
  var cls = { pass: 'pass', fail: 'fail' };
  t.innerHTML = rep.notes.map(function (x) { return '<p class="hint" style="margin:8px 0 0">' + esc(x) + '</p>'; }).join('') +
    '<table><tr><th>case</th><th>requirement</th><th>request that must be refused</th><th>result</th></tr>' + rep.cases.map(function (c) {
      return '<tr><td class="mono">' + esc(c.id) + '</td><td class="mono">' + esc(c.requirements) + '</td><td>' + esc(c.title) + (c.note ? '<div class="hint" style="margin:0">' + esc(c.note) + '</div>' : '') +
        '</td><td><span class="pill ' + (cls[c.status] || 'skip') + '">' + esc({ other: 'refused, other control', error: 'no verdict', gap: 'known gap', skip: 'not played', planned: 'not written' }[c.status] || c.status) + '</span></td></tr>';
    }).join('') + '</table>';
}
` + s.slice(to);
fs.writeFileSync(file, s);
