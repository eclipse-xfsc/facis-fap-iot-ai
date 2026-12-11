<!-- SPDX-License-Identifier: Apache-2.0 -->
# Configuration Guide

## Layered Configuration Model

Configuration is resolved in this order (later entries override earlier entries):

1. `config/default.yaml`
2. `config/{FACIS_ENV}.yaml` (for example: `development`, `test`, `production`)
3. Environment variables prefixed with `AI_INSIGHT_` using `__` as nested separator

Example:

- `AI_INSIGHT_TRINO__HOST` -> `trino.host`
- `AI_INSIGHT_RATE_LIMIT__REQUESTS_PER_MINUTE` -> `rate_limit.requests_per_minute`

## Baseline Defaults

Important defaults from `config/default.yaml`:

| Key | Default |
|---|---|
| `http.host` | `0.0.0.0` |
| `http.port` | `8080` |
| `llm.model` | `meta-llama/Llama-3.3-70B-Instruct` |
| `trino.catalog` | `hive` |
| `trino.target_schema` | `gold` |
| `policy.enabled` | `true` |
| `rate_limit.enabled` | `true` |
| `rate_limit.requests_per_minute` | `10` |
| `trino.http_scheme` | `http` |
| `trino.verify` | `true` |
| `trino.request_timeout_seconds` | `120` |
| `cache.enabled` | `false` |
| `audit.enabled` | `true` |

> **Note on Trino port:** The default in `config/default.yaml` is `8080` (plain HTTP, for local
> dev). The Helm chart default is `8443` (HTTPS, for cluster deployments with Stackable Trino).
> Always set `AI_INSIGHT_TRINO__PORT` explicitly to match your Trino coordinator's actual port.

## Key Environment Variable Groups

### Runtime

- `FACIS_ENV`

### HTTP

- `AI_INSIGHT_HTTP__HOST`
- `AI_INSIGHT_HTTP__PORT`

### LLM Provider

- `AI_INSIGHT_LLM__API_KEY`
- `AI_INSIGHT_LLM__MODEL`
- `AI_INSIGHT_LLM__CHAT_COMPLETIONS_URL`
- `AI_INSIGHT_LLM__TIMEOUT_SECONDS`
- `AI_INSIGHT_LLM__MAX_RETRIES`
- `AI_INSIGHT_LLM__RETRY_BASE_DELAY_SECONDS`
- `AI_INSIGHT_LLM__RETRY_MAX_DELAY_SECONDS`
- `AI_INSIGHT_LLM__REQUIRE_HTTPS`

### Trino and OIDC

- `AI_INSIGHT_TRINO__HOST`
- `AI_INSIGHT_TRINO__PORT`
- `AI_INSIGHT_TRINO__USER`
- `AI_INSIGHT_TRINO__OIDC_TOKEN_URL`
- `AI_INSIGHT_TRINO__OIDC_CLIENT_ID`
- `AI_INSIGHT_TRINO__OIDC_CLIENT_SECRET`
- `AI_INSIGHT_TRINO__OIDC_USERNAME`
- `AI_INSIGHT_TRINO__OIDC_PASSWORD`
- `AI_INSIGHT_TRINO__OIDC_SCOPE`
- `AI_INSIGHT_TRINO__HTTP_SCHEME` — `http` (dev) or `https` (cluster)
- `AI_INSIGHT_TRINO__OIDC_VERIFY`
- `AI_INSIGHT_TRINO__VERIFY` — `true`, `false`, or path to CA cert (e.g. `/app/certs/trino-ca.crt`)
- `AI_INSIGHT_TRINO__REQUEST_TIMEOUT_SECONDS` — default `120`
- `AI_INSIGHT_TRINO__CATALOG`
- `AI_INSIGHT_TRINO__SCHEMA`
- `AI_INSIGHT_TRINO__TARGET_SCHEMA`
- `AI_INSIGHT_TRINO__TABLE_NET_GRID_HOURLY` — default `net_grid_hourly`
- `AI_INSIGHT_TRINO__TABLE_EVENT_IMPACT_DAILY` — default `event_impact_daily`
- `AI_INSIGHT_TRINO__TABLE_STREETLIGHT_ZONE_HOURLY` — default `streetlight_zone_hourly`
- `AI_INSIGHT_TRINO__TABLE_WEATHER_HOURLY` — default `weather_hourly`
- `AI_INSIGHT_TRINO__TABLE_ENERGY_COST_DAILY` — default `energy_cost_daily`
- `AI_INSIGHT_TRINO__TABLE_PV_SELF_CONSUMPTION_DAILY` — default `pv_self_consumption_daily`

### Policy and Rate Limiting

- `AI_INSIGHT_AUTH__ISSUER`, `AI_INSIGHT_AUTH__JWKS_URL` — required: the token issuer and its JWKS (the guard: `<publicUrl>/` and `<publicUrl>/.well-known/jwks.json`)
- `AI_INSIGHT_AUTH__ROLES_CLAIM` — dot path of the roles claim in the verified token; default `roles` (the guard's tokens), `realm_access.roles` for a Keycloak issuer

- `AI_INSIGHT_POLICY__ENABLED`
- `AI_INSIGHT_POLICY__AGREEMENT_HEADER`
- `AI_INSIGHT_POLICY__ASSET_HEADER`
- `AI_INSIGHT_POLICY__REQUIRED_ROLES` — at least one is required; default `administrator`, `data_scientist`, `data_analyst`
- `AI_INSIGHT_POLICY__ALLOWED_AGREEMENT_IDS`
- `AI_INSIGHT_POLICY__ALLOWED_ASSET_IDS`
- `AI_INSIGHT_RATE_LIMIT__ENABLED`
- `AI_INSIGHT_RATE_LIMIT__REQUESTS_PER_MINUTE`

> **`GET /api/data/{asset_id}` derives its access context from the signed URL, not
> headers.** This route (mounted at the literal `/api/data` prefix -- it's what
> dsp-connector signs for, replacing the old un-matching `/api/v1/dsp/pull` stub)
> verifies the HMAC `token` query parameter, then enforces `PolicyEnforcer` using
> the `agreementId`/`roles` query params bound into that same signature -- never
> from `x-agreement-id`/`x-asset-id` headers. Roles are never
> read from a header: `AI_INSIGHT_POLICY__ROLE_HEADER` was removed with the
> header-trust mode, and identity (roles, subject) comes exclusively from the
> cryptographically verified JWT (`AI_INSIGHT_AUTH__MODE=verified`). The
> `x-agreement-id`/`x-asset-id` headers remain as request scope on the insight
> endpoints only.

### Cache and Audit

- `AI_INSIGHT_CACHE__ENABLED`
- `AI_INSIGHT_CACHE__BACKEND`
- `AI_INSIGHT_CACHE__REDIS_URL`
- `AI_INSIGHT_CACHE__TTL_SECONDS`
- `AI_INSIGHT_CACHE__KEY_PREFIX`
- `AI_INSIGHT_AUDIT__ENABLED`
- `AI_INSIGHT_AUDIT__LOGGER_NAME`

## Secure Configuration Recommendations

- Keep OIDC client secret, user credentials, and API keys in secret stores.
- Use HTTPS endpoints for LLM provider URLs and Trino in non-local environments.
- Keep policy and rate-limiting enabled outside local debugging.
- Disable audit prompt/response logging where policy requires reduced data retention.

## Reference Files

- `config/default.yaml`
- `config/development.yaml`
- `config/test.yaml`
- `config/production.yaml`
- `.env.example`
