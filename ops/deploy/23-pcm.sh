#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 23-pcm.sh: PCM Cloud in namespace ${TENANT}, logging in on the existing Keycloak
# Needs steps 20 (W-Stack, tenant ${TENANT}), 21 (realm) and 22 (NATS listener).
#
#   23-pcm.sh            show what would be installed
#   23-pcm.sh --apply    install
#   23-pcm.sh status     read-only

. "$(dirname "$0")/lib.sh"
load_config
require_context

DEP="${DEP_DIR}"
CFG="${REPO}/infrastructure/wstack/cluster"
P="${DEP}/PCM Cloud"
HOOK=(--wait=hookOnly --timeout 15m)
ACCOUNT_TAG='1.0.19-alpha@sha256:21cbc7e207d01a94cbfafb66c7c26e6aafb0f1b2ae8b5f953bf6f49106112403'
WEBUI_TAG='1.0.31-alpha@sha256:8755537a37b781585c236792f1165f08fe94921303159cea6bde73f2d8a95191'
ISSUER_NAME="${WSTACK_CERT_ISSUER:-letsencrypt}"
G=(--set-string "global.domain=${ZONE}" --set-string "global.tenantId=${TENANT}")

status() {
  kubectl -n "${TENANT}" get pods
  kubectl -n "${TENANT}" get certificate,listenerset,httproute,securitypolicy 2>/dev/null
}
case "${1:-}" in status) status; exit 0 ;; esac

render "${CFG}/pcm-namespace-values.yaml.tpl" "${SITE}/out/wstack/pcm-namespace-values.yaml"

step "namespace ${TENANT}"
run helm upgrade --install wstack-namespace "${DEP}/INFRA/app-management/app-namespace" -n "${TENANT}" --create-namespace \
  --take-ownership -f "${SITE}/out/wstack/pcm-namespace-values.yaml" "${HOOK[@]}"

step "account service (wallet accounts, ext-auth)"
run helm upgrade --install account-service "${P}/Account Service" -n "${TENANT}" "${G[@]}" --dependency-update "${HOOK[@]}" \
  --set-string "account-service.image.tag=${ACCOUNT_TAG}"

step "API proxy"
# the chart's nginx resolver defaults to kube-dns.kube-system; some clusters name it coredns (CLUSTER_DNS)
run helm upgrade --install api-proxy "${P}/Api Proxy" -n "${TENANT}" --set replicaCount=1 \
  --set-string "resolver=${CLUSTER_DNS:-coredns.kube-system.svc.cluster.local}" "${HOOK[@]}"

step "web UI (login on ${KC_URL}, realm ${TENANT})"
run helm upgrade --install web-ui "${P}/Web UI" -n "${TENANT}" "${G[@]}" --dependency-update "${HOOK[@]}" \
  --set-string "web-ui.keycloak.authUrl=${KC_URL}" \
  --set-string "web-ui.frontendContainer.tag=${WEBUI_TAG}"

step "PCM tenant routes (wallet.${TENANT}.${ZONE})"
run helm upgrade --install "${TENANT}" "${DEP}/XFSC/tenant/pcm-cloud" -n "${TENANT}" \
  -f "${DEP}/XFSC/tenant/values/tenant-pcm-cloud-values.yaml" \
  --set-string "tenant.id=${TENANT}" --set-string "tenant.namespace=${TENANT}" --set-string "tenant.domain=${ZONE}" \
  --set-string "walletJWT.keycloakBaseURL=${KC_URL}" \
  --set-string "certificate.issuerRef.name=${ISSUER_NAME}" "${HOOK[@]}"

if [ "${APPLY}" = 1 ]; then
  run kubectl -n "${TENANT}" wait --for=condition=Available deploy --all --timeout=600s || true
  status
fi
