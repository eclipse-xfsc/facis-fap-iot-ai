// SPDX-License-Identifier: Apache-2.0
// The profile-filtered preview helpers, from the TypeScript source (bundled
// with esbuild, same pattern as oidc.test.mjs). Pure functions only: the view
// itself calls /demo/data with the access token; the filter is always decided
// by OPA, never by the UI.
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = path.dirname(fileURLToPath(import.meta.url))
const out = await build({ entryPoints: [path.join(here, '../src/services/filteredData.ts')], bundle: true, format: 'esm', write: false })
const m = await import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'))

test('toColumnDefs: one column def per OPA-returned column, numeric suffixes typed as number', () => {
  assert.deepEqual(m.toColumnDefs(['hour', 'zone_id', 'net_grid_kw', 'cost_eur']), [
    { field: 'hour', header: 'hour', type: 'text' },
    { field: 'zone_id', header: 'zone_id', type: 'text' },
    { field: 'net_grid_kw', header: 'net_grid_kw', type: 'number' },
    { field: 'cost_eur', header: 'cost_eur', type: 'number' }
  ])
  assert.deepEqual(m.toColumnDefs([]), [])
})

test('describeFilter: shows the applied row predicate and column projection', () => {
  assert.equal(
    m.describeFilter("hour >= TIMESTAMP '2026-01-01 00:00:00'", ['hour', 'net_grid_kw']),
    "rows WHERE hour >= TIMESTAMP '2026-01-01 00:00:00' · columns: hour, net_grid_kw"
  )
  assert.equal(m.describeFilter('', []), 'rows: no row filter · columns: (all)')
})

test('errorMessage: 401 asks for login, 403 explains the profile denial, others pass the detail through', () => {
  assert.match(m.errorMessage(401, null), /Log in first/)
  assert.match(m.errorMessage(403, { detail: 'no row-level filter matches' }), /Policy denied for your profile: no row-level filter matches/)
  assert.match(m.errorMessage(403, null), /role not admitted/)
  assert.equal(m.errorMessage(404, { detail: 'unknown assetId' }), 'unknown assetId')
  assert.match(m.errorMessage(503, { detail: 'policy engine unavailable (fail closed)' }), /policy engine unavailable.*opa run/s)
  assert.equal(m.errorMessage(500, null), 'HTTP 500')
})

test('errorMessage 401: distinguishes expired/rejected token from no session', () => {
  assert.match(m.errorMessage(401, { detail: 'token_expired: ...' }), /expired.*log in again/i)
  assert.match(m.errorMessage(401, { detail: 'invalid_token: ...' }), /rejected.*log in again/i)
  assert.match(m.errorMessage(401, null), /Log in first/)
})

test('noTokenMessage: authenticated-but-expired vs not logged in', () => {
  assert.match(m.noTokenMessage(true), /expired/i)
  assert.match(m.noTokenMessage(false), /Log in first/)
})

test('networkErrorMessage: points at the local mock on :8080', () => {
  assert.match(m.networkErrorMessage(), /localhost:8080/)
  assert.match(m.networkErrorMessage(), /mock-insight-api\.js/)
})
