<!-- SPDX-License-Identifier: Apache-2.0 -->
# Policy bundle

The Rego policies that decide access in the FAP IoT & AI once identities come from verified
credentials: who may log in, which catalogue layers and lakehouse tables a role may read, when a
DSP negotiation or transfer may proceed, and who may use AI Insight. Every package is deny by
default and decides on claims only (organisation DID, roles, purpose), as they come out of a
verified presentation or a signed token.

## Packages

| Package | Query (OPA data API) | Input | Decides |
|---|---|---|---|
| `facis.login` | `POST /v1/data/facis/login/allow` | `{org_did, roles, issuer, client_id}` | The credential's issuer is trusted and vouches for the organisation, and at least one disclosed role is allowed for the application. Asked by the guard's login provider after a verified presentation. Needs deployment data (below) |
| `facis.participant` | `POST /v1/data/facis/participant/allow` | `{action, caller_roles, org_did}` | Issuing and revoking participant credentials require `administrator` |
| `facis.catalogue` | `POST /v1/data/facis/catalogue/allow` | `{roles, layer, purpose}` | The role may see that catalogue layer, with a declared known purpose |
| `facis.negotiation` | `POST /v1/data/facis/negotiation/permit` | `{subject, action, resource, context}` | The gate the DSP connector asks before agreeing: known participant, purpose declared and allowed, offer and dataset visible, constraints allowed |
| | `POST /v1/data/facis/negotiation/allow` | `{org_did, roles, offer_purpose, offer_id, dataset}` | The same decision, flat input |
| `facis.transfer` | `POST /v1/data/facis/transfer/allow` | `{format, roles, agreement_state, purpose}` | A transfer only on a FINALIZED agreement, with a known format, role and purpose |
| `facis.ai_insight` | `POST /v1/data/facis/ai_insight/allow` | `{roles, purpose}` | AI Insight for administrator, data_scientist and data_analyst, with the `ai_insight` purpose |
| `facis.ai_insight` | `POST /v1/data/facis/ai_insight/prompt` | `{roles, purpose, prompt_chars, prompts_last_minute}` | The same, and the prompt within the limits of the vocabulary (`ai_insight.prompt_limits`: characters per role, prompts per person and minute); asked just before each call of the language model |
| `facis.lakehouse` | `POST /v1/data/facis/lakehouse/read` | `{roles, layer, table, columns}` | Read access per layer and table; consumer-level tables restricted, and the returned `columns` are the column-policy allow-list for the caller's role (intersected with the requested columns) |
| `facis.lakehouse` | `POST /v1/data/facis/lakehouse/row_filter` | `{roles, org_did, layer, table}` | Row-level filter per table: returns the SQL WHERE predicate from the vocabulary when one matches the caller's verified claims (TC-GOV-001). `lakehouse.row_filters` ships two role-scoped date windows on `gold.net_grid_hourly` (data_analyst: H1 2026, operator: from 2026-10-01), mirroring the two DSP-negotiated ODRL contracts |
| `facis.lakehouse` | `POST /v1/data/facis/lakehouse/request` | `{roles, org_did, purpose, layer, table, columns}` | What the holder of a token may read: the table, column and row rules above, plus a purpose from `lakehouse.read_purposes` and the organisation. With `lakehouse_config.owner` set, another organisation reads only the tables in `lakehouse_config.shared`, and never as administrator. Asked by AI Insight; `facis.apisix` and `facis.trino` apply the same rules |
| `facis.lakehouse` | `POST /v1/data/facis/lakehouse/enforce` | `{roles, org_did, layer, table, columns}` | Combined decision `{allow, reason, predicate, columns}`: read gate + row predicate + column selection in one round trip; the DSP data plane calls this before querying Trino and applies the predicate in its WHERE and the columns in its SELECT |
| `facis.contract` | `POST /v1/data/facis/contract/profile` | `{contract_type, roles, org_did}` | User profile verification: the caller's verified claims must match the ODRL contract's admitted roles (and a well-formed org_did) |
| `facis.contract` | `POST /v1/data/facis/contract/enforce` | `{contract_type, roles, org_did, columns?}` | Contract-type enforcement: profile verification + table/column gate + row predicate composed of the contract's date window AND the matching row filter + column selection. Contracts live in `data.facis.vocabulary.contracts`, keyed by the `odrl:Agreement` @id negotiated over DSP (`services/dsp-connector/orce/config/contracts.json`) |
| `facis.apisix` | `POST /v1/data/facis/apisix` (result) | APISIX `opa` plugin input `{request: {uri, headers.authorization}}` | Gateway decision for `/lakehouse/data/<assetId>`: decodes the APISIX-verified bearer token, maps asset→table via `lakehouse.assets`, combines `read` + `row_filter`; tokens with a `contract_type` claim are decided by `facis.contract.enforce` |
| `facis.trino` | `POST /v1/data/facis/trino/allow`, `/batch`, `/rowFilters` | Trino's own request format | What Trino's user may do, table by table, with its columns and rows. See [Trino](#trino) |

Each query returns a decision object `{"allow": bool, "reason": str}`. Callers read
`.result.allow`; the reason is for logs. (`facis.trino` answers what Trino expects: a boolean or a list.)

The negotiation subject is a DSP participant (`participantRoles`: `data_provider`,
`data_consumer`, from the participant credential). User roles never pass the negotiation gate, and
participant roles never pass the user-facing packages.

## Design rules

- **No business knowledge in the Rego.** Roles, purposes, layers, formats, agreement states and
  the DID pattern live in `bundle/facis/vocabulary/data.json` (`data.facis.vocabulary`). The
  packages read it and never redefine it. Role and purpose values follow
  [the credential schemas](../../schemas/credentials/README.md): renaming one in a single place
  silently denies access.
- **Claims are input only**, never negotiated by the client.
- **Undefined is not false.** Every check is an explicit predicate, and each package declares
  `default allow := {"allow": false, ...}`.
- **Format check before use.** The organisation DID is matched against the vocabulary's pattern
  before any claim is used downstream.
- **Provider-default roles are ignored.** Roles a token carries that are not in the vocabulary
  (for example an identity provider's `offline_access`) are filtered out, not treated as a deny.

## Decision log

The guard's chart runs OPA with its decision log on the console (`policyEngine.decisionLog`).
`bundle/system/log/mask.rego` keeps tokens, cookies and signed link queries out of it. Of a gateway
decision, the log keeps: the request's method, scheme, host, port, path and correlation id; the
addresses in `input.var` (server and client); OPA's own fields (`requested_by`, the decision id, the
time); and the decision (`allow`, `reason`, `result`) with the caller's role, organisation and purpose. The other policies are asked with claims
only: organisation, roles, purpose and the resource, never a name or an email.
## Deployment data

Who may vouch for which organisation, and which roles each application accepts, depend on the
deployment. They are not in the bundle: a deployment keeps them in its own directory, as
`facis/login_config/data.json`, and builds them into the bundle it serves:

```json
{
  "trusted_issuers": {
    "did:web:issuer.example.org": { "organisations": ["did:web:org-x.example.org"] }
  },
  "clients": {
    "facis-ai-insight-ui": { "allowed_roles": ["administrator", "data_scientist", "data_analyst"], "allowed_purposes": ["analytics", "ai_insight", "operations"] }
  }
}
```

```bash
opa build infrastructure/opa/bundle <deployment-data-dir> -o bundle.tar.gz
```

Without that data, `facis.login` refuses every login. `fixtures/deployment-data/` is the example the
fixture replay uses.

## Trino

`facis.trino` answers the [OPA access control](https://trino.io/docs/current/security/opa-access-control.html)
of Trino. It translates Trino's operations and asks `facis.lakehouse`: roles, columns and row
predicates stay in the vocabulary. An operation it does not know is refused.

**The caller** is Trino's user name, from the claim `lakehouse_user` of a signed token:
`<DID>|<organisation DID>|<role,role>|<purpose,purpose>`. Exactly four parts, known roles and
purposes, well-formed DIDs. A DID with `:services:` is a service: it must belong to the organisation
and be registered (`login_config.services`), with no more roles and purposes than registered.

| Caller | Reads | Writes |
|---|---|---|
| Person of the owner | By role: layers, tables, columns, rows. The administrator sees all rows | Nothing |
| Service of the owner | As its role, only the layers of its register entry (`read`), if it has the list | With the role `data_engineer`, the layers its entry lists (`write`, `maintain`). No list: nothing |
| Person or service of another organisation | Only the tables shared with it, as its role, never as administrator | Nothing |
| Legacy user | The layers of its entry, all columns and rows, until its date | The layers its entry lists, if any |
| Anybody else | Nothing, not even `SELECT 1` | Nothing |

A forbidden column is refused when it is named, and absent from `SELECT *` (with
`hide-inaccessible-columns`), `DESCRIBE` and the metadata tables. Impersonation, other people's
queries, views, grants, session properties, connector table functions and the hidden tables of
Iceberg (`"t$files"`) are refused: the last two would show rows or values without the table's rules.
What a writing service may run per layer is `lakehouse.write` in the vocabulary: bronze only grows.

A caller with two roles that both have a row or column rule on the same table is refused
(`facis.lakehouse` treats it as a contradiction).

**Deployment data**, `facis/lakehouse_config/data.json` (without it, Trino refuses everybody):

```json
{
  "catalog": "fap-iotai-stackable",
  "owner": "did:web:org-x.example.org",
  "shared": { "gold.net_grid_hourly": ["did:web:org-y.example.org"] },
  "legacy_users": { "<exact user name>": { "expires": "2027-01-31T00:00:00Z", "read": ["gold"], "write": [] } }
}
```

`legacy_users` is for a client that still logs in with a password. A service's entry in
`login_config.services` takes an optional `lakehouse`; `write` and `maintain` are needed to change
anything:

```json
"did:web:org-x.example.org:services:lakehouse-jobs": {
  "type": "lakehouse_job", "allowed_roles": ["data_engineer"], "purposes": ["operations"], "audiences": ["facis-lakehouse"],
  "lakehouse": { "read": ["bronze", "silver", "gold"], "write": ["silver", "gold"], "maintain": ["bronze", "silver", "gold"] }
}
```

`setup_lakehouse.py` creates schemas, bronze tables and views: no caller may do that here. Run it
before the access control is switched on.

**Trino's settings:** [`../stackable/trino-opa-authorization.yaml`](../stackable/trino-opa-authorization.yaml).
In the guard's chart, set `policyEngine.replicas: 2` and add Trino's pods to `policyEngine.from` (keep the `orce` entry, your list replaces the default one):
without an answer, Trino refuses every query.
**Check with a real Trino:** `trino-test/run.sh` starts Trino and OPA locally and runs the lakehouse
jobs, NiFi's inserts and the queries of each caller. `POST /v1/data/facis/trino/decision` gives the
reason of a refusal; the decision log holds the input to send.

## Run it

```bash
opa test infrastructure/opa/bundle -v              # unit tests
infrastructure/opa/check-fixtures.sh               # replay the decision fixtures with the example deployment data (needs jq)

opa run --server --addr 127.0.0.1:8181 infrastructure/opa/bundle infrastructure/opa/fixtures/deployment-data &
curl -s -X POST http://127.0.0.1:8181/v1/data/facis/login/allow \
  -d '{"input":{"roles":["data_analyst"],"org_did":"did:web:org-x.facis.cloud","issuer":"did:web:issuer.example.org","client_id":"facis-ai-insight-ui"}}'
```

The CI workflow `.github/workflows/policy-bundle.yml` runs the formatting check, the unit tests and
the fixture replay on every change to this folder.

## Decision fixtures

`fixtures/` is the executable specification: at least one allow and one deny per package, plus the
edge cases (no purpose, unknown dataset, unmet constraint, restricted columns). Each file names
the query, the input and the expected verdict. Extend them, never weaken them: the deny fixtures
are the ones that matter. The unit tests mirror the fixtures and add more edge cases (invalid DID,
unknown role, purpose or layer, non-final agreement).

## Where it runs

In a deployment the bundle is served by the policy engine that the DSP connector flows, the guard's
login provider, the AI Insight service and Trino query over the OPA data API. Wiring those callers is part
of their own components, not of this bundle.
