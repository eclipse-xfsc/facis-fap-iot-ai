#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 41-logs.sh: the audit log stack (infrastructure/logging: Loki, Grafana, collector) in
# namespace ${LOGS_NAMESPACE}, at https://${LOGS_HOST} (TLS by cert-manager, CERT_ISSUER).
#   1. realm facis on the existing Keycloak: confidential client facis-logs with its role
#      `viewer`, given to the test account qa-credential-admin. Only adds objects;
#   2. the chart. Local account: admin, password in secrets/logs-grafana-admin-password.
# The gateway sends its events there once 37-apisix.sh has applied a manifest that names it.
#
#   41-logs.sh [--apply]

. "$(dirname "$0")/lib.sh"
load_config
require_context

NS="${LOGS_NAMESPACE:-logging}"
LOGS_HOST="${LOGS_HOST:-logs.${ZONE}}"
CHART="${FAP_DIR}/infrastructure/logging/chart"; need_file "${CHART}/Chart.yaml"
OUT="${SITE}/out/logs"; install -d -m 700 "${OUT}"
PW="${SITE}/secrets/kc-admin-password"; need_file "${PW}"
AP="$(secret_file logs-grafana-admin-password)"; CS="$(secret_file logs-oidc-client-secret)"
REALM="${STAFF_REALM:-facis}"; CLIENT=facis-logs; VIEWER="${LOGS_VIEWER:-qa-credential-admin}"

step "realm ${REALM}: client ${CLIENT}, role viewer, account ${VIEWER}"
if [ "${APPLY}" = 1 ]; then
  T="$(curl -fsS -d grant_type=password -d client_id=admin-cli --data-urlencode "username=${KC_ADMIN_USER}" \
    --data-urlencode "password@${PW}" "${KC_URL}/realms/master/protocol/openid-connect/token" | jq -r .access_token)"
  [ -n "${T}" ] && [ "${T}" != null ] || die "no admin token from ${KC_URL}"
  A="${KC_URL}/admin/realms/${REALM}"
  kc() { curl -fsS -H @<(printf 'Authorization: Bearer %s\n' "${T}") -H 'Content-Type: application/json' "$@"; }
  cid() { kc "${A}/clients?clientId=${CLIENT}" | jq -r '.[0].id // empty'; }
  if [ -z "$(cid)" ]; then
    jq -n --rawfile s "${CS}" --arg c "${CLIENT}" --arg u "https://${LOGS_HOST}" '{clientId: $c, name: "Audit logs", protocol: "openid-connect",
      enabled: true, publicClient: false, secret: ($s | rtrimstr("\n")), standardFlowEnabled: true, directAccessGrantsEnabled: false,
      serviceAccountsEnabled: false, fullScopeAllowed: false, rootUrl: $u, redirectUris: [$u + "/login/generic_oauth"], webOrigins: [],
      attributes: {"pkce.code.challenge.method": "S256"},
      protocolMappers: [{name: "client roles", protocol: "openid-connect", protocolMapper: "oidc-usermodel-client-role-mapper",
        config: {"usermodel.clientRoleMapping.clientId": $c, "claim.name": "resource_access.${client_id}.roles", "jsonType.label": "String",
                 multivalued: "true", "id.token.claim": "true", "access.token.claim": "true", "userinfo.token.claim": "true"}}]}' \
      | kc -X POST "${A}/clients" --data-binary @- && ok "client created"
  else ok "client exists"; fi
  ID="$(cid)"
  kc "${A}/clients/${ID}/roles/viewer" >/dev/null 2>&1 || { kc -X POST "${A}/clients/${ID}/roles" -d '{"name":"viewer","description":"Reads the audit logs"}'; ok "role viewer created"; }
  U="$(kc "${A}/users?exact=true&username=${VIEWER}" | jq -r '.[0].id // empty')"
  if [ -n "${U}" ]; then
    kc "${A}/clients/${ID}/roles/viewer" | jq '[.]' | kc -X POST "${A}/users/${U}/role-mappings/clients/${ID}" --data-binary @- && ok "${VIEWER} may read the logs"
  else warn "no account ${VIEWER} in realm ${REALM}"; fi
else log "would add client ${CLIENT} (redirect https://${LOGS_HOST}/login/generic_oauth), its role viewer, and give it to ${VIEWER}"; fi

step "values"
# the managed API server listens on its own port, which the collector's network policy must allow
API_PORT="$(kubectl -n default get endpointslices kubernetes -o jsonpath='{.ports[0].port}')"; [ -n "${API_PORT}" ] || die "no port for the API server"
cat > "${OUT}/values.yaml" <<YAML
# ops/deploy (41-logs.sh). No secret value here.
publicUrl: https://${LOGS_HOST}
collector:
  apiServerPorts: [443, 6443, ${API_PORT}]
grafana:
  existingSecret: facis-logs
  oidc:
    enabled: true
    issuer: ${KC_URL}/realms/${REALM}
    clientId: ${CLIENT}
ingress:
  annotations:
    cert-manager.io/cluster-issuer: ${CERT_ISSUER:?set CERT_ISSUER in site.env}
YAML
ok "${OUT}/values.yaml"

step "chart"
if [ "${APPLY}" = 1 ]; then kubectl create namespace "${NS}" --dry-run=client -o yaml | kubectl apply -f - >/dev/null; fi
apply_secret "${NS}" facis-logs "admin-password=${AP}" "oidc-client-secret=${CS}"
run helm upgrade --install logs "${CHART}" -n "${NS}" -f "${OUT}/values.yaml" --wait --timeout 10m
if [ "${APPLY}" = 1 ]; then
  kubectl -n "${NS}" wait certificate --all --for=condition=Ready --timeout=5m
  kubectl -n "${NS}" get pods,pvc,ingress
fi
