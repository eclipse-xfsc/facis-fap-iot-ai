#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 33-credential-admin.sh: the organisation credential administration app (FR-IAM-005)
# for participant ${ORG_A_TENANT}, at https://${ADMIN_HOST}, namespace credential-admin.
#   1. realm facis on the existing Keycloak, by the repository's keycloak/setup.sh:
#      confidential client facis-credential-admin, role credential_admin, the
#      organisation group (org_did = did:web:${ORG_A_HOST}) and the two test accounts
#      qa-credential-admin / qa-employee (password in secrets/credential-admin-qa-password);
#   2. the chart: offers through issuer-${ORG_A_TENANT} (32-issuers.sh) with its API token,
#      revocation through the status list service, tenant ${ORG_A_TENANT}.
# One organisation per instance (the app's ORG_DID): a second one (${ORG_B_TENANT}) would
# be a second release on its own host.
#
#   33-credential-admin.sh [--apply]

. "$(dirname "$0")/lib.sh"
load_config
require_context

NS="${CREDENTIAL_ADMIN_NAMESPACE:-credential-admin}"
APP="${FAP_DIR}/services/credential-admin"
ORG_DID="did:web:${ORG_A_HOST}"
OUT="${SITE}/out/credential-admin"; install -d -m 700 "${OUT}"
need_file "${SITE}/secrets/kc-admin-password"
need_file "${SITE}/secrets/issuer-api-token-${ORG_A_TENANT}"

step "realm facis: client, role, organisation ${ORG_DID}, test accounts"
CS="$(secret_file credential-admin-client-secret)"
QA="$(secret_file credential-admin-qa-password)"
if [ "${APPLY}" = 1 ]; then
  KC_URL="${KC_URL}" KC_REALM=facis KC_ADMIN_USER="${KC_ADMIN_USER}" KC_ADMIN_PASSWORD_FILE="${SITE}/secrets/kc-admin-password" \
  APP_URL="https://${ADMIN_HOST}" CLIENT_SECRET_FILE="${CS}" ORG_DID="${ORG_DID}" QA_PASSWORD_FILE="${QA}" \
    bash "${APP}/keycloak/setup.sh"
fi

step "values"
cat > "${OUT}/values.yaml" <<EOF
# ops/deploy (33-credential-admin.sh). No secret value here.
publicUrl: https://${ADMIN_HOST}
oidc:
  issuer: ${KC_URL}/realms/${STAFF_REALM:-facis}
keycloak:
  url: ${KC_URL}
  realm: ${STAFF_REALM:-facis}
issuer:
  url: http://issuer-${ORG_A_TENANT}.${WSTACK_NAMESPACE}.svc.cluster.local:8080
  origin: https://${ORG_A_HOST}
statusList:
  url: http://status-list-service.${WSTACK_NAMESPACE}.svc.cluster.local:8080
  tenant: ${ORG_A_TENANT}
webWallets:
  - { name: PCM Cloud, url: "https://${WALLET_HOST}/en/wallet/import?uri={offer}" }
  - { name: walt.id, url: "https://${WALT_HOST}/?link={offer}" }
existingSecret: credential-admin
persistence:
  size: 1Gi
ingress:
  enabled: true
  className: nginx
  tlsSecretName: credential-admin-tls
  annotations:
    cert-manager.io/cluster-issuer: ${CERT_ISSUER:?set CERT_ISSUER in site.env}
EOF
ok "${OUT}/values.yaml"

step "chart"
if [ "${APPLY}" = 1 ]; then
  kubectl create namespace "${NS}" --dry-run=client -o yaml | kubectl apply -f - >/dev/null
  apply_secret "${NS}" credential-admin "client-secret=${CS}" "issuer-token=${SITE}/secrets/issuer-api-token-${ORG_A_TENANT}"
fi
run helm upgrade --install credential-admin "${APP}/helm/facis-credential-admin" -n "${NS}" -f "${OUT}/values.yaml" --wait --timeout 10m
