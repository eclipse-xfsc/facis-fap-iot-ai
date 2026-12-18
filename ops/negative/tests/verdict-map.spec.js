// SPDX-License-Identifier: Apache-2.0
const test = require("node:test");
const assert = require("node:assert");
const { VERDICT_STATUS } = require("../verdict-map.js");

test("every verdict of negsuite/verdict.py has a hub status", () => {
  // keep in sync with ops/negative/negsuite/verdict.py
  const verdicts = ["PASS", "FAIL", "OTHER CONTROL", "GAP CLOSED", "KNOWN GAP", "SKIP", "PLANNED", "ERROR"];
  for (const v of verdicts) assert.ok(VERDICT_STATUS[v], "missing mapping for " + v);
});

test("mapping is the expected one", () => {
  assert.strictEqual(VERDICT_STATUS.PASS, "pass");
  assert.strictEqual(VERDICT_STATUS.FAIL, "fail");
  assert.strictEqual(VERDICT_STATUS["OTHER CONTROL"], "fail");
  assert.strictEqual(VERDICT_STATUS["GAP CLOSED"], "fail");
  assert.strictEqual(VERDICT_STATUS.ERROR, "fail");
  assert.strictEqual(VERDICT_STATUS["KNOWN GAP"], "todo");
  assert.strictEqual(VERDICT_STATUS.SKIP, "skip");
  assert.strictEqual(VERDICT_STATUS.PLANNED, "not run");
});
