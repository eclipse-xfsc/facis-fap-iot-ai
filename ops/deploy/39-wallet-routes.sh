#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 39-wallet-routes.sh: what a wallet needs on the hosts of the tenants that issue role
# credentials (${ORG_A_TENANT}, ${ORG_B_TENANT}), beyond the tenant chart's own routes. Per tenant:
#   POST /api/credential                          -> issuance service (the address the repository's issuer
#        tooling registers; the chart's own is /api/issuance/credential)
#   GET  /api/schema/<type>                       -> issuer-<tenant>: the credential type (was 404)
#   GET  /.well-known/openid-credential-issuer, GET /.well-known/oauth-authorization-server,
#   POST /api/auth/token                          -> issuer-<tenant>: the W-Stack's answers,
#        completed for wallets that validate them (issuer.js, strict*)
# and the network policy letting the gateway reach issuer-<tenant>, for these routes only: the
# offer API stays closed (not routed, and it needs the API token).
# And on ${TENANT_HOST}, whose verifier serves the wallet logins:
#   GET  /api/verifier/presentation/proof/...     -> issuer-${TENANT}: the verifier's signed login
#        request, completed with the client_metadata OpenID4VP requires (walt.id refuses it
#        without) and signed again with the same key by the W-Stack's signer (requestObject)
#   GET  /api/schema/<type>                       -> issuer-${TENANT}
# The header matches make these rules win over the tenant's own, which have the same path and method. --delete removes everything.
#
#   39-wallet-routes.sh [--apply|--delete]

. "$(dirname "$0")/lib.sh"
load_config
require_context
NS="${WSTACK_NAMESPACE}"
OUT="${SITE}/out/wallet-routes"; install -d -m 700 "${OUT}"

for pair in "${ORG_A_TENANT}=${ORG_A_HOST}" "${ORG_B_TENANT}=${ORG_B_HOST}"; do
  t="${pair%%=*}"; h="${pair#*=}"
  step "wallet routes of ${h}"
  if [ "${1:-}" = --delete ]; then
    kubectl -n "${NS}" delete httproute,networkpolicy "${t}-wallet" --ignore-not-found; continue
  fi
  kubectl -n "${NS}" get httproute "${t}-ocm-issuer" -o json | jq --arg t "${t}" --arg h "${h}" --arg ns "${NS}" '
    .spec.parentRefs as $parent
    | [.spec.rules[0].filters[] | select(.type == "RequestHeaderModifier")][0] as $headers
    | def rule(method; type; path; rewrite; svc; $strict):
       
        {matches: [{method: method, path: {type: type, value: path}} + (if $strict == null then {} else {headers: [{type: "RegularExpression"} + $strict]} end)],
         filters: ((if rewrite == null then [] else [{type: "URLRewrite", urlRewrite: {path: {type: "ReplaceFullPath", replaceFullPath: rewrite}}}] end) + [$headers]),
         backendRefs: [{name: svc, port: 8080}]};
    {apiVersion: "v1", kind: "List", items: [
      {apiVersion: "gateway.networking.k8s.io/v1", kind: "HTTPRoute",
       metadata: {name: "\($t)-wallet", namespace: $ns, labels: {"app.kubernetes.io/part-of": "fap-issuers"}},
       spec: {parentRefs: $parent, hostnames: [$h], rules: [
         rule("POST"; "Exact"; "/api/credential"; "/v1/tenants/\($t)/credential"; "issuance-service"; null),
         rule("GET"; "PathPrefix"; "/api/schema/"; null; "issuer-\($t)"; null),
         rule("GET"; "Exact"; "/.well-known/openid-credential-issuer"; "/wallet/issuer-metadata"; "issuer-\($t)"; {name: "accept", value: ".+"}),
         rule("GET"; "Exact"; "/.well-known/oauth-authorization-server"; "/wallet/oauth-metadata"; "issuer-\($t)"; {name: "accept", value: ".+"}),
         rule("POST"; "Exact"; "/api/auth/token"; "/wallet/token"; "issuer-\($t)"; {name: "content-type", value: "application/x-www-form-urlencoded.*"})]}},
      {apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy",
       metadata: {name: "\($t)-wallet", namespace: $ns, labels: {"app.kubernetes.io/part-of": "fap-issuers"}},
       spec: {podSelector: {matchLabels: {"app.kubernetes.io/name": "issuer-\($t)"}}, policyTypes: ["Ingress"],
         ingress: [{from: [{namespaceSelector: {matchLabels: {"kubernetes.io/metadata.name": "infrastructure"}},
                            podSelector: {matchLabels: {"app.kubernetes.io/component": "proxy", "app.kubernetes.io/name": "envoy"}}}],
                    ports: [{protocol: "TCP", port: 8080}]}]}}]}' > "${OUT}/${t}.json"
  if [ "${APPLY}" = 1 ]; then kubectl apply --server-side --force-conflicts --field-manager=facis-deploy -f "${OUT}/${t}.json"
  else kubectl apply --server-side --force-conflicts --dry-run=server --field-manager=facis-deploy -f "${OUT}/${t}.json"; fi
done

t="${TENANT}"; h="${TENANT_HOST}"
step "login request of ${h}"
if [ "${1:-}" = --delete ]; then kubectl -n "${NS}" delete httproute,networkpolicy "${t}-wallet" --ignore-not-found; exit 0; fi
kubectl -n "${NS}" get httproute "${t}-ocm-verifier" -o json | jq --arg t "${t}" --arg h "${h}" --arg ns "${NS}" '
  .spec.parentRefs as $parent
  | [.spec.rules[0].filters[] | select(.type == "RequestHeaderModifier")][0] as $headers
  | [{name: "issuer-\($t)", port: 8080}] as $issuer
  | {apiVersion: "v1", kind: "List", items: [
    {apiVersion: "gateway.networking.k8s.io/v1", kind: "HTTPRoute",
     metadata: {name: "\($t)-wallet", namespace: $ns, labels: {"app.kubernetes.io/part-of": "fap-issuers"}},
     spec: {parentRefs: $parent, hostnames: [$h], rules: [
       {matches: [{method: "GET", path: {type: "PathPrefix", value: "/api/verifier/presentation/proof/"},
                   headers: [{type: "RegularExpression", name: "accept", value: ".+"}]}],
        filters: [{type: "URLRewrite", urlRewrite: {path: {type: "ReplacePrefixMatch", replacePrefixMatch: "/wallet/request/"}}}, $headers],
        backendRefs: $issuer},
       {matches: [{method: "GET", path: {type: "PathPrefix", value: "/api/schema/"}}], filters: [$headers], backendRefs: $issuer}]}},
    {apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy",
     metadata: {name: "\($t)-wallet", namespace: $ns, labels: {"app.kubernetes.io/part-of": "fap-issuers"}},
     spec: {podSelector: {matchLabels: {"app.kubernetes.io/name": "issuer-\($t)"}}, policyTypes: ["Ingress"],
       ingress: [{from: [{namespaceSelector: {matchLabels: {"kubernetes.io/metadata.name": "infrastructure"}},
                          podSelector: {matchLabels: {"app.kubernetes.io/component": "proxy", "app.kubernetes.io/name": "envoy"}}}],
                  ports: [{protocol: "TCP", port: 8080}]}]}}]}' > "${OUT}/${t}.json"
if [ "${APPLY}" = 1 ]; then kubectl apply --server-side --force-conflicts --field-manager=facis-deploy -f "${OUT}/${t}.json"
else kubectl apply --server-side --force-conflicts --dry-run=server --field-manager=facis-deploy -f "${OUT}/${t}.json"; fi
