// SPDX-License-Identifier: Apache-2.0
// closed-gaps.sh on real TAP output of this node version: a known gap that passes or
// whose test is skipped fails the check, one that still fails does not, a run with no
// gap left passes, and output that is not a whole TAP run is no pass.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPT = path.join(__dirname, '..', 'closed-gaps.sh');
const dirs = [];
test.after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

function tap(body, reporter = 'tap') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'closed-gaps-'));
    dirs.push(dir);
    const spec = path.join(dir, 'x.spec.js');
    fs.writeFileSync(spec, "'use strict';\nconst test = require('node:test');\n" + body);
    // without NODE_TEST_CONTEXT, which would make the child report to this test run instead
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const r = spawnSync(process.execPath, ['--test', '--test-reporter=' + reporter, spec], { encoding: 'utf8', env });
    const out = path.join(dir, 'out.tap');
    fs.writeFileSync(out, r.stdout);
    return out;
}

function check(...files) {
    return spawnSync('bash', [SCRIPT, ...files], { encoding: 'utf8' });
}

const failing = "test('a', { todo: 'NEG-GUARD-901: still open' }, () => { throw new Error('open'); });\n";

test('a known gap that still fails passes the check', () => {
    const r = check(tap(failing));
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /1 known gap todo test/);
});

test('a known gap that passes, also nested, fails the check and is listed', () => {
    const r = check(tap(failing + "test('s', async (t) => { await t.test('b', { todo: 'NEG-DSP-902: x' }, () => {}); });\n"));
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /NEG-DSP-902/);
    assert.doesNotMatch(r.stdout, /NEG-GUARD-901/);
});

test("a known gap's test that is skipped fails the check", () => {
    const r = check(tap(failing + "test('c', { skip: true, todo: 'NEG-GUARD-903: x' }, () => {});\n"));
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /skipped/);
});

test("a known gap's test that is skipped fails the check, also when no other gap is open", () => {
    const r = check(tap("test('c', { skip: true, todo: 'NEG-GUARD-903: x' }, () => {});\ntest('plain', () => {});\n"));
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /NEG-GUARD-903/);
});

test('a run with no known gap left passes, with a note', () => {
    const r = check(tap("test('plain', () => {});\n"));
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /none left open/);
});

test('output that is not a whole TAP run is an error; every file is checked', () => {
    assert.equal(check(tap(failing, 'spec')).status, 2);
    const cut = tap(failing);
    fs.writeFileSync(cut, fs.readFileSync(cut, 'utf8').replace(/^1\.\.\d+\s*$/m, ''));
    assert.equal(check(cut).status, 2, 'a run that broke off before its plan line');
    const both = check(path.dirname(tap(failing)), tap(failing.replace('throw new Error(\'open\');', '')));
    assert.equal(both.status, 2, 'the error wins');
    assert.match(both.stdout, /pass now/, 'the second file was still checked');
});
