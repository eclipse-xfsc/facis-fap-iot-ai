# Demo scenario D — Lakehouse & AI access (Flow D)

End-to-end walkthrough of the CR test flow **D – Lakehouse and AI access**:

1. Clients call the API (ingress) or Trino with the Keycloak token; machine
   clients use a token obtained with a `FapServiceCredential`.
2. OPA evaluates role, organisation DID and purpose claims at table, column
   and row level.
3. Every decision is logged; AI Processing applies the same claims to
   prompt-volume and purpose constraints (SRS §8.3).

## Components involved

| CR element | Realized by | Where |
|---|---|---|
| Web client | AI Insight UI (Vue SPA, Keycloak `login-required`) | `services/ai-insight-ui/`, served at `/orce/aiInsight/` |
| API gateway | ingress-nginx on `fap-iotai.facis.cloud` (`/api/v1`, `/api/ai`) | `infrastructure/ingress/facis-ingress.yaml` |
| Token verification | UI dispatcher + ai-insight `aiinsight.auth` (JWKS, iss, aud, exp) | `services/ai-insight-ui/flows/tabs/0-Dispatcher.json`, `services/ai-insight-service/orce/flows/ai-insight-auth.json` |
| Policy engine | OPA serving `infrastructure/opa/bundle` (guard chart `policy-engine`, or `opa run --server --addr :8181`) | `services/guard/helm/facis-guard/templates/policy-engine.yaml` |
| Policy gate | `PolicyAndRateLimit` nodes call `facis.ai_insight.allow` then `facis.lakehouse.read` per gold table | `services/ai-insight-service/orce/flows/ai-insight-{energy-summary,anomaly-report,city-status}.json` |
| Lakehouse | Trino, catalog `iceberg`, schema `gold` | `infrastructure/lakehouse/`, `perf/trino/` |
| Machine identity | `GetTrinoToken` with `OIDC_GRANT=service_credential` (JWT bearer grant with the `FapServiceCredential`) | `flows/ai-insight-anomaly.json` (subflow `GetTrinoToken`), `schemas/credentials/FapServiceCredential.schema.json` |

## Prerequisites

1. **ORCE env (Flow D).** Apply the STEP 3b patch printed by
   `helm install ... facis-ai-insight-ui` (`templates/NOTES.txt`), i.e. set
   `AI_INSIGHT_AUTH__MODE=verified`, `__ISSUER`, `__JWKS_URL`, `__AUDIENCE`,
   `__ROLES_CLAIM=realm_access.roles`, `AI_INSIGHT_POLICY__ENABLED`,
   `__REQUIRED_ROLES` (OPA vocabulary), `__ALLOWED_AGREEMENT_IDS=["agreement-ui"]`,
   `__ALLOWED_ASSET_IDS=["asset-ui"]` (the UI proxy sends these),
   `__OPA_ENABLED=true`, `__OPA_URL=http://policy-engine:8181`,
   `__BUNDLE_VERSION`, `AI_INSIGHT_RATE_LIMIT__*`, plus the LLM
   (`AI_INSIGHT_LLM__*`) and Trino (`AI_INSIGHT_TRINO__*`) settings.
2. **Keycloak personas.** Run once (idempotent):
   ```bash
   KEYCLOAK_ADMIN_USER=admin KEYCLOAK_ADMIN_PASSWORD=... \
     bash infrastructure/keycloak/configure-demo-users.sh
   ```
3. **Policy engine up**, reachable from the ORCE pod at `AI_INSIGHT_POLICY__OPA_URL`.
4. **Gold data present**: simulation service publishing, silver/gold
   materializers run (`infrastructure/lakehouse/materialize_gold.py`),
   checked with `validate_lakehouse.py`.

### Demo personas

| User (password `$DEMO_PASSWORD`) | Realm role | purpose claim | org_did claim | Expected |
|---|---|---|---|---|
| `demo-scientist` | `data_scientist` | `ai_insight` | `did:web:facis.city.example` | 200 insight |
| `demo-analyst` | `data_analyst` | `analytics` | `did:web:facis.city.example` | 403 (OPA: purpose) |
| `demo-operator` | `operator` | `operations` | `did:web:facis.city.example` | 403 (OPA: no AI role) |

## Workflow

### Step 1 — human client, web UI (200 path)

1. Open `https://fap-iotai.facis.cloud/orce/aiInsight/` → Keycloak login as
   **demo-scientist**.
2. AI Assistant → ask e.g. *"Energy summary for the last 24 hours"*
   (maps to `POST /api/v1/insights/energy-summary`).
3. Expected: the insight renders (summary, key findings, recommendations).

Proves CR point 1 (browser → UI → proxy with the user's Bearer token →
ai-insight service) and the happy path of point 2.

### Step 2 — API client through the ingress (curl)

```bash
KC=https://identity.facis.cloud/realms/facis
TOKEN=$(curl -s "$KC/protocol/openid-connect/token" -d grant_type=password \
  -d client_id=facis-ai-insight -d username=demo-scientist \
  -d "password=$DEMO_PASSWORD" | jq -r .access_token)

# no token -> 401 + WWW-Authenticate
curl -si -X POST https://fap-iotai.facis.cloud/api/v1/insights/energy-summary \
  -H 'Content-Type: application/json' -H 'x-agreement-id: agreement-ui' \
  -H 'x-asset-id: asset-ui' -d '{"start_ts":"2026-11-29T00:00:00Z","end_ts":"2026-11-30T00:00:00Z"}' | head -3

# forged role header + valid token without the role -> 403 (header ignored, NF-6)
curl -si -X POST https://fap-iotai.facis.cloud/api/v1/insights/energy-summary \
  -H "Authorization: Bearer $TOKEN_NO_ROLE" -H 'x-user-roles: administrator' \
  -H 'x-agreement-id: agreement-ui' -H 'x-asset-id: asset-ui' -d "$BODY" | head -3

# valid token -> 200
curl -s -X POST https://fap-iotai.facis.cloud/api/v1/insights/energy-summary \
  -H "Authorization: Bearer $TOKEN" -H 'x-agreement-id: agreement-ui' \
  -H 'x-asset-id: asset-ui' -d '{"start_ts":"2026-11-29T00:00:00Z","end_ts":"2026-11-30T00:00:00Z"}' | jq '{insight_type, summary}'
```

### Step 3 — OPA deny on purpose (CR point 2)

Repeat Step 2 with the **demo-analyst** token (role `data_analyst`, purpose
`analytics`): expected **403** with
`Policy engine denied ai_insight: the ai_insight purpose must be declared…`.
The local role gate passes (`data_analyst` is an AI role); the *policy engine*
denies on the purpose claim — this is the OPA hop.

### Step 4 — table/column/row level (policy engine directly)

Replay the executable fixtures against the running policy engine (or locally):

```bash
bash infrastructure/opa/check-fixtures.sh          # 32 fixtures, 0 failed
# table level:   72 allow operator→gold.streetlight_zone_hourly / 73 deny other gold table
# column level:  74 deny silver.consumer_load (consumer identifiers) / 75 allow admin
# row level:     77 deny malformed org_did / 76 allow valid org_did (columns echoed)
```

Against the live engine:
```bash
curl -s -X POST http://policy-engine:8181/v1/data/facis/lakehouse/read \
  -d '{"input":{"roles":["operator"],"layer":"gold","table":"consumer_insights","columns":["c"],"org_did":"did:web:facis.city.example"}}'
# -> {"result":{"allow":false,"reason":"table gold.consumer_insights is not in the operator's gold subset"}}
```

Note: gold tables are fleet-aggregated (no per-row org column), so the
row-level claim is enforced at the policy layer (org_did must be a valid DID,
fixture 77) and travels in the OPA input of every lakehouse decision.

### Step 5 — prompt-volume constraint (SRS §8.3, CR point 3)

Fire 12 requests within a minute with the same token + agreement:

```bash
for i in $(seq 1 12); do curl -s -o /dev/null -w '%{http_code} ' -X POST \
  https://fap-iotai.facis.cloud/api/v1/insights/energy-summary \
  -H "Authorization: Bearer $TOKEN" -H 'x-agreement-id: agreement-ui' \
  -H 'x-asset-id: asset-ui' -d "$BODY"; done   # -> 200 x10 then 429 (Retry-After)
```

The bucket key is the **verified** `sub|agreement`, so a spoofed
`x-agreement-id` cannot evade it. Same for the AI path: the LLM prompt is built
from the bounded Trino fetch (1000 records max, perf profile `ai`).

### Step 6 — machine client with FapServiceCredential (CR point 1, machine)

```bash
# 1. the machine client holds a FapServiceCredential (jwt_vc_json), e.g. from
#    schemas/credentials/examples/service.valid.json, mounted as a secret:
#    AI_INSIGHT_TRINO__SERVICE_CREDENTIAL_JSON / OIDC_GRANT=service_credential
# 2. exchange it for a short-lived token (JWT bearer grant):
curl -s "$KC/protocol/openid-connect/token" \
  -d grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer \
  -d client_id=trino -d client_secret=$TRINO_CLIENT_SECRET \
  -d assertion=$JWT_VC | jq -r .access_token
# 3. call the API / Trino with that token, exactly like a human token
```

(The server side needs the JWT bearer grant enabled for the client; until then
the password-grant service account remains the default — F8 design option.)

### Step 7 — decision log evidence (CR point 3)

```bash
kubectl logs -n orce deploy/orce --since=10m | grep -E 'ai_insight\.(decision|opa_decision)' | jq .
```

Expected per request: one `ai_insight.decision` (local gate) and one
`ai_insight.opa_decision` per OPA query (`facis/ai_insight/allow`,
`facis/lakehouse/read`), each with `correlationId`, `result` allow/deny,
`reason` (the engine's), `policyVersion` (`AI_INSIGHT_POLICY__BUNDLE_VERSION`)
and `sub` — **no credential material** (no token, no assertion).

## CR mapping

| CR Flow D point | Demo step | Evidence |
|---|---|---|
| 1. clients call API/Trino with Keycloak token; machine via FapServiceCredential | Steps 1, 2, 6 | UI 200, curl 401/200, jwt-bearer exchange |
| 2. OPA on role/org DID/purpose at table, column, row level | Steps 3, 4 + per-request gate in the flows | 403 reasons from the engine; fixtures 70–77 |
| 3. decisions logged; AI applies claims to prompt-volume + purpose | Steps 5, 7 | 429 + Retry-After; `ai_insight.opa_decision` events with correlation id + policy version |

## Operational notes

- The OPA gate fails closed: engine unreachable → **503**, never allow.
  `AI_INSIGHT_POLICY__OPA_ENABLED=false` is for local dev only.
- Tests: `npm run test:flows` in `services/ai-insight-service/orce`
  (incl. `opa-gate.spec.js`, `trino-token-grant.spec.js`);
  `opa test infrastructure/opa/bundle` and `infrastructure/opa/check-fixtures.sh`
  for the bundle.
