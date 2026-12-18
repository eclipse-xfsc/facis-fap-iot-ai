// SPDX-License-Identifier: Apache-2.0
// The parts of the login that decide something, without the browser: what the
// login response must satisfy, and what the credential roles allow in the UI.
// Tested by test/oidc.test.mjs.
import type { UserRole } from '@/data/types'

export interface LoginFlow { state: string; nonce: string; verifier: string; returnTo?: string }
export interface OidcConfig { issuer: string; clientId: string; audience: string; scope: string }

/**
 * The application's roles, from the credential roles (the credential schemas):
 * administrator -> admin; operator -> operator; data_engineer, data_scientist,
 * data_analyst -> analyst; anything else -> viewer. The highest one wins.
 */
export function uiRole(roles: unknown): UserRole {
  const r = Array.isArray(roles) ? roles.filter((x): x is string => typeof x === 'string') : []
  if (r.includes('administrator')) return 'admin'
  if (r.includes('operator')) return 'operator'
  if (r.some((x) => ['data_engineer', 'data_scientist', 'data_analyst'].includes(x))) return 'analyst'
  return 'viewer'
}

/** Whether the AI Insight service answers these credential roles (its default required roles). */
export function insightRoles(roles: unknown): boolean {
  return Array.isArray(roles) && roles.some((r) => ['administrator', 'data_scientist', 'data_analyst'].includes(r))
}

export function decodeJwt(jwt: string): Record<string, unknown> {
  const part = jwt.split('.')[1] || ''
  const json = atob(part.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (part.length % 4)) % 4))
  return JSON.parse(decodeURIComponent(Array.from(json, (c) => '%' + c.charCodeAt(0).toString(16).padStart(2, '0')).join('')))
}

/** The response must answer the login request this browser made. */
export function checkState(flow: LoginFlow | null, state: string | null): asserts flow is LoginFlow {
  if (!flow || !flow.state || state !== flow.state) throw new Error('login response does not match the login request')
}

/** The ID token must be for this login (nonce) and for this application (audience). */
export function checkIdToken(idToken: string, flow: LoginFlow, clientId: string): void {
  const id = decodeJwt(idToken)
  const aud = Array.isArray(id.aud) ? id.aud : [id.aud]
  if (!flow.nonce || id.nonce !== flow.nonce || !aud.includes(clientId)) throw new Error('ID token is not for this login')
}

/**
 * The path to come back to after the login: inside the application only.
 */
export function returnPath(flow: LoginFlow): string {
  const p = flow.returnTo || ''
  return p.startsWith('/') && !p.startsWith('//') ? p : '/dashboard'
}

/** Build-time settings, overridden by the deployment's auth-config.json when it serves one. */
export function mergeConfig(build: OidcConfig, served: unknown): OidcConfig {
  const s = served && typeof served === 'object' ? (served as Record<string, unknown>) : {}
  const str = (k: keyof OidcConfig) => (typeof s[k] === 'string' && s[k] ? (s[k] as string) : build[k])
  const issuer = str('issuer')
  return { issuer: issuer ? issuer.replace(/\/?$/, '/') : '', clientId: str('clientId'), audience: str('audience'), scope: str('scope') }
}

/** An expired token, as the dispatcher or the AI Insight service reports it: log in again. */
export function isExpiredToken(errors: { action?: string; integration?: { message?: string } } | null | undefined): boolean {
  return !!errors && (/^token_expired\b/.test(errors.action || '') || errors.integration?.message === 'access token expired')
}
