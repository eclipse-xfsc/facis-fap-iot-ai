<!-- SPDX-License-Identifier: Apache-2.0 -->
# REST API Reference

**Project:** FACIS FAP - IoT & AI Demonstrator  
**Service:** AI Insight Service  
**Base URL:** `http://localhost:8080`

---

## API Contract Source of Truth

The canonical API contract is maintained in:

- `docs/openapi.yaml`

Runtime documentation endpoints:

- `GET /openapi.json`
- `GET /docs`
- `GET /redoc`

## Main Endpoints

| Endpoint | Method | Purpose |
|---|---|---|
| `/api/v1/health` | GET | Service health status |
| `/api/v1/insights/anomaly-report` | POST | Net-grid anomaly insight generation |
| `/api/v1/insights/city-status` | POST | Smart-city event impact insight generation |
| `/api/v1/insights/energy-summary` | POST | Energy trend and forecast insight generation |
| `/api/v1/insights/latest` | GET | Latest per-type generated outputs |
| `/api/ai/outputs/{output_id}` | GET | Fetch persisted output by id |

## Governance and Access

Insight endpoints require a verified bearer token and are then governed by
policy and rate limiting. Roles come from the token's roles claim
(`AI_INSIGHT_AUTH__ROLES_CLAIM`: `roles` by default, where the guard's tokens
carry them; `realm_access.roles` for a Keycloak issuer), never from a header. At least one of the
required roles is needed.

Required headers (default names):

- `Authorization: Bearer <access token>` (verified JWT)
- `x-agreement-id` (request scope)
- `x-asset-id` (request scope)

Typical responses:

- `200` success
- `400` invalid time window
- `403` policy denied
- `422` validation error
- `429` rate limit exceeded
- `502` upstream processing/query failure

## Example Request

```bash
curl -X POST http://localhost:8080/api/v1/insights/energy-summary \
  -H "x-agreement-id: agreement-1" \
  -H "x-asset-id: asset-7" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "start_ts": "2026-03-01T00:00:00Z",
    "end_ts": "2026-03-02T00:00:00Z",
    "timezone": "UTC",
    "forecast_alpha": 0.6,
    "trend_epsilon": 0.02,
    "daily_overview_strategy": "strict_daily"
  }'
```

## Notes

- Request windows must satisfy `start_ts < end_ts`.
- `include_data=true` returns analytics context under `data`.
- On LLM failure or invalid output, the service can fall back to deterministic summaries.
