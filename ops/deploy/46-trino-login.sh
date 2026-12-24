#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 46-trino-login.sh: who can log in to Trino (FR-IAM-008).
#   on           accept the services' tokens of Keycloak (realm facis-wallet; JWT, audience facis-lakehouse) beside
#                the existing logins
#   policy       ask the policy engine for every query (TC-GOV-001, TC-AI-003): the user is the
#                claim lakehouse_user of the token. Trino's own web page keeps the login of realm
#                facis: clients outside the cluster (users test and admin, LAKEHOUSE_LEGACY) get
#                their tokens there with a password, and Trino takes one realm per login type.
#                They read what their dated entry in the policy says.
#                Before: 45 keycloak, 30-guard.sh install, 31-facis-wallet.sh. At the same time:
#                the clients (34, 36, 47, 48), which must send the same user name
#   policy-off   stop asking it: every client of Trino may do everything again. People lose their
#                lakehouse token first (31-facis-wallet.sh), and it waits until the last one expired
#   passwords-off  once those clients have moved: no password login, no token of realm facis;
#                Trino's web page asks for the wallet (realm facis-wallet, client facis-trino).
#   passwords-on   put it back
#   status
# Each change restarts the coordinator and the worker: a few minutes without queries.
. "$(dirname "$0")/lib.sh"
load_config
require_context
cr=(-n "${TRINO_NAMESPACE}" trinocluster "${TRINO_CLUSTER}")
show() { kubectl get "${cr[@]}" -o json | jq '{classes: [.spec.clusterConfig.authentication[].authenticationClass], config: (.spec.coordinators.configOverrides["config.properties"] | with_entries(select(.key | startswith("http-server.auth"))))}'; }
rollout() {
  sleep 15   # the operator writes the new settings first, but doesn't restart the pods for them
  kubectl -n "${TRINO_NAMESPACE}" rollout restart sts -l "app.kubernetes.io/instance=${TRINO_CLUSTER}"
  local s; for s in $(kubectl -n "${TRINO_NAMESPACE}" get sts -l "app.kubernetes.io/instance=${TRINO_CLUSTER}" -o name); do
    kubectl -n "${TRINO_NAMESPACE}" rollout status "${s}" --timeout=10m; done
}
# the login types, in the order Trino tries them; the operator writes the first two itself
types() {
  local realm="${KC_URL}/realms/${WALLET_REALM}"
  jq -n --arg t "$1" --arg j "${realm}/protocol/openid-connect/certs" --arg i "${realm}" '{
    "http-server.authentication.type": $t,
    "http-server.authentication.jwt.key-file": $j,
    "http-server.authentication.jwt.principal-field": "lakehouse_user",
    "http-server.authentication.jwt.required-issuer": $i,
    "http-server.authentication.jwt.required-audience": "facis-lakehouse"} | {spec: {coordinators: {configOverrides: {"config.properties": .}}}}'
}
policy() {
  local opa="${POLICY_ENGINE_URL}"
  jq -n --arg m "${opa}/v1/data/facis/trino/batchColumnMasks" '
    {"access-control.properties": {"opa.allow-permission-management-operations": "false", "opa.policy.batch-column-masking-uri": $m}} as $ac
    | {spec: {
        clusterConfig: {authorization: {opa: {configMapName: "facis-policy-engine", package: "facis.trino"}}},
        coordinators: {configOverrides: ($ac + {"config.properties": {"hide-inaccessible-columns": "true"}})},
        workers: {configOverrides: $ac}}}'
}
# the login class of Trino's web page and of the tokens its OAUTH2 type takes: facis | wallet
web() {
  jq -n --arg w "$1" --argjson pw "$2" '($w == "wallet") as $wallet | {spec: {
    clusterConfig: {authentication: ((if $pw then [{authenticationClass: "trino-password-auth"}] else [] end)
      + [if $wallet then {authenticationClass: "facis-wallet-trino", oidc: {clientCredentialsSecret: "facis-trino-oidc", extraScopes: []}}
         else {authenticationClass: "oidc", oidc: {clientCredentialsSecret: "oidc-credentials", extraScopes: []}} end])},
    coordinators: {configOverrides: {"config.properties": {
      "http-server.authentication.oauth2.principal-field": (if $wallet then "lakehouse_user" else null end),
      "http-server.authentication.oauth2.additional-audiences": (if $wallet then "facis-lakehouse" else null end),
      "http-server.authentication.oauth2.oidc.use-userinfo-endpoint": (if $wallet then "false" else null end)}}}}}'
}
policy_objects() {
  jq -n --arg n "${TRINO_NAMESPACE}" '{apiVersion: "v1", kind: "ConfigMap", metadata: {name: "facis-policy-engine", namespace: $n}, data: {OPA: "${POLICY_ENGINE_URL}/"}}' | kubectl apply -f -
  jq -n --arg h "${KC_URL#https://}" --arg r "/realms/${WALLET_REALM}" '{apiVersion: "authentication.stackable.tech/v1alpha1", kind: "AuthenticationClass", metadata: {name: "facis-wallet-trino"}, spec: {provider: {oidc: {
    hostname: $h, port: 443, rootPath: $r, principalClaim: "lakehouse_user", scopes: ["openid"], tls: {verification: {server: {caCert: {webPki: {}}}}}}}}}' | kubectl apply -f -
  local id; id="$(mktemp)"; printf facis-trino > "${id}"
  apply_secret "${TRINO_NAMESPACE}" facis-trino-oidc "clientId=${id}" "clientSecret=$(secret_file kc-client-facis-trino)"
}
patch() { # patch JSON: with a backup of the TrinoCluster first
  jq -c . <<<"$1"; [ "${APPLY}" = 1 ] || { log "nothing changed (add --apply)"; exit 0; }
  kubectl get "${cr[@]}" -o yaml > "${SITE}/backup/trinocluster-$(stamp).yaml"
  kubectl patch "${cr[@]}" --type=merge --patch "$1"
}
case "${1:-status}" in
  on) patch "$(types 'PASSWORD,OAUTH2,JWT')"; rollout ;;
  policy) [ "${APPLY}" != 1 ] || policy_objects
    patch "$(jq -s '.[0] * .[1] * .[2]' <(types 'PASSWORD,OAUTH2,JWT') <(policy) <(web facis true))"; rollout ;;
  policy-off)
    if [ "${APPLY}" = 1 ]; then
      LAKEHOUSE_PEOPLE=no "$(dirname "$0")/31-facis-wallet.sh" --apply   # not in ops/deploy yet: the step of realm ${WALLET_REALM}
      log "waiting 330 s for the last tokens of people to expire"; sleep 330
    fi
    patch '{"spec":{"clusterConfig":{"authorization":null}}}'; rollout ;;
  passwords-off) patch "$(jq -s '.[0] * .[1]' <(types 'OAUTH2,JWT') <(web wallet false))"; rollout ;;
  passwords-on) patch "$(jq -s '.[0] * .[1]' <(types 'PASSWORD,OAUTH2,JWT') <(web facis true))"; rollout ;;
  status) ;;
  *) die "usage: 46-trino-login.sh on|policy|policy-off|passwords-off|passwords-on|status [--apply]" ;;
esac
show
