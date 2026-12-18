<!-- SPDX-License-Identifier: Apache-2.0 -->
# `infrastructure/apisix/` — Apache APISIX REST data gateway (CR Flow D)

Adds the API gateway that the SRS names as the lakehouse's REST interface
(`IoT-AI FAP Specifications` §6.3.4: "Interface for REST protocol: API-Gateway
(Apache Apisix)") and that the Change Request wires into the ICAM flow:

- **Flow D step 1** — "Clients call APISIX or Trino with the token": the
  `openid-connect` plugin (bearer_only) authenticates every request; no valid
  token, no route (401). **Trusted issuer is a deploy-time setting** in the
  route manifest: a deploy-time value with **no default** — set it to the
  guard's public endpoint (PR #27 login provider, flat `roles` claim — see
  `docs/architecture/icam-target-architecture.md` §5) or to the Keycloak realm.
  The egress NetworkPolicy in `apisix.yaml` has a matching rule for the guard
  namespace (adjust namespace/port to the deployed issuer).
- **FR-IAM-009 (MUST)** — "OPA MUST evaluate VC-derived claims for … APISIX
  routes": the `opa` plugin asks the policy engine (`policy-engine:8181`) at
  `facis/apisix/result` (the plugin reads `allow` at the top of the path's
  result) on every request; deny → 403 (TC-GOV-001: "denied without VC").
  The plugin's input shape is `input.request.path` + `input.request.headers.authorization`.
- **Row/column filtering (TC-GOV-001)** — `facis.lakehouse.row_filter` returns
  a SQL WHERE predicate taken only from the bundle vocabulary
  (`lakehouse.row_filters`, matched against the caller's verified `roles` /
  `org_did` claims). The predicate is never taken from the client. The data
  plane re-enforces the same policy itself: `dsp-data-trino-fn` calls
  `facis.lakehouse.enforce` with the roles bound into the HMAC-signed URL and
  applies the returned predicate in its SQL WHERE and projects exactly the
  returned columns (SELECT list), so a non-empty predicate at the gateway is
  allowed and still never serves more than the policy grants. The
  role→rows mapping carries role-scoped date windows mirroring the two
  DSP-negotiated ODRL contracts (see `facis.contract`). Two filter entries
  matching the same caller are a contradictory configuration and deny with an
  explicit reason (no eval conflict error).
- **ODRL contract enforcement**: tokens carrying a `contract_type` claim
  (the `odrl:Agreement` @id finalized by the DSP negotiation) are decided by
  `facis.contract.enforce`: user profile verification against the contract's
  admitted roles, the contract's date window combined with the row filter,
  and the role's column allow-list, in one decision.
- **FR-IAM-010** — `http-logger` emits a structured JSON audit event per
  request to the log stack (log_format lists only method/uri/status/latency/route_id/remote_addr; the Authorization and Cookie headers are never logged).
- **NF-12 follow-up (deviation D-2)** — `limit-count` externalizes rate
  limiting at the gateway (10 req/min per client), keyed on the nginx variable
  `http_x_forwarded_for` (with the default `key_type: var`, the `$`-prefixed
  form would not resolve and APISIX would fall back to `remote_addr`, i.e. one
  bucket for everybody behind ingress-nginx). The per-agreement HMAC limiter
  stays at the DSP endpoint.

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
└── apisix.yaml   ConfigMap (config.yaml + apisix.yaml) + Deployment + Service + NetworkPolicy
                 (the OIDC client Secret is NOT here — created by the external secret store)
```

Applied out of band like the other `infrastructure/` resources:

```bash
kubectl apply -f infrastructure/apisix/apisix.yaml
kubectl apply -f infrastructure/ingress/facis-ingress-apisix.yaml
```

## Deploy-time checklist (not verifiable from the repo)

1. Create `Secret/facis-apisix-oidc` (OIDC client `facis-lakehouse-api`
   secret) via External Secrets Operator / OpenBao — NFR-ICAM-01. The Secret
   is deliberately NOT in `apisix.yaml`: re-applying the manifest would reset
   the real value (same external-store pattern as the helm charts, PR #30).
2. Create the OIDC client `facis-lakehouse-api` at the trusted issuer and set
   the route's `discovery` URL to that issuer's
   `/.well-known/openid-configuration` (deploy-time value, no default in the
   manifest); allow egress to it in the NetworkPolicy.
3. Pin `apache/apisix` by digest (wstack lock convention); APISIX >= 3.8 for
   the core `opa` plugin.
4. Install the log stack ([../logging](../logging/README.md)): `http-logger` sends
   the gateway's audit events to its intake, next to the `ai_insight.opa_decision`
   events. In another namespace than `logging`, change the URL and the egress rule.
5. The `opa` plugin (APISIX 3.13) sends `input.request.path` and
   `input.request.headers.authorization`, and reads `allow` at the top of the
   configured policy path — the manifest uses `facis/apisix/result`, which the
   `facis.apisix` package reads exactly.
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
- Tests: `opa test infrastructure/opa/bundle` (69 passing) +
  `infrastructure/opa/check-fixtures.sh` (32 fixtures).
