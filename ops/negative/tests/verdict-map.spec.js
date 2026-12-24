// SPDX-License-Identifier: Apache-2.0
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { VERDICT_STATUS } = require("../verdict-map.js");

// the verdicts are read from negsuite/verdict.py, the single source of truth
const verdictPy = fs.readFileSync(path.join(__dirname, "../negsuite/verdict.py"), "utf8");
const verdicts = [...verdictPy.matchAll(/^([A-Z_]+) = "([^"]+)"$/gm)]
  .filter(([, name]) => ["PASS", "FAIL", "OTHER_CONTROL", "GAP_CLOSED", "KNOWN_GAP", "SKIP", "NOT_WRITTEN", "RUN_ERROR"].includes(name))
  .map(([, , value]) => value);

test("every verdict of negsuite/verdict.py has a hub status", () => {
  assert.ok(verdicts.length >= 8, "expected at least 8 verdicts, got " + verdicts.length);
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
