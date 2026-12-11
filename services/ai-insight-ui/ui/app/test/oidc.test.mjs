// SPDX-License-Identifier: Apache-2.0
// The login's checks, from the TypeScript source (bundled with esbuild).
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = path.dirname(fileURLToPath(import.meta.url))
const out = await build({ entryPoints: [path.join(here, '../src/oidc.ts')], bundle: true, format: 'esm', write: false })
const m = await import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'))

const jwt = (c) => 'h.' + Buffer.from(JSON.stringify(c)).toString('base64url') + '.s'
const flow = { state: 's1', nonce: 'n1', verifier: 'v', returnTo: '/alerts/open' }

test('state: only the response to this browser\'s request', () => {
  m.checkState(flow, 's1')
  for (const [f, s] of [[flow, 's2'], [flow, null], [null, 's1'], [{ ...flow, state: '' }, ''], [{}, undefined]]) {
    assert.throws(() => m.checkState(f, s), /does not match/)
  }
})

test('ID token: this login\'s nonce and this application\'s audience', () => {
  m.checkIdToken(jwt({ nonce: 'n1', aud: 'ui' }), flow, 'ui')
  m.checkIdToken(jwt({ nonce: 'n1', aud: ['x', 'ui'] }), flow, 'ui')
  for (const c of [{ nonce: 'n2', aud: 'ui' }, { aud: 'ui' }, { nonce: 'n1', aud: 'other' }, { nonce: 'n1' }, { nonce: 'n1', aud: [] }]) {
    assert.throws(() => m.checkIdToken(jwt(c), flow, 'ui'), /not for this login/)
  }
  assert.throws(() => m.checkIdToken(jwt({ aud: 'ui' }), { ...flow, nonce: undefined }, 'ui'))
  assert.throws(() => m.checkIdToken('', flow, 'ui'))
})

test('return path: inside the application only', () => {
  assert.equal(m.returnPath(flow), '/alerts/open')
  for (const p of ['//evil.example', 'https://evil.example', '', undefined]) assert.equal(m.returnPath({ ...flow, returnTo: p }), '/dashboard')
})

test('roles: UI role and insight access, from the credential roles', () => {
  assert.equal(m.uiRole(['operator', 'administrator']), 'admin')
  assert.equal(m.uiRole(['data_engineer']), 'analyst')
  assert.equal(m.uiRole('administrator'), 'viewer')
  for (const r of ['administrator', 'data_scientist', 'data_analyst']) assert.equal(m.insightRoles([r]), true)
  for (const r of [['operator'], ['data_engineer'], [], undefined]) assert.equal(m.insightRoles(r), false)
})

test('configuration: the deployment\'s file over the build, trailing slash added', () => {
  const b = { issuer: '', clientId: 'ui', audience: 'api', scope: 'openid' }
  assert.deepEqual(m.mergeConfig(b, { issuer: 'https://login.example.org' }), { ...b, issuer: 'https://login.example.org/' })
  assert.deepEqual(m.mergeConfig(b, { issuer: 7, clientId: '' }), b)
  assert.deepEqual(m.mergeConfig({ ...b, issuer: 'http://localhost:8444/' }, null).issuer, 'http://localhost:8444/')
})

test('an expired token is recognised from the dispatcher and from the service', () => {
  assert.equal(m.isExpiredToken({ action: 'token_expired: token expired' }), true)
  assert.equal(m.isExpiredToken({ integration: { service: 'ai-insight-service', message: 'access token expired' } }), true)
  for (const e of [{ action: 'unauthorized: x' }, { integration: { message: 'x' } }, {}, null, undefined]) assert.equal(m.isExpiredToken(e), false)
})

test('decodeJwt: UTF-8 claims', () => assert.equal(m.decodeJwt(jwt({ name: 'Zoé' })).name, 'Zoé'))
