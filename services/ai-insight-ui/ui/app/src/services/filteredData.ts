// SPDX-License-Identifier: Apache-2.0
// Profile-filtered lakehouse data (CR Flow D / TC-GOV-001).
//
// The rows and columns shown in the UI are NEVER computed client-side: the
// view POSTs the user's access token to /demo/data (local mock; in cluster the
// APISIX /lakehouse/data/<assetId> route), OPA decides from the verified
// claims (facis.lakehouse.enforce / facis.contract.enforce) and returns the
// row predicate + allowed columns, which the data plane applies. This module
// holds only the pure presentation helpers, unit-tested in test/.

export interface FilteredDataResponse {
  assetId: string
  layer: string
  table: string
  /** SQL WHERE fragment returned by OPA (date window + role row filter) */
  predicate: string
  /** column allow-list for the caller's role, as returned by OPA */
  columns: string[]
  rowCount: number
  rows: Record<string, unknown>[]
}

export interface ColumnDef {
  field: string
  header: string
  type?: 'text' | 'number'
}

/** DataTable column definitions derived from the OPA-returned column list. */
export function toColumnDefs(columns: string[]): ColumnDef[] {
  return columns.map((c) => ({
    field: c,
    header: c,
    type: /(_kw|_eur|_w|_c)$/i.test(c) ? 'number' : 'text'
  }))
}

/** One-line summary of the enforcement actually applied (predicate + columns). */
export function describeFilter(predicate: string, columns: string[]): string {
  const rows = predicate ? `rows WHERE ${predicate}` : 'rows: no row filter'
  return `${rows} · columns: ${columns.join(', ') || '(all)'}`
}

/** Message when the browser itself has no usable access token. */
export function noTokenMessage(isAuthenticated: boolean): string {
  return isAuthenticated
    ? 'Your session has expired (access tokens last 5 minutes, no refresh): log in again.'
    : 'Log in first: this view sends your access token so the policy engine can filter the data by your profile.'
}

/** User-facing message for a non-200 answer of /demo/data. */
export function errorMessage(status: number, body: unknown): string {
  const detail = (body as { detail?: string } | null)?.detail ?? ''
  if (status === 401) {
    if (/token_expired/.test(detail)) return 'Your access token expired (5-minute tokens): log in again.'
    if (/invalid_token/.test(detail)) return `The API rejected the access token (${detail}): if the guard was restarted, restart the mock on :8080 too; otherwise log in again.`
    return 'Log in first: this view sends your access token so the policy engine can filter the data by your profile.'
  }
  if (status === 403) return `Policy denied for your profile: ${detail || 'role not admitted for this dataset'}`
  if (status === 404) return detail || 'Unknown dataset.'
  if (status === 503) return `${detail || 'Policy engine unavailable'}: is OPA running? (opa run --server --addr 127.0.0.1:8181 infrastructure/opa/bundle)`
  return detail || `HTTP ${status}`
}

/** Message when fetch itself fails (vite proxy ECONNREFUSED when the mock on :8080 is down). */
export function networkErrorMessage(): string {
  return 'Cannot reach the API (proxied to localhost:8080): is the local mock running? (node services/ai-insight-service/orce/local/mock-insight-api.js)'
}
