# `infrastructure/apisix/` — Apache APISIX REST data gateway (CR Flow D)

Adds the API gateway that the SRS names as the lakehouse's REST interface
(`IoT-AI FAP Specifications` §6.3.4: "Interface for REST protocol: API-Gateway
(Apache Apisix)") and that the Change Request wires into the ICAM flow:

- **Flow D step 1** — "Clients call APISIX or Trino with the Keycloak token":
  the `openid-connect` plugin (bearer_only, Keycloak discovery) authenticates
  every request; no valid token, no route (401).
- **FR-IAM-009 (MUST)** — "OPA MUST evaluate VC-derived claims for … APISIX
  routes": the `opa` plugin asks the policy engine (`policy-engine:8181`,
  package `facis.apisix`) on every request; deny → 403 (TC-GOV-001: "denied
  without VC").
- **Row/column filtering (TC-GOV-001)** — `facis.lakehouse.row_filter` returns
  a SQL WHERE predicate taken only from the bundle vocabulary
  (`lakehouse.row_filters`, matched against the caller's verified `roles` /
  `org_did` claims). The predicate is applied by the data plane, never taken
  from the client. The role→rows mapping itself is pending the Principal's
  answer to the open CR question.
- **FR-IAM-010** — `http-logger` emits a structured JSON audit event per
  request to the log stack (Authorization/Cookie headers excluded).
- **NF-12 follow-up (deviation D-2)** — `limit-count` externalizes rate
  limiting at the gateway (10 req/min per client); the per-agreement HMAC
  limiter stays at the DSP endpoint.

## Request path

```
client --Bearer <Keycloak token>--> https://fap-iotai.facis.cloud/lakehouse/data/<assetId>?<HMAC params>
  -> ingress-nginx (TLS 1.3, infrastructure/ingress/facis-ingress-apisix.yaml)
  -> facis-apisix:9080  [openid-connect 401? -> opa/403? -> limit-count 429?]
  -> proxy-rewrite  /lakehouse/data/<assetId> -> /api/data/<assetId>
  -> facis-dsp-connector-orce:1880  (HMAC-signed URL verification + Trino gold read)
```

## Files

```
infrastructure/apisix/
├── README.md     (this file)
└── apisix.yaml   Secret + ConfigMap (config.yaml + apisix.yaml) + Deployment + Service + NetworkPolicy
```

Applied out of band like the other `infrastructure/` resources:

```bash
kubectl apply -f infrastructure/apisix/apisix.yaml
kubectl apply -f infrastructure/ingress/facis-ingress-apisix.yaml
```

## Deploy-time checklist (not verifiable from the repo)

1. Populate `Secret/facis-apisix-oidc` (Keycloak client `facis-lakehouse-api`
   secret) via External Secrets Operator / OpenBao — NFR-ICAM-01. The
   committed value is a placeholder.
2. Create the Keycloak client `facis-lakehouse-api` (public client, bearer-only
   is fine since tokens come from Keycloak itself; enable introspection if the
   discovery metadata requires it for `bearer_only`).
3. Pin `apache/apisix` by digest (wstack lock convention); APISIX >= 3.8 for
   the core `opa` plugin.
4. Point `http-logger` at the real log-stack intake (`facis-log-intake` is a
   placeholder) and add the gateway's audit events to the same pipeline as
   the `ai_insight.opa_decision` events.
5. Confirm the `opa` plugin's input shape against the deployed APISIX version
   (expects `input.request.headers.authorization`, `input.request.uri`) — the
   `facis.apisix` package reads exactly those.
6. `policy-engine:8181` must resolve to the guard chart's policy engine (same
   convention as `AI_INSIGHT_POLICY__OPA_URL=http://policy-engine:8181`).
7. Include the new `/lakehouse` endpoint in the TLS 1.3 evidence scan
   (`infrastructure/tls/`).

## Policy bundle changes (this branch)

- `facis.lakehouse.row_filter` — row-level decision + vocabulary predicate.
- `facis.apisix` — adapter for the APISIX `opa` plugin (decodes the
  APISIX-verified bearer token, maps asset→table via `lakehouse.assets`,
  combines `read` + `row_filter`).
- Vocabulary: `lakehouse.row_filters` (empty by default = table-level access
  only) and `lakehouse.assets` (mirrors the DSP catalogue overlay).
- Tests: `opa test infrastructure/opa/bundle` (74 passing) +
  `infrastructure/opa/check-fixtures.sh` (33 fixtures).
