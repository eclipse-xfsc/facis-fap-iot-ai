<!-- SPDX-License-Identifier: Apache-2.0 -->
# Verified-Token Authorization (NF-6)

Closure of QA follow-up **NF-6** ("the policy layer reads agreement ID, asset
ID and roles from client-supplied request headers"): identity now derives
exclusively from a **cryptographically verified Keycloak access token**.
Client-supplied `x-user-roles` headers are never consulted.

## Model

```
caller ── Authorization: Bearer <JWT> ──▶ ai-insight endpoint (ORCE)
                                             │ link call
                                             ▼
                                   ai-insight-auth (shared verifier)
                                   • Bearer extract, issuer check
                                   • JWKS fetch (Keycloak /certs, cached)
                                   • jose.jwtVerify: signature, exp, iss
                                   • identity = { sub, roles: <roles claim> }  
                                             │
                                             ▼
                                   PolicyAndRateLimit
                                   • roles ← verified identity (never headers)
                                   • agreement/asset = request scope (headers),
                                     checked against allow-lists
                                   • rate limit keyed by sub|agreement
```

- **401 + `WWW-Authenticate: Bearer`** — missing, malformed, expired, wrong
  issuer, or wrongly signed token (authentication). Expired tokens return
  **401**, per QA requirement-set item on test 7.
- **403** — verified caller with none of the required roles (default
  `administrator`, `data_scientist`, `data_analyst`), or agreement/asset outside the allow-lists (authorization).
- **429 + `Retry-After`** — per-subject-per-agreement window exceeded. The
  bucket key is the **verified `sub`**, so a spoofed `x-agreement-id` can no
  longer evade or pollute another caller's window.
- **503** — JWKS endpoint unreachable (fail closed; requests are never
  admitted unverified).

Guarded endpoints: the three insight POSTs, plus `GET /api/v1/insights/latest`
and `GET /api/ai/outputs/{output_id}` (previously unauthenticated).

## Configuration (ORCE pod env)

| Env var | Default | Purpose |
|---|---|---|
| `AI_INSIGHT_AUTH__MODE` | `verified` | the only mode: `off` (the former header-trust mode) fails closed: every call answers 503 until it's removed |
| `AI_INSIGHT_AUTH__ISSUER` | **required** | Expected `iss`: the guard's `<publicUrl>/` (or another issuer, such as a Keycloak realm URL) |
| `AI_INSIGHT_AUTH__JWKS_URL` | **required** | Key material: the guard's `<publicUrl>/.well-known/jwks.json` (a Keycloak realm's is `<realm URL>/protocol/openid-connect/certs`). Without the issuer or the JWKS URL every call answers 503 |
| `AI_INSIGHT_AUTH__AUDIENCE` | **required** | `aud` check: a token the issuer minted for another application is refused. Set it to the AI Insight audience (`facis-ai-insight` with the guard; with a Keycloak issuer, through an audience mapper). Without it every call answers 503 |
| `AI_INSIGHT_AUTH__ALLOW_ANY_AUDIENCE` | `false` | Local development only: `true` lets `AI_INSIGHT_AUTH__AUDIENCE` be unset |
| `AI_INSIGHT_AUTH__JWKS_TTL_SECONDS` | `300` | JWKS cache TTL |
| `AI_INSIGHT_AUTH__JWKS_REFETCH_MIN_SECONDS` | `30` | After a key rotation, an unknown `kid` forces one JWKS refetch, at most one per this delay: a valid token is refused at most that long (default 30 s) instead of the whole TTL. A flood of unknown kids still cannot force a refetch per request |
| `AI_INSIGHT_AUTH__ROLES_CLAIM` | `roles` | Dot path of the roles claim in the verified token: `roles` for the tokens of the realm `facis-wallet` and of the guard; `realm_access.roles` for another Keycloak realm || `AI_INSIGHT_POLICY__REQUIRED_ROLES` | `["administrator","data_scientist","data_analyst"]` | At least one of these roles is required (the AI Insight roles of the credential schemas) |

Deploy prerequisite: legitimate consumers (dashboards, service accounts) must
present a token of the configured issuer whose roles claim includes one of the
required roles — with Keycloak, assign the realm role to the relevant
clients/service accounts; with the guard, the role comes from the role credential. The old `x-user-roles` header is ignored; the
`x-agreement-id` / `x-asset-id` headers remain as **request scope** only.

**Upgrading from the Keycloak defaults.** Until this change the issuer and the JWKS URL defaulted to the Keycloak realm (`FACIS_KEYCLOAK_URL` and its `/protocol/openid-connect/certs`), the roles claim to `realm_access.roles` and the required role to `ai_insight_consumer`. Before deploying, set `AI_INSIGHT_AUTH__ISSUER` and `AI_INSIGHT_AUTH__JWKS_URL`: with the guard, its issuer and JWKS (and keep the default roles claim); to stay on a Keycloak realm for now, its URL and certs, plus `AI_INSIGHT_AUTH__ROLES_CLAIM=realm_access.roles`.

**Upgrading from the former default role.** Until this change the default required role was `ai_insight_consumer`, a realm role. Before deploying, give the users and service accounts one of `administrator`, `data_scientist` or `data_analyst` at the token issuer (with Keycloak: create the realm roles and assign them), or keep the former behaviour for now with `AI_INSIGHT_POLICY__REQUIRED_ROLES='["ai_insight_consumer"]'` on the ORCE pod. Otherwise every insight request answers 403.

**Upgrading from the header-trust mode.** Earlier releases told operators to set `AI_INSIGHT_AUTH__MODE=off` in `facis-ai-insight-secrets`. Remove that key (or set `verified`) before deploying: the mode no longer exists and every call answers 503 until it is gone. Set `AI_INSIGHT_AUTH__AUDIENCE` too: it is now required.

## Events

One `ai_insight.auth` event per call (`authenticated` or `rejected`, every early exit included), then one
`ai_insight.decision` event from the endpoint's gate (`allowed` or `denied`), with the same
`correlationId` (the `X-Correlation-Id` response header). Never the token.

## Interim authorization rule

The service decides on the token's roles only. The policy engine's `facis/ai_insight/allow`, which also
looks at `org_did` and `purpose`, is not called yet: a `data_analyst` whose purposes don't include
`ai_insight` is let through here, while that policy would deny it. Calling the policy engine is
deferred to the change that wires it into the IoT & AI services.

## Live-session evidence (QA tests 14 / 15 / 29)

```bash
BASE=https://<orce-host>
BODY='{"start_ts":"2026-07-01T00:00:00Z","end_ts":"2026-07-02T00:00:00Z"}'

# 1. Header-injection attempt (test 29, NF-6 demonstration):
#    forged roles, no token -> 401 + WWW-Authenticate, no data returned.
curl -si -X POST "$BASE/api/v1/insights/anomaly-report" \
  -H 'Content-Type: application/json' \
  -H 'x-agreement-id: agreement-1' -H 'x-asset-id: asset-7' \
  -H 'x-user-roles: administrator' \
  -d "$BODY" | head -5

# 2. Header injection WITH a valid token lacking the role -> 403
#    (proves the forged header is ignored even for authenticated callers).
TOKEN_NOROLE=$(curl -s "$KC/protocol/openid-connect/token" -d 'grant_type=password' \
  -d "client_id=$CID" -d "client_secret=$CSEC" -d "username=$USER_NO_ROLE" \
  -d "password=$PASS" | jq -r .access_token)
curl -si -X POST "$BASE/api/v1/insights/anomaly-report" \
  -H "Authorization: Bearer $TOKEN_NOROLE" \
  -H 'Content-Type: application/json' \
  -H 'x-agreement-id: agreement-1' -H 'x-asset-id: asset-7' \
  -H 'x-user-roles: data_analyst' \
  -d "$BODY" | head -5

# 3. Authorized retrieval (tests 14/15): token whose roles claim includes
#    one of the required roles -> 200 with insight data.
curl -si -X POST "$BASE/api/v1/insights/anomaly-report" \
  -H "Authorization: Bearer $TOKEN_CONSUMER" \
  -H 'Content-Type: application/json' \
  -H 'x-agreement-id: agreement-1' -H 'x-asset-id: asset-7' \
  -d "$BODY" | head -5

# 4. Expired token -> 401 token_expired (test 7 semantics).
curl -si "$BASE/api/v1/insights/latest" -H "Authorization: Bearer $EXPIRED" | head -5

# 5. Previously-open GET endpoints now refuse anonymous access.
curl -si "$BASE/api/v1/insights/latest" | head -3
curl -si "$BASE/api/ai/outputs/some-id" | head -3
```

## CI evidence

`services/ai-insight-service/orce/tests/flows/auth.spec.js` (token
verification with real RS256-signed JWTs: valid, expired, forged signature,
wrong issuer, unknown kid, malformed) and `policy-rate-limit.spec.js`
(header-injection rejection, 401 pass-through, allow-lists, subject-keyed
rate limiting). Flow-JSON guards pin the wiring: every data endpoint calls
the shared verifier, and the policy nodes read roles only from
`msg.identity`.

Run: `npm run test:flows` in `services/ai-insight-service/orce`.
