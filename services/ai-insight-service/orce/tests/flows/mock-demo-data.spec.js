// SPDX-License-Identifier: Apache-2.0
/* eslint-disable */
//
// mock-demo-data.spec.js: the profile-filtered preview helpers of the local
// demo mock (orce/local/mock-insight-api.js): applyRowPredicate applies the
// OPA row predicate (date window per role) to the canned net_grid_hourly rows,
// projectColumns keeps exactly the role's allowed columns. The mock only
// starts its HTTP server when run directly (require.main === module), so it
// is safe to require here.
//
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const mock = require(path.join(__dirname, '..', '..', 'local', 'mock-insight-api.js'));
const { NET_GRID_ROWS, applyRowPredicate, projectColumns } = mock;

// the two role-scoped date windows shipped in the OPA vocabulary row_filters
// (mirroring the two DSP-negotiated ODRL contracts)
const ANALYST_PREDICATE = "hour >= TIMESTAMP '2026-01-01 00:00:00' AND hour < TIMESTAMP '2026-07-01 00:00:00'";
const OPERATOR_PREDICATE = "hour >= TIMESTAMP '2026-10-01 00:00:00'";
const ANALYST_COLUMNS = ['hour', 'zone_id', 'consumption_kw', 'generation_kw', 'net_grid_kw'];
const OPERATOR_COLUMNS = ['hour', 'zone_id', 'net_grid_kw'];

test('canned rows span both contract windows plus one row in neither', () => {
    assert.equal(NET_GRID_ROWS.length, 9);
    const inH1 = applyRowPredicate(NET_GRID_ROWS, ANALYST_PREDICATE);
    const fromOct = applyRowPredicate(NET_GRID_ROWS, OPERATOR_PREDICATE);
    assert.equal(inH1.length, 4);
    assert.equal(fromOct.length, 4);
    // the Aug 2026 row is visible to neither role
    assert.ok(!inH1.some((r) => r.hour.startsWith('2026-08')));
    assert.ok(!fromOct.some((r) => r.hour.startsWith('2026-08')));
});

test('analyst predicate keeps only H1 2026 rows; empty predicate keeps all', () => {
    assert.equal(applyRowPredicate(NET_GRID_ROWS, ANALYST_PREDICATE).length, 4);
    assert.equal(applyRowPredicate(NET_GRID_ROWS, '').length, 9);
});

test('projectColumns keeps exactly the allowed columns', () => {
    const rows = applyRowPredicate(NET_GRID_ROWS, ANALYST_PREDICATE);
    const projected = projectColumns(rows, ANALYST_COLUMNS);
    assert.equal(projected.length, 4);
    for (const r of projected) {
        assert.deepEqual(Object.keys(r), ANALYST_COLUMNS);
        assert.equal(r.cost_eur, undefined, 'cost_eur hidden from data_analyst');
    }
    const opRows = projectColumns(applyRowPredicate(NET_GRID_ROWS, OPERATOR_PREDICATE), OPERATOR_COLUMNS);
    assert.equal(opRows.length, 4);
    for (const r of opRows) assert.deepEqual(Object.keys(r), OPERATOR_COLUMNS);
});

test('the two roles see different row ranges of the same table', () => {
    const a = applyRowPredicate(NET_GRID_ROWS, ANALYST_PREDICATE).map((r) => r.hour);
    const o = applyRowPredicate(NET_GRID_ROWS, OPERATOR_PREDICATE).map((r) => r.hour);
    assert.equal(a.filter((h) => o.includes(h)).length, 0, 'disjoint date windows');
});

test('unsupported predicate terms are rejected (fail closed), not ignored', () => {
    assert.throws(() => applyRowPredicate(NET_GRID_ROWS, "hour; DROP TABLE x"), /unsupported predicate term/);
});
