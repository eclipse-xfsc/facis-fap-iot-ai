// SPDX-License-Identifier: Apache-2.0
// Maps the verdicts written by ops/negative/negsuite/verdict.py to the hub's
// row statuses. Keep in sync with verdict.py (see verdict-map.spec.js).
const VERDICT_STATUS = {
  PASS: "pass",
  FAIL: "fail",
  "OTHER CONTROL": "fail",
  "GAP CLOSED": "fail",
  ERROR: "fail",
  "KNOWN GAP": "todo",
  SKIP: "skip",
  PLANNED: "not run",
};
module.exports = { VERDICT_STATUS };
