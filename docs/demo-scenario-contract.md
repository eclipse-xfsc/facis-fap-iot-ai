<!-- SPDX-License-Identifier: Apache-2.0 -->
# Demo scenario: DSP contract lifecycle (create / enforce / revoke)

End-to-end walkthrough of a DSP contract between two organisations, driven by the
**DSP contract demo** menu of the local test hub `services/dsp-connector/local/test-hub.js`
(logic in `demo-contract-panel.js`, embedded at `/panel`). The menu shows the
contract terms (date window, visible columns, admitted role, counterparty
DID) and every access decision is made by the real policy engine (OPA serving
`infrastructure/opa/bundle`), including the contract's own `columns` term in
`facis.contract.enforce`. The hub also has a **CR01 full test run** menu (one row
per test case of the contract spec suite) and a **Guard login e2e (CI)** menu (last
guard login e2e report published by CI).

## What is real, what is mocked

| Part | Real | Mocked |
|---|---|---|
| Contract terms (dates, columns, role, assignee) | stored in the OPA vocabulary `data.facis.vocabulary.contracts`, the same place a finalized DSP negotiation lands them | - |
| Policy decisions | `facis.contract.enforce` against a local `opa run` serving the bundle | - |
| Row/column filtering on data | the predicate and column projection returned by OPA are applied to the rows | the Trino rows (12 canned monthly rows of `gold.net_grid_hourly`) |
| Connector HTTP endpoints (`/dsp/negotiations`, `/dsp/transfers`) | - | replaced by the panel's `/demo/contract`, `/demo/check`, `/demo/data`, `DELETE /demo/contract` |
| Keycloak user of Energy Coop | created once in Keycloak (console or admin API, `org_did` attribute + realm role); the panel can also log in for real via OAuth2 code + PKCE at `/demo/auth` | without Keycloak, the test buttons simulate the claims |

## Prerequisites and quickstart

1. `opa` and Node.js 20+ on the machine.
2. From the repository root, one command starts OPA and the test hub:
   ```bash
   services/dsp-connector/local/run-demo.sh    # hub on http://localhost:8091/
   ```
   (equivalent manual steps: `opa run --server --addr 127.0.0.1:8181
   infrastructure/opa/bundle &` then `node
   services/dsp-connector/local/test-hub.js`; open the Contract menu)
3. Headless verification of the whole scenario, no browser needed:
   ```bash
   services/dsp-connector/local/demo-contract-panel.test.sh   # prints ALL OK
   ```
4. In Keycloak (realm `facis`), once, via the console or the admin API:
   - an OAuth2 **client** `facis-dsp-demo`: public client (or confidential with
     `KC_CLIENT_SECRET`), standard flow enabled, **no** direct access grants,
     redirect URI `http://localhost:8091/callback`, web origin
     `http://localhost:8091`;
   - a **user** of Energy Coop, e.g. `demo-energy-coop-analyst`, with the
     attribute `org_did: did:web:facis.energy-coop.example` and the realm role
     `data_analyst` (same claim mappers as
     `infrastructure/keycloak/configure-demo-users.sh`). The panel never
     creates users or clients. Without Keycloak the test buttons use simulated
     personas and the demo still works.

Note on the local guard: `services/guard/local/present.sh` defaults to
`did:web:org-a.local.test`; to present a user of Energy Coop, run
`ORG=did:web:facis.energy-coop.example services/guard/local/present.sh
data_analyst`. The stub issuer of the local guard test data trusts that
organisation (committed in
`services/guard/local/policy-data/facis/login_config/data.json`).

## Workflow

Open `http://localhost:8091/` and pick the **DSP contract demo** menu. It has two blocks on
the left and a discreet decision journal on the right.

### Block 1 - create the contract

The block shows the demo contract as a one-line English description, with the
raw JSON collapsed under "raw JSON" (`DEMO_TERMS` in `demo-contract-panel.js`):

| Term | Value |
|---|---|
| Provider (City, Org1, data owner) | `did:web:facis.city.example` |
| Consumer (Energy Coop, Org2, assignee) | `did:web:facis.energy-coop.example` |
| Role admitted | `data_analyst` |
| Date window | `2026-01-01T00:00:00Z` to `2026-07-01T00:00:00Z` |
| Visible columns | `hour`, `avg_consumption_kw`, `avg_generation_kw`, `net_grid_kw` (not `avg_price_eur_per_kwh`, not `estimated_hourly_cost_eur`) |

Click **Create contract**: the description line now names the created agreement
(a `urn:facis:contract:net-grid-hourly:demo-...` type) and the contract is written
into the OPA store. The output under the button shows the creation result.

### Block 2 - active contracts, test access, then revoke one

The list shows every contract in the policy store (`GET /demo/contracts`), each
with a one-line description and a per-contract **revoke** button. The list is
re-read on every page load, so a reload does not lose the contracts (the OPA
store is in-memory: contracts vanish only when OPA restarts). The test buttons
shown depend on the current state, and all of them write to the single output
under them, with OK / UNEXPECTED. The test buttons always run against the most
recent demo contract.

With an active contract, the panel shows the "contract active" buttons:

| Button | Expected |
|---|---|
| Energy Coop user, `data_analyst` | allow, OK (valid City-Energy Coop contract, role admitted; date predicate `hour >= '2026-01-01' AND hour < '2026-07-01'`, the 4 contract columns) |
| Energy Coop user, `operator` | deny, OK: role not admitted by the contract |
| Mobility Lab user (`did:web:facis.mobility-lab.example`), `data_analyst` | deny, OK: no agreement between City and Mobility Lab, even though the role matches |

Click a per-contract **revoke** button: the agreement is removed from the policy
store (the local equivalent of `POST /dsp/negotiations/{id}/terminate` on the
provider side), and the panel switches to the "no active contract" buttons:

| Button | Expected |
|---|---|
| Policy check as Energy Coop analyst | `allow: false`, reason `unknown contract type: ...` (deny by default), OK |
| Data preview as Energy Coop analyst | HTTP 403, no rows, no columns, OK |

The Mobility Lab deny is the provider-side check that the caller's organisation
is the agreement's assignee, the check the DSP data path performs separately
from `facis.contract` (see the `enforce_org` comment in `contract.rego`); the
panel implements it in `providerDecision()`. The contract `columns` term is
enforced as an intersection with the role allow-list: a contract never widens
what the role may see (see `contract_test.rego`,
`test_enforce_contract_columns_never_widen_role_policy`).

### Same lifecycle inside the application: My Data, tab "Via DSP contract"

The ai-insight UI's **My Data** page (`/data-products/my-data`) has a second
tab, **Via DSP contract**, next to the profile-filtered one. The tab just
shows the data: it loads automatically when the caller has an active contract
and shows an error otherwise (no buttons, no contract wording). It talks to
the mock API (`:8090`) on Bearer-verified endpoints that run the same
`facis.contract/enforce` policy as the panel:

- `GET /demo/contracts` — the active contracts; the tab picks those whose
  assignee is the caller's `org_did` claim.
- `POST /demo/contract-data {assetId, contractType}` — the data visible
  THROUGH the contract: OPA composes the contract's date-window predicate with
  the role filter and intersects the contract `columns` with the role
  allow-list, then the mock applies the predicate and the projection to the
  canned rows. The provider-side check (caller org = contract assignee) is
  enforced here too, so a contract between City and another org yields 403.
- `DELETE /demo/contract {contractType}` — used by the demo panel's revoke;
  after a revoke there, reloading the tab shows the deny (HTTP 403,
  `unknown contract type: ...`).

So the demo reads: log in as the Energy Coop `data_analyst`, create the
contract on the panel (:8091), open **My Data > Via DSP contract**: the rows
in the 2026 H1 window appear, with only the 4 contract columns. Revoke the
contract on the panel, reload the tab: an error is shown instead of the data.
Note the profile tab ("By profile") is governed by `facis.lakehouse` (role +
row filter) and does NOT consult the contracts; only the DSP-contract tab does.

### Journal (right-hand side)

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
