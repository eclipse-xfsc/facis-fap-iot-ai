#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 30-guard.sh: the guard (Hydra + ORCE login provider + OPA) on https://${LOGIN_HOST},
# against the cluster's W-Stack, from this checkout (${FAP_DIR}).
#
#   30-guard.sh profile [--apply]   verifier/human profile + permission set facis-login on tenant ${TENANT}
#   30-guard.sh install [--apply]   policy bundle, secrets, chart
#   30-guard.sh status
#
# Trust: the role credentials (vct FapIotAiRoleCredential) come from the participants'
# issuers did:web:${ORG_A_HOST} and did:web:${ORG_B_HOST}; each vouches for its own
# organisation (its own DID). Status lists are read from those two origins.
# Keycloak mode (realm facis-wallet) is phase 31: this phase already registers the
# confidential client facis-keycloak-broker.

. "$(dirname "$0")/lib.sh"
load_config
require_context

STAGE="${1:-status}"
NS="${GUARD_NAMESPACE:-guard}"
G="${FAP_DIR}/services/guard"
CHART="${G}/helm/facis-guard"
OUT="${SITE}/out/guard"
ORG_A_DID="did:web:${ORG_A_HOST}"
ORG_B_DID="did:web:${ORG_B_HOST}"
VCTS="https://${ORG_A_HOST}/api/schema/FapIotAiRoleCredential https://${ORG_B_HOST}/api/schema/FapIotAiRoleCredential"
CVS_URL="http://credential-verification-service.${WSTACK_NAMESPACE}.svc.cluster.local:8080"
[ -d "${CHART}" ] || die "no ${CHART} in this checkout"

stage_profile() {
  step "verifier/human profile of tenant ${TENANT} (group default), permission set facis-login"
  local port=28083 pf url current body
  kubectl -n "${WSTACK_NAMESPACE}" port-forward svc/credential-verification-service "${port}:8080" >/dev/null 2>&1 & pf=$!
  trap 'kill ${pf} 2>/dev/null || true' RETURN
  for _ in $(seq 1 20); do curl -s -o /dev/null "http://127.0.0.1:${port}/" && break; sleep 0.5; done
  url="http://127.0.0.1:${port}/v1/tenants/${TENANT}/internal/presentation-profiles/verifier/human"
  # the verifier refuses a profile without a permission set: create it with facis-login,
  # or keep the existing profile and its other sets
  current="$(curl -sf --max-time 10 -H 'x-groupid: default' "${url}" || true)"
  [ -n "${current}" ] || current="$(jq -n --arg did "did:web:${TENANT_HOST}" --arg origin "https://${TENANT_HOST}" --arg kns "${WSTACK_NAMESPACE}" '
      {enabled: true, did: $did, origin: $origin, keyNamespace: $kns, keyGroup: "default", keyId: "eckey",
       signingAlgorithm: "ES256", responseMode: "direct_post", requestObjectTtlSeconds: 300, presentationPolicies: {}}')"
  body="$(jq --arg v "${VCTS}" '
    {enabled, did, origin, keyGroup, keyNamespace, keyId, signingAlgorithm, responseMode, requestObjectTtlSeconds,
     presentationPolicies: (.presentationPolicies // {})}
    | .presentationPolicies["facis-login"] = {credentials: [{id: "role", format: "dc+sd-jwt",
        meta: {vct_values: ($v | split(" ") | map(select(. != "")))}, claims: [{path: ["org_did"]}, {path: ["roles"]}]}]}' <<<"${current}")"
  if [ "${APPLY}" = 1 ]; then
    curl -sf --max-time 10 -X PUT -H 'x-groupid: default' -H 'Content-Type: application/json' --data "${body}" "${url}" -o /dev/null \
      || die "the verifier refused the profile: ${body}"
    curl -sf --max-time 10 -H 'x-groupid: default' "${url}" \
      | jq -c '{did, origin, policies: (.presentationPolicies | keys), vct: .presentationPolicies["facis-login"].credentials[0].meta.vct_values}'
  else
    log "would PUT: ${body}"
  fi
}

stage_install() {
  install -d -m 700 "${OUT}" "${OUT}/policy-data/facis/login_config"

  step "policy bundle (facis.login: issuers, organisations, roles per application)"
  # NiFi: administrators only. Its authorizer (Stackable 25.11, no OPA) gives everybody
  # who is admitted full rights, so an operator must not be admitted.
  # Services (FR-IAM-008): the register of 45-service-identities.sh; anything else is refused.
  "${KIT_DIR}/45-service-identities.sh" register >/dev/null
  jq -n --arg a "${ORG_A_DID}" --arg b "${ORG_B_DID}" --slurpfile services "${SITE}/out/service-identities/register.json" '{
    comment: "ops/deploy: each participant issuer vouches for its own organisation (30-guard.sh).",
    trusted_issuers: {($a): {organisations: [$a]}, ($b): {organisations: [$b]}},
    services: $services[0],
    clients: {
      "facis-ai-insight-ui":   {allowed_roles: ["administrator", "data_scientist", "data_analyst"], allowed_purposes: ["analytics", "ai_insight", "operations"]},
      # the only login client in use: Keycloak then decides per application (31-facis-wallet.sh)
      "facis-keycloak-broker": {allowed_roles: ["administrator", "data_engineer", "data_scientist", "data_analyst", "operator"], allowed_purposes: ["analytics", "ai_insight", "operations", "maintenance"]},
      "facis-nifi":            {allowed_roles: ["administrator"], allowed_purposes: ["operations", "maintenance"]},
      "facis-superset":        {allowed_roles: ["administrator", "data_scientist", "data_analyst"], allowed_purposes: ["analytics", "operations"]}}}' \
    > "${OUT}/policy-data/facis/login_config/data.json"
  # who owns the lakehouse, what is shared with B, the clients that still use a password
  # (service-identities.env); facis.trino refuses everything else (46-trino-login.sh policy)
  ( . "${SITE}/services.env"; install -d -m 700 "${OUT}/policy-data/facis/lakehouse_config"
    jq -n --arg c "${TRINO_CATALOG:?set TRINO_CATALOG in site.env}" --arg a "${ORG_A_DID}" --arg b "${ORG_B_DID}" --arg s "${LAKEHOUSE_SHARED}" --arg l "${LAKEHOUSE_LEGACY}" --arg u "${LAKEHOUSE_LEGACY_UNTIL}" '
      def words: split(" ") | map(select(. != ""));
      {comment: "ops/deploy: the lakehouse of organisation A (30-guard.sh).", catalog: $c, owner: $a,
       shared: ($s | words | map({(.): [$b]}) | add // {}),
       legacy_users: ($l | words | map(split("|") | {(.[0]): {expires: $u, read: (.[1] | split(","))}}) | add // {})}' \
      > "${OUT}/policy-data/facis/lakehouse_config/data.json" )
  opa build "${FAP_DIR}/infrastructure/opa/bundle" "${OUT}/policy-data" -o "${OUT}/bundle.tar.gz"
  ok "bundle ${OUT}/bundle.tar.gz"
  if [ "${APPLY}" = 1 ]; then
    kubectl create namespace "${NS}" --dry-run=client -o yaml | kubectl apply -f -
    kubectl -n "${NS}" create configmap facis-policy-bundle --from-file=bundle.tar.gz="${OUT}/bundle.tar.gz" --dry-run=client -o yaml \
      | kubectl apply --server-side --field-manager=facis-deploy -f -
  fi

  step "secrets (files in ${SITE}/secrets)"
  local hs pg at kb
  hs="$(secret_file guard-hydra-system-secret)"; pg="$(secret_file guard-postgres-password)"
  at="$(secret_file guard-admin-token)"; kb="$(secret_file guard-client-facis-keycloak-broker)"
  # NiFi and Superset (42-fap-guis.sh gives them the same secrets)
  local nf ss; nf="$(secret_file guard-client-facis-nifi)"; ss="$(secret_file guard-client-facis-superset)"
  apply_secret "${NS}" guard-clients "facis-keycloak-broker=${kb}" "facis-nifi=${nf}" "facis-superset=${ss}"

  step "values"
  cat > "${OUT}/values.yaml" <<EOF
# ops/deploy (30-guard.sh). No secret value here.
publicUrl: https://${LOGIN_HOST}
existingSecrets:
  clients: guard-clients
clients:
  - clientId: facis-ai-insight-ui
    name: AI Insight
    redirectUris: [https://${FAP_HOST}/orce/aiInsight/]
    postLogoutRedirectUris: [https://${FAP_HOST}/orce/aiInsight/]
    # facis-lakehouse-api: the REST data gateway (APISIX /lakehouse, 37-apisix.sh) checks it
    audience: [facis-ai-insight, facis-lakehouse-api]
    allowedCorsOrigins: [https://${FAP_HOST}]
  - clientId: facis-keycloak-broker
    name: Keycloak (wallet login identity provider)
    confidential: true
    tokenEndpointAuthMethod: client_secret_basic
    redirectUris: [${KC_URL}/realms/${WALLET_REALM}/broker/facis-guard/endpoint]
  - clientId: facis-nifi
    name: NiFi
    confidential: true
    scope: openid email   # NiFi always asks for both
    # behind the Ingress, NiFi writes the port 443 into its addresses, and the match is exact
    redirectUris: [https://${NIFI_HOST}/nifi-api/access/oidc/callback, https://${NIFI_HOST}:443/nifi-api/access/oidc/callback, https://${NIFI_LB}/nifi-api/access/oidc/callback]
    postLogoutRedirectUris: [https://${NIFI_HOST}/nifi-api/access/oidc/logout/callback, https://${NIFI_HOST}:443/nifi-api/access/oidc/logout/callback, https://${NIFI_LB}/nifi-api/access/oidc/logout/callback,
      https://${NIFI_HOST}:443/nifi/logout-complete, https://${NIFI_LB}/nifi/logout-complete]   # NiFi 2.x after logout (PR #61)
  - clientId: facis-superset
    name: Dashboard (Superset)
    confidential: true
    scope: openid email
    redirectUris: [https://${SUPERSET_HOST}/oauth-authorized/facis-guard]
    postLogoutRedirectUris: [https://${SUPERSET_HOST}/login/]
serviceLogin:
  enabled: true
  vcts: [https://${ORG_A_HOST}/api/schema/FapServiceCredential, https://${ORG_B_HOST}/api/schema/FapServiceCredential]
  # Keycloak issues the services' tokens (45-service-identities.sh keycloak, run before)
  keycloak:
    issuer: ${KC_URL}/realms/${WALLET_REALM}
    openbao:
      address: ${OPENBAO_ADDR}
      role: facis-guard-service-login
      key: facis-guard/service-login
      keyId: $(jq -r .kid "${SITE}/out/service-identities/guard-service-key.jwk")
loginProvider:
  verifier:
    url: ${CVS_URL}
    api: cvs-1.3
    tenant: ${TENANT}
    group: default
    permissionSet: facis-login
  statusListBitOrder: lsb   # status list service 1.6.0 and later (20-wstack.sh)
  statusListOrigins: [https://${ORG_A_HOST}, https://${ORG_B_HOST}]
  issuerDidOrigins: [https://${ORG_A_HOST}, https://${ORG_B_HOST}]
  # web wallets, as buttons under the QR code (they open the login request in a new tab)
  webWallets:
    - { name: PCM Cloud, url: "https://${WALLET_HOST}/en/wallet/import?uri={openid4vp}" }
    - { name: walt.id, url: "https://${WALT_HOST}/?link={openid4vp}" }
  rememberForSeconds: 900
policyEngine:
  replicas: 2   # Trino asks it for every query
  from:
    - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: ${ORCE_NAMESPACE:-orce} } }
    - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: ${TRINO_NAMESPACE} } }
      podSelector: { matchLabels: { app.kubernetes.io/name: trino } }
networkPolicy:
  # Keycloak (realm facis-wallet) calls the guard's token endpoint and JWKS in-cluster
  publicFrom:
    - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: ${KC_NAMESPACE} } }
      podSelector: { matchLabels: { app.kubernetes.io/name: keycloak } }
    # the shared ORCE (AI Insight) and the connectors read the guard's JWKS in-cluster
    - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: ${ORCE_NAMESPACE:-orce} } }
    # Trino checks the services' tokens with it (46-trino-login.sh)
    - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: ${TRINO_NAMESPACE} } }
      podSelector: { matchLabels: { app.kubernetes.io/name: trino } }
ingress:
  enabled: true
  className: nginx
  tlsSecretName: guard-tls
  annotations:
    cert-manager.io/cluster-issuer: ${CERT_ISSUER:?set CERT_ISSUER in site.env}
EOF
  ok "${OUT}/values.yaml"

  step "chart"
  (cd "${FAP_DIR}" && bash services/guard/helm/facis-guard/sync-flows.sh >/dev/null)
  local sec=(--set-file "hydra.systemSecret=${hs}" --set-file "postgres.password=${pg}" --set-file "loginProvider.adminToken=${at}")
  local es=()
  if chart_store "${NS}"; then
    # NFR-ICAM-01: the chart's own Secrets go to OpenBao (same values, rendered by the
    # chart), and the External Secrets Operator makes them (externalSecrets.*)
    step "secrets to OpenBao"
    local all p n
    all="$(helm template guard "${CHART}" -n "${NS}" -f "${OUT}/values.yaml" "${sec[@]}" --show-only templates/secrets.yaml \
      | kubectl create --dry-run=client -o json -f -)"
    for p in hydra:hydra postgres:postgres loginProvider:login; do
      n="guard-facis-guard-${p#*:}"; store_rendered "${NS}" "${n}" <<<"${all}"
      es+=(--set "externalSecrets.${p%%:*}.remoteKey=${n}")
    done
    es+=(--set externalSecrets.enabled=true --set externalSecrets.secretStoreRef.name=openbao)
  fi
  run helm upgrade --install guard "${CHART}" -n "${NS}" -f "${OUT}/values.yaml" \
    --set "clientRegistration.image.repository=${ORCE_IMAGE%%:*}" --set "clientRegistration.image.tag=${ORCE_IMAGE#*:}" \
    "${sec[@]}" "${es[@]}" --wait --timeout 10m
  # OPA reads facis-policy-bundle at start only: a changed bundle needs a restart
  run kubectl -n "${NS}" rollout restart deploy/guard-facis-guard-policy
  run kubectl -n "${NS}" rollout status deploy/guard-facis-guard-policy --timeout=5m
}

stage_status() {
  kubectl -n "${NS}" get pods,ingress,certificate 2>/dev/null
  log "issuer: $(curl -s --max-time 5 "https://${LOGIN_HOST}/.well-known/openid-configuration" | jq -r .issuer 2>/dev/null || echo 'not reachable (DNS/TLS)')"
}

case "${STAGE}" in
  profile|install|status) "stage_${STAGE}" ;;
  *) die "usage: 30-guard.sh profile|install|status [--apply]" ;;
esac
