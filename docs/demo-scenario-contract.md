# Demo scenario: DSP contract lifecycle (create / enforce / revoke)

End-to-end walkthrough of a DSP contract between two organisations, driven by the
local demo panel `services/dsp-connector/local/demo-contract-panel.js`. The panel
shows the contract terms (date window, visible columns, admitted role, counterparty
DID) and every access decision is made by the real policy engine (OPA serving
`infrastructure/opa/bundle`), including the contract's own `columns` term in
`facis.contract.enforce`.

## What is real, what is mocked

| Part | Real | Mocked |
|---|---|---|
| Contract terms (dates, columns, role, assignee) | stored in the OPA vocabulary `data.facis.vocabulary.contracts`, the same place a finalized DSP negotiation lands them | - |
| Policy decisions | `facis.contract.enforce` against a local `opa run` serving the bundle | - |
| Row/column filtering on data | the predicate and column projection returned by OPA are applied to the rows | the Trino rows (12 canned monthly rows of `gold.net_grid_hourly`) |
| Connector HTTP endpoints (`/dsp/negotiations`, `/dsp/transfers`) | - | replaced by the panel's `/demo/contract`, `/demo/check`, `/demo/data`, `DELETE /demo/contract` |
| Keycloak user of the other organisation | created directly in Keycloak (`infrastructure/keycloak/configure-demo-users.sh` or the admin console), with its `org_did` attribute | - |

## Prerequisites

1. `opa` and Node.js 20+ on the machine.
2. From the repository root:
   ```bash
   opa run --server --addr 127.0.0.1:8181 infrastructure/opa/bundle &
   node services/dsp-connector/local/demo-contract-panel.js   # panel on http://localhost:8091/
   ```
3. In Keycloak, a user of the second organisation, e.g. `org-b` with
   `org_did: did:web:org-b.local.test` and realm role `data_analyst`. The panel
   only needs the DID and the role; it does not call Keycloak.

## Workflow

Open `http://localhost:8091/` and follow the numbered sections of the panel.

### Step 1 - create the contract (section 1)

Fill in the terms and click **Create contract**:

| Field | Demo value |
|---|---|
| Counterparty organisation DID | `did:web:org-b.local.test` |
| Role admitted | `data_analyst` |
| Date window | `2026-01-01T00:00:00Z` to `2026-07-01T00:00:00Z` |
| Visible columns | `hour`, `zone_id`, `consumption_kw`, `net_grid_kw` (not `generation_kw`, not `cost_eur`) |

Expected: the panel shows the created agreement (a `urn:facis:contract:net-grid-hourly:demo-...`
type) with exactly these terms. The contract is written into the OPA store.

### Step 2 - pick the persona (section 2)

Click **data_analyst @ org-b**: this is the Keycloak user of the other
organisation, reduced to the claims the policy engine sees (`roles`, `org_did`).

### Step 3 - verify access under the contract (section 3)

- **Policy check**: `facis.contract/enforce` answers `allow` with the date
  predicate `(hour >= TIMESTAMP '2026-01-01 00:00:00' AND hour < TIMESTAMP
  '2026-07-01 00:00:00')` (composed with the role's row filter) and exactly the
  four contract columns.
- **Preview data**: of the 12 canned monthly rows of 2026, only the 6 rows of
  January to June are returned, projected on the 4 contract columns.
- **Ask for ALL columns**: the verdict still allows the request but projects the
  columns to the 4 named in the contract: `cost_eur` and `generation_kw` are
  never served, even when requested. This is the contract `columns` term
  enforced as an intersection with the role allow-list (a contract never widens
  what the role may see; see `contract_test.rego`,
  `test_enforce_contract_columns_never_widen_role_policy`).

### Step 4 - revoke and verify access is gone (section 4)

Click **Revoke contract**: the agreement is removed from the policy store (the
local equivalent of `POST /dsp/negotiations/{id}/terminate` on the provider
side). Then:

- **Policy check after revocation**: `allow: false`, reason
  `unknown contract type: ...` (deny by default).
- **Preview data after revocation**: HTTP 403, no rows, no columns.

### Step 5 - decision journal (section 5)

The panel polls `/demo/events`: every create/check/revoke is logged as a JSON
line (`demo.contract.create`, `demo.contract.check`, `demo.contract.revoke`)
with a correlation id and no personal data, the same shape as the connector's
structured events.

## Same scenario against the deployed connector

On a cluster, the panel steps map to the real DSP endpoints of
`services/dsp-connector` (see its README): create = `POST /dsp/negotiations`
with the counterparty DID as assignee (auto-finalizes an `odrl:Agreement` from
the template in `orce/config/contracts.json`, which now carries the `columns`
term mirrored in the OPA vocabulary), enforce = the transfer + data path gated
by `facis.contract.enforce` / `facis.contract.enforce_org`, revoke =
`POST /dsp/negotiations/{id}/terminate` (plus `DELETE /iam/admin/credentials`
for the user's role credential, effective within 5 minutes).

## Tests

- `opa test infrastructure/opa/bundle` covers the contract `columns`
  intersection (`contract_test.rego`).
- `bash infrastructure/opa/check-fixtures.sh` includes a drift check that the
  ODRL templates (`services/dsp-connector/orce/config/contracts.json`) and the
  policy vocabulary agree on dataset, roles, date window and columns.
