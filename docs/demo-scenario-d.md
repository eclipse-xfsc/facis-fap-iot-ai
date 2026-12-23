<!-- SPDX-License-Identifier: Apache-2.0 -->
# Demo scenario D — Lakehouse & AI access (Flow D)

End-to-end walkthrough of the CR test flow **D – Lakehouse and AI access**:

1. Clients call **APISIX** or Trino with the Keycloak token; machine clients use
   a token obtained with a `FapServiceCredential`.
2. OPA evaluates role, organisation DID and purpose claims at table, column
   and row level.
3. Every decision is logged; AI Processing applies the same claims to
   prompt-volume and purpose constraints (SRS §8.3).

The REST data path goes through **Apache APISIX** (SRS §6.3.4: "Interface for
REST protocol: API-Gateway (Apache Apisix)"), deployed by
`infrastructure/apisix/` on branch `feature/apisix-lakehouse-rest` (merged here):

```
client --Bearer <Keycloak token>--> https://fap-iotai.facis.cloud/lakehouse/data/<assetId>?<HMAC params>
  -> ingress-nginx (TLS 1.3)                       infrastructure/ingress/facis-ingress-apisix.yaml
  -> facis-apisix:9080  [openid-connect 401? -> opa 403? -> limit-count 429?]
  -> proxy-rewrite /lakehouse/data/<assetId> -> /api/data/<assetId>
  -> facis-dsp-connector-orce:1880  (HMAC-signed URL verification + Trino gold read)
```

## Components involved

| CR element | Realized by | Where |
|---|---|---|
| REST gateway (APISIX) | `facis-apisix:9080`, standalone/declarative mode (no etcd); route `/lakehouse/data/*` with `openid-connect` (bearer_only, Keycloak discovery, 401), `opa` (policy `facis/apisix`, 403 on deny), `limit-count` (10 req/min/client, 429), `proxy-rewrite`, `http-logger` (audit, FR-IAM-010) | `infrastructure/apisix/apisix.yaml` |
| Edge | ingress-nginx `/lakehouse` prefix → APISIX, TLS 1.3 | `infrastructure/ingress/facis-ingress-apisix.yaml` |
| Web client | AI Insight UI (Vue SPA, Keycloak `login-required`) | `services/ai-insight-ui/`, `/orce/aiInsight/` |
| Policy engine | OPA serving `infrastructure/opa/bundle` (`facis.apisix`, `facis.lakehouse.read`, `facis.lakehouse.row_filter`, `facis.ai_insight`); guard chart `policy-engine`, or `opa run --server --addr :8181` | `infrastructure/opa/`, `services/guard/helm/facis-guard/templates/policy-engine.yaml` |
| API backend behind APISIX | DSP connector HTTP-pull data plane `GET /api/data/:assetId` (HMAC-signed URL) reading Trino gold | `services/dsp-connector/orce/flows/facis-dsp-transfers.json` |
| Token verification (AI path) | UI dispatcher + ai-insight `aiinsight.auth` (JWKS, iss, aud, exp) | `services/ai-insight-ui/flows/tabs/0-Dispatcher.json`, `services/ai-insight-service/orce/flows/ai-insight-auth.json` |
| Policy gate (AI path) | the shared `aiinsight.policy` flow (one `PolicyAndRateLimit` node) calls `facis.ai_insight.allow` then `facis.lakehouse.read` per table the endpoint declared in `msg._lakehouseReads`; each endpoint flow reaches it via link call | `services/ai-insight-service/orce/flows/ai-insight-policy.json`, called from `ai-insight-{anomaly,energy-summary,city-status}.json` |
| Lakehouse | Trino, catalog `iceberg`, schema `gold` | `infrastructure/lakehouse/`, `perf/trino/` |
| Machine identity | `FapServiceCredential` exchanged at the guard (`/guard/service/token`) for a five-minute token, used by the connectors, AI Insight, the lakehouse jobs, NiFi and Superset | `services/service-identity/`, `services/guard/orce/src/guard-service-token.js`, `infrastructure/opa/bundle/service/service.rego` |

## Prerequisites

1. **APISIX deployed** (see `infrastructure/apisix/README.md` checklist):
   ```bash
   kubectl apply -f infrastructure/apisix/apisix.yaml
   kubectl apply -f infrastructure/ingress/facis-ingress-apisix.yaml
   ```
   plus the deploy-time items: Keycloak client `facis-lakehouse-api` (secret
   `facis-apisix-oidc` via ESO/OpenBao), `policy-engine:8181` resolvable from
   the APISIX pod, `http-logger` intake, image pinned by digest.
2. **ORCE env (Flow D)** — STEP 3b patch printed by the ai-insight-ui chart
   (`AI_INSIGHT_AUTH__*`, `AI_INSIGHT_POLICY__*` incl. `OPA_URL`/`BUNDLE_VERSION`,
   `AI_INSIGHT_RATE_LIMIT__*`, LLM and Trino settings).
3. **Keycloak personas** — `infrastructure/keycloak/configure-demo-users.sh`
   (idempotent): realm roles, demo users with `purpose`/`org_did` attributes,
   claim mappers, client `trino`.
4. **Gold data present** — simulation publishing + silver/gold materializers
   (`infrastructure/lakehouse/materialize_gold.py`, `validate_lakehouse.py`).
5. **A DSP http-pull transfer** so the consumer holds an HMAC-signed access URL
   (`GET /api/data/<assetId>?from=…&to=…&expiresAt=…&agreementId=…&roles=…&token=…`),
   as provisioned by `facis-dsp-transfers.json`.

### Demo personas

The password personas below are for a local Keycloak only. On the integration cluster
every login goes through a wallet (realm `facis-wallet`, no password grant): present a
credential with the same role and purpose instead, and use the access token the wallet
login gives where the steps below ask for `$TOKEN`.

| User (password `$DEMO_PASSWORD`, local only) | Realm role | purpose claim | org_did claim | Expected |
|---|---|---|---|---|
| `demo-scientist` | `data_scientist` | `ai_insight` | `did:web:facis.city.example` | 200 insight |
| `demo-analyst` | `data_analyst` | `analytics` | `did:web:facis.city.example` | 403 (OPA: purpose) |
| `demo-operator` | `operator` | `operations` | `did:web:facis.city.example` | 403 (OPA: no AI role / not in operator gold subset) |

**Cluster vs local login are equivalent for the demo.** The policy engine only
sees the claims (`roles`, `purpose`, `org_did`); it cannot tell a guard token
from a Keycloak token. Locally (`services/guard/local/up.sh` + the UI dev
server), log in with `services/guard/local/present.sh data_scientist` — the
minted token carries `roles: ["data_scientist"]`, `purpose:
["analytics","ai_insight"]`, `org_did: did:web:org-a.local.test`,
`aud: facis-ai-insight`, 5-minute expiry, no refresh token: the same shape the
Keycloak persona gets on the cluster. Both put the roles in `roles`
(`AI_INSIGHT_AUTH__ROLES_CLAIM=roles`). Locally, `present.sh operator` is refused
by the UI client's policy (deny case); for a purpose-deny case locally, use
`present.sh data_analyst` — it presents purpose `analytics` only (purposes
follow the role, like the Keycloak personas), so OPA answers 403 on the AI
path.

## Workflow

### Step 1 — human client, web UI (200 path)

1. Open `https://fap-iotai.facis.cloud/orce/aiInsight/` → Keycloak login as
   **demo-scientist**.
2. AI Assistant → *"Energy summary for the last 24 hours"*
   (`POST /api/v1/insights/energy-summary`).
3. Expected: the insight renders. The service verified the token, asked OPA
   (`facis.ai_insight.allow` + `facis.lakehouse.read`), and queried gold.

### Step 2 — REST data access via APISIX (CR point 1: "clients call APISIX")

```bash
KC=https://identity.facis.cloud/realms/facis
TOKEN=$(curl -s "$KC/protocol/openid-connect/token" -d grant_type=password \
  -d client_id=facis-ai-insight -d username=demo-scientist \
  -d "password=$DEMO_PASSWORD" | jq -r .access_token)
URL='https://fap-iotai.facis.cloud/lakehouse/data/dataset:facis:net-grid-hourly?from=2026-11-29T00:00:00Z&to=2026-11-30T00:00:00Z&expiresAt=...&agreementId=agreement-ui&roles=data_scientist&token=<HMAC from the DSP transfer>'

curl -si "$URL" | head -3                                   # 401: no token (openid-connect)
curl -si "$URL" -H "Authorization: Bearer $GARBAGE" | head -3  # 401: bad signature
curl -si "$URL" -H "Authorization: Bearer $TOKEN_OPERATOR" | head -3  # 403: facis.apisix denies (asset not readable by operator)
curl -s  "$URL" -H "Authorization: Bearer $TOKEN" | jq .    # 200: rows from gold.net_grid_hourly
for i in $(seq 1 12); do curl -s -o /dev/null -w '%{http_code} ' "$URL" -H "Authorization: Bearer $TOKEN"; done
# -> 200 x10 then 429 (limit-count at the gateway, NF-12)
```

The plugin chain on the route is exactly the CR order: authenticate
(`openid-connect`) → authorize (`opa`, package `facis.apisix` decoding the
APISIX-verified bearer token, mapping asset→table via
`vocabulary.lakehouse.assets`, combining `facis.lakehouse.read` +
`facis.lakehouse.row_filter`) → rate-limit (`limit-count`) → proxy to the DSP
data plane. Row level (TC-GOV-001): `facis.lakehouse.row_filter` returns a SQL
WHERE predicate taken **only** from the vocabulary (`lakehouse.row_filters`,
matched on the verified `roles`/`org_did`); the predicate is applied by the
data plane (the DSP data endpoint calls `facis.lakehouse.enforce` with the
roles bound into the signed URL and puts the predicate in its SQL WHERE),
never taken from the client. The shipped mapping gives `gold.net_grid_hourly`
two role-scoped date windows mirroring the two DSP-negotiated ODRL contracts
in `services/dsp-connector/orce/config/contracts.json`: `data_analyst` reads
H1 2026, `operator` reads from 2026-10-01; `facis.contract.enforce` composes
the contract's date window with the row filter and the role's column
allow-list (`lakehouse.column_policy`) for tokens carrying a `contract_type`
claim.

### Step 3 — API client through the ingress for AI insights (curl)

```bash
BODY='{"start_ts":"2026-11-29T00:00:00Z","end_ts":"2026-11-30T00:00:00Z"}'
curl -si -X POST https://fap-iotai.facis.cloud/api/v1/insights/energy-summary \
  -H 'Content-Type: application/json' -H 'x-agreement-id: agreement-ui' \
  -H 'x-asset-id: asset-ui' -d "$BODY" | head -3                          # 401
curl -s -X POST https://fap-iotai.facis.cloud/api/v1/insights/energy-summary \
  -H "Authorization: Bearer $TOKEN" -H 'x-agreement-id: agreement-ui' \
  -H 'x-asset-id: asset-ui' -H 'Content-Type: application/json' -d "$BODY" | jq '{insight_type, summary}'  # 200
```

### Step 4 — OPA deny on purpose (CR point 2)

Same call with the **demo-analyst** token (role `data_analyst`, purpose
`analytics`): **403** `Policy engine denied ai_insight: the ai_insight purpose
must be declared…` — the local role gate passes, the policy engine denies on
the purpose claim.

### Step 5 — table/column/row level (policy engine directly)

```bash
bash infrastructure/opa/check-fixtures.sh     # 35 fixtures, 0 failed
# APISIX adapter: 80 allow (analyst + known asset) / 81 deny (no token)
# table level:   72 allow operator→gold.streetlight_zone_hourly / 73 deny other gold table
# column level:  74 row_filter default / 75 consumer_load admin / fixtures 70 deny analyst bronze
# row level:     76 allow valid org_did (columns echoed) / 77 deny malformed org_did
```

Against the live engine:
```bash
curl -s -X POST http://policy-engine:8181/v1/data/facis/apisix/result -d '{"input":{"request":{"uri":"/lakehouse/data/dataset:facis:net-grid-hourly","method":"GET","headers":{"authorization":"Bearer <token>"}}}}'
curl -s -X POST http://policy-engine:8181/v1/data/facis/lakehouse/row_filter -d '{"input":{"roles":["data_analyst"],"org_did":"did:web:facis.city.example","layer":"gold","table":"net_grid_hourly"}}'
# -> {"result":{"allow":true,"reason":"…","predicate":"…"}}  (predicate from the vocabulary only)
```

### Step 6 — prompt-volume constraint (SRS §8.3, CR point 3)

- Gateway: 12 requests/min on `/lakehouse/data/*` → 200×10 then **429**
  (`limit-count`, `Retry-After`).
- AI path: 12 insight requests/min with the same token + agreement →
  200×10 then **429** (service-side limiter keyed by verified `sub|agreement`;
  a spoofed `x-agreement-id` cannot evade it). The LLM prompt is built from the
  bounded Trino fetch (1000 records max, perf profile `ai`).

### Step 7 — machine client with FapServiceCredential (CR point 1, machine)

Every service that uses the lakehouse has its own identity: a `FapServiceCredential`
issued by its organisation, bound to a key of its own in OpenBao. The service holds no
password, client secret or key (`services/service-identity/README.md`).

1. The pod logs in to OpenBao with its Kubernetes identity; its role allows signing with
   the service's own key and nothing else.
2. OpenBao signs a one-time presentation of the credential, addressed to the guard.
3. `POST /guard/service/token` checks the signature, the issuer, the expiry, the status
   list and the policy `facis.service`, then has Keycloak (realm `facis-wallet`) issue a
   token of five minutes for the service's account: `azp` = the service's DID,
   `aud` = `facis-lakehouse`, `lakehouse_user` = the name Trino's policy reads.
4. Trino checks that token against Keycloak's published keys (realm `facis-wallet`).
   Without Keycloak, the guard issues the token itself and Trino checks the guard's keys.

To show: a query answered with such a token; the same presentation sent again, a revoked
credential, and the credential without its key are each refused.

### Step 8 — decision log evidence (CR point 3)

```bash
# gateway audit events (FR-IAM-010: method/uri/status/latency, Authorization excluded)
kubectl logs -n orce deploy/facis-apisix --since=10m | grep apisix
# or the http-logger intake; plus the policy-engine decision log
# service decisions (credential-free, correlation id + bundle version)
kubectl logs -n orce deploy/orce --since=10m | grep -E 'ai_insight\.(decision|opa_decision)' | jq .
```

Each request leaves: one APISIX audit event, one `facis/apisix/result` (or
`facis/lakehouse/*`) decision at the policy engine, and — on the AI path —
`ai_insight.opa_decision` events with `correlationId`, allow/deny, `reason`,
`policyVersion`, `sub`; **no credential material** anywhere.

## CR mapping

| CR Flow D point | Demo step | Evidence |
|---|---|---|
| 1. clients call APISIX or Trino with the Keycloak token; machine via FapServiceCredential | Steps 2, 7 | APISIX 401/200, 403 via `facis.apisix`, token exchange at the guard |
| 2. OPA on role/org DID/purpose at table, column, row level | Steps 2, 4, 5 | `facis.apisix` (table), restricted tables (column), `row_filter` + org_did validation (row), purpose deny; fixtures 70–81 |
| 3. decisions logged; AI applies claims to prompt-volume + purpose | Steps 6, 8 | APISIX `http-logger` events, `ai_insight.opa_decision` with correlation id + policy version, 429 at gateway and at service |

## CR / SRS conformance (clause by clause)

Source: `CR/Specifications/Change Request FAP IoT & AI – Integration of FACIS
ICAM with OCM W-Stack and PCM-Cloud.pdf` and `IoT-AI FAP Specifications.pdf`.

| Clause | Text (abridged) | Where demonstrated |
|---|---|---|
| Flow D step 1 | "Clients call APISIX or Trino with the Keycloak token; machine clients use a token obtained with FapServiceCredential" | Step 2 (APISIX bearer), Step 7 (machine, token exchange at the guard) |
| Flow D step 2 | "OPA evaluates role, organisation DID and purpose claims at table, column and row level" | Step 2/5: `facis.apisix` → `facis.lakehouse.read` (table), `restricted_tables` (column), `row_filter` + `valid_did` (row), `facis.ai_insight.allow` (purpose) |
| Flow D step 3 / SRS §8.3 | "Every decision is logged; AI Processing applies the same claims to prompt-volume and purpose constraints" | Step 8 logs; Step 6 rate limits (per agreement) + bounded prompt volume (Trino fetch ≤ 1000 rows) + purpose allow-list |
| FR-IAM-009 | "OPA bundle MUST evaluate VC-derived claims for Trino (table/column/row), APISIX routes, … and AI purpose constraints — one policy source for all planes" | single bundle `infrastructure/opa/bundle` queried by APISIX (`facis.apisix`), the AI path (`facis.ai_insight` + `facis.lakehouse.read`) and the guard/DSP (`facis.login`, `facis.negotiation`, …) |
| FR-IAM-010 | "every OPA decision MUST emit structured JSON events with correlation IDs to the existing log stack" | Step 8: `ai_insight.opa_decision` events (correlationId, policyVersion, credential-free) + APISIX `http-logger` |
| TC-GOV-001 | "Row/column filtering matches role; denied without VC" | Step 2: 401 without a valid token at APISIX; 403 via `facis.apisix` without matching claims; fixtures 72–77, 80–81 replay row/column/role matching |
| FR-IAM-008 (machine identity) | "FapServiceCredential for machine clients; static long-lived secrets MUST NOT be used for lakehouse access" | Step 7: no password/secret on the data path, only the five-minute token the guard gives for a one-time presentation of the `FapServiceCredential` |
| SRS §8.3 | "limiting prompt data volume or restricting LLM usage to approved purposes; Policy Agent evaluates usage constraints when accessing data in the data lake; rate limits per agreement" | Step 6: `limit-count` at APISIX + per-`sub\|agreement` limiter at the service; prompt volume bounded by the paginated gold fetch; purpose checked by `facis.ai_insight.allow` before any LLM call |

## Local simulation (laptop demo, no Trino/LLM)

`services/ai-insight-service/orce/local/mock-insight-api.js` simulates the
ai-insight backend on `:8090` so the UI renders a real insight card locally.
Real: bearer verification against the guard's JWKS (jose), the OPA calls
(`facis.ai_insight.allow` + `facis.lakehouse.read`), the role/agreement/asset
gate, the per-`sub|agreement` rate limit, and the decision log events
(`ai_insight.auth` / `.decision` / `.opa_decision`, credential-free, correlation
id + policy version). Mocked: Trino rows and the LLM answer (canned per type).

```bash
# from the repo root, in three terminals:
services/guard/local/up.sh                                  # guard on http://localhost:8444
opa run --server --addr 127.0.0.1:8181 infrastructure/opa/bundle &
node services/ai-insight-service/orce/local/mock-insight-api.js &   # mock API on :8090

cd services/ai-insight-ui/ui/app
printf 'VITE_OIDC_ISSUER=http://localhost:8444/\nVITE_OIDC_CLIENT_ID=facis-ai-insight-ui\nVITE_OIDC_AUDIENCE=facis-ai-insight\n' > .env.local
npm run dev                                                 # UI on http://localhost:3000
```

Then: open `http://localhost:3000/orce/aiInsight/` → guard login page →
`services/guard/local/present.sh data_scientist` → ask a question in the AI
Assistant → the insight renders (summary + findings + recommendations card).

### Demo panel (visual, no browser wallet needed)

`http://localhost:8090/demo` is a self-contained panel that plays the whole
Flow D locally, step by step:

1. **Persona** — one click logs in via the real guard (OAuth2 + PKCE + stub
   presentation server-side) and mints a real short-lived token; the panel
   shows the verified claims (`roles`, `purpose`, `org_did`).
   `data_scientist` → allowed, `data_analyst` → 403 (no `ai_insight` purpose),
   `operator` → refused by the guard for this client.
2. **Workflow steps** — buttons fire the real API calls against the mock:
   insight → 200 with the insight card, no token → 401
   (`WWW-Authenticate: Bearer`), 12 requests → 429 + `Retry-After`
   (SRS §8.3 rate limit).
3. **Policy engine live** — direct OPA queries: `facis.ai_insight.allow`
   (purpose), `facis.lakehouse.read` on gold (allow) and on
   `silver.consumer_load` (deny — consumer identifiers), `facis.apisix/result`
   for the `/lakehouse/data/dataset:facis:net-grid-hourly` route (allow/deny +
   row predicate), `facis.lakehouse/row_filter` (row level: `data_analyst`
   gets the H1 2026 date window, `operator` the from-2026-10-01 window, any
   other role is denied), `facis.lakehouse/read` columns (role allow-list:
   analyst hides the price/cost columns, operator sees only `hour`/`net_grid_kw`),
   and `facis.contract/enforce` for the two ODRL contract types (profile
   verification + date window + columns).
3b. **Filtered data preview**: `POST /demo/data` (Bearer required) asks OPA
   `facis.lakehouse.enforce` with the token's verified claims, then applies
   the returned row predicate and column projection to the canned
   `gold.net_grid_hourly` rows and renders them as a table: `data_analyst`
   sees the 4 H1-2026 rows without the price/cost columns, `administrator` sees all 9
   rows with all columns (the unfiltered contrast), `data_scientist` gets
   403 (no row filter for that role). The predicate and column list shown
   are the ones OPA returned.
4. **Decision journal** — live poll of `/demo/events`: every
   `ai_insight.auth` / `.decision` / `.opa_decision` / `demo.data` event with
   correlationId and policyVersion, credential-free (Flow D step 3).

The panel is also scriptable: `POST /demo/login` `{role}` mints a token
(server-side guard login), `POST /demo/opa` `{query, input}` evaluates any OPA
path (optional `put: {path, value}` writes a document into the local OPA
in-memory store first: the shipped vocabulary already carries the
TC-GOV-001 row filters and column policy), `POST /demo/data` `{assetId}`
returns the profile-filtered rows, and `GET /demo/events` returns the
journal. Gotcha: (re)start the local OPA
*after* pulling the APISIX merge, otherwise `facis.apisix` and
`facis.lakehouse.row_filter` are missing from its store.

The same filtered preview exists in the real UI on :3000: with the mock
running on :8090, `cd services/ai-insight-ui/ui/app && npm run dev`, log in
via the guard, then open the sidebar entry **My Data**
(`/data-products/my-data`). The view POSTs the access token to
`/demo/data`; OPA answers with the row predicate (ODRL date window for the
role) and the column allow-list, and the view renders exactly those rows and
columns: `data_analyst` vs `administrator` show visibly different row
ranges and column sets of `gold.net_grid_hourly`.

#### Test scenario: filtered list in the UI (3 steps)

With the guard on :8444, OPA on :8181 (bundle including `facis.contract`),
the mock on :8090 and the UI on :3000 running:

1. **Login as `data_analyst`** in the UI, open **My Data**: the list shows
   exactly the 4 rows of `gold.net_grid_hourly` in the H1 2026 window, and
   the price/cost columns are absent (column allow-list of the ODRL contract
   `urn:facis:contract:net-grid-hourly:analytics-h1-2026`).
2. **Log out, login as `administrator`**, open **My Data** again: all 9
   rows and all 6 columns are shown, because the contract
   `urn:facis:contract:net-grid-hourly:admin-full-access` has no date bound.
   This is the unfiltered contrast that makes the row/column filter visible.
3. **Log out, login as `data_scientist`**, open **My Data**: HTTP 403 with
   "no row-level filter matches this caller's claims" (no ODRL contract for
   that role on this asset), while the AI insight endpoint still answers 200:
   the denial is specific to the filtered data list, not to insights.

API-level checks against the mock (token from the guard):
```bash
TOK=$(services/guard/local/e2e.sh --token data_scientist | tail -1)
curl -si -X POST http://localhost:8090/api/v1/insights/energy-summary \
  -H "Authorization: Bearer $TOK" -H 'Content-Type: application/json' \
  -H 'x-agreement-id: agreement-ui' -H 'x-asset-id: asset-ui' \
  -d '{"start_ts":"2026-11-29T00:00:00Z","end_ts":"2026-11-30T00:00:00Z"}'
# no token -> 401 ; role operator -> 403 ; 12 req/min -> 429 + Retry-After
# watch the mock's stdout: ai_insight.opa_decision events (allow/deny, reason,
# correlationId, policyVersion) — the Flow D evidence, locally.
```

## Operational notes

- The OPA gate fails closed everywhere: engine unreachable → APISIX 403/503 and
  the AI path answers 503, never allow. `AI_INSIGHT_POLICY__OPA_ENABLED=false`
  is for local dev only.
- The `/lakehouse` prefix is served by APISIX while the other paths stay on the
  ORCE pods (nginx longest-prefix match); TLS 1.3 at the edge, same wildcard
  cert (`facis-wild`).
- Tests: `npm run test:flows` in `services/ai-insight-service/orce` (117, incl.
  `opa-gate.spec.js`, `bootstrap.spec.js`); `opa test infrastructure/opa/bundle`
  (77) and `infrastructure/opa/check-fixtures.sh` (35).
- Local: no Trino/LLM on a laptop, so the 200 paths are validated on the
  cluster; locally you can replay the bundle (fixtures) and the flow tests, and
  run the guard chain via `services/guard/local/up.sh` + `e2e.sh --token …`.
