#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 20-wstack.sh: OCM W-Stack by plain Helm, from eclipse-xfsc/deployment at the pinned commit
# (05-sources.sh), with the patched charts and values of infrastructure/wstack/cluster.
#
#   20-wstack.sh STAGE [--apply]
#
# Stages, in order (each idempotent, re-run after a failure):
#   security     OpenBao (+ init/unseal hook) and the XFSC operator, webhook limited to the W-Stack namespaces
#   infra        infrastructure namespace, Postgres/Redis operators and stores, Cassandra (test sizing), NATS, resolver
#   envoy        Envoy Gateway (externalTrafficPolicy Cluster), prints the gateway's public IP
#   tls          the gateway accepts TLS 1.3 only (also part of envoy)
#   certmanager  cert-manager with Gateway API support; ClusterIssuers when ACME_EMAIL is set
#   ocm          ${WSTACK_NAMESPACE} namespace and the W-Stack service charts (CVS 1.4.2, SD-JWT 1.2.14 by digest)
#   tenants      tenant charts: ${TENANT} (participant credential issuer), ${ORG_A_TENANT}, ${ORG_B_TENANT}
#   status       read-only: pods, releases, certificates, gateway address
#
# PCM Cloud (namespace ${TENANT}) is phase 21, after the Keycloak realm.

. "$(dirname "$0")/lib.sh"
load_config
require_context

STAGE="${1:-status}"
DEP="${DEP_DIR}"
WRK="${SITE}/out/wstack/charts"            # 05-sources.sh
CFG="${REPO}/infrastructure/wstack/cluster"
NS="${WSTACK_NAMESPACE}"
# the upstream namespace values (app-namespace-values/ocm-wstack-values.yaml) name it ocm-wstack
[ "${NS}" = ocm-wstack ] || die "WSTACK_NAMESPACE must be ocm-wstack for the upstream charts"
W="${DEP}/OCM W-Stack"
HOOK=(--wait=hookOnly --timeout 15m)
CVS_TAG='1.4.2@sha256:fe9290ec26f5ac21bf6883910f4754546fbe5034d0c3adf74c3b6986e314eb77'
SDJWT_TAG='1.2.14@sha256:8db60ee54c4052678854ecbdf8a0a9f3ca4d524428a88dd8faa7d0ee3c40d3d7'
# 1.6.0 serves the status list tokens in the IETF bit order (1.5.0: mirrored in each byte). Its
# readers must match: statusListBitOrder lsb in 30-guard.sh and 34-connectors.sh
STATUSLIST_TAG='1.6.0@sha256:616df22f8f987273358923d16581c009f9243bc6b8d140d22daa4e3fc1579d00'
ISSUER_NAME="${WSTACK_CERT_ISSUER:-letsencrypt}"   # letsencrypt-staging for a dry run

[ -d "${DEP}/OCM W-Stack" ] && [ -d "${WRK}/cassandra" ] || die "no ${DEP} or ${WRK}: run 05-sources.sh"

wait_ns() { run kubectl -n "$1" wait --for=condition=Available deploy --all --timeout=600s; }

stage_security() {
  render "${CFG}/kubernetes-operator-values.yaml.tpl" "${SITE}/out/wstack/kubernetes-operator-values.yaml"
  step "OpenBao"
  run helm upgrade --install openbao "${DEP}/INFRA/security/openbao" -n security --create-namespace --dependency-update "${HOOK[@]}"
  step "XFSC kubernetes-operator (webhook limited to security, infrastructure, ${NS}, ${TENANT})"
  run helm upgrade --install kubernetes-operator "${DEP}/INFRA/kubernetes-operator" -n security \
    -f "${SITE}/out/wstack/kubernetes-operator-values.yaml" --dependency-update "${HOOK[@]}"
  wait_ns security
}

stage_infra() {
  step "infrastructure namespace"
  run helm upgrade --install infrastructure-namespace "${DEP}/INFRA/app-management/app-namespace" -n infrastructure --create-namespace \
    --take-ownership -f "${DEP}/INFRA/app-management/app-namespace-values/infra-values.yaml" "${HOOK[@]}"
  step "operators"
  run helm upgrade --install postgres-operator "${DEP}/INFRA/storage/postgres-operator" -n infrastructure --dependency-update "${HOOK[@]}"
  wait_ns infrastructure
  run helm upgrade --install redis-operator "${DEP}/INFRA/storage/redis-operator" -n infrastructure --dependency-update "${HOOK[@]}"
  wait_ns infrastructure
  step "data stores"
  run helm upgrade --install postgres "${DEP}/INFRA/storage/postgres" -n infrastructure --dependency-update "${HOOK[@]}"
  run helm upgrade --install redis "${DEP}/INFRA/storage/redis" -n infrastructure --dependency-update "${HOOK[@]}"
  run helm upgrade --install cassandra "${WRK}/cassandra" -n infrastructure \
    --set cluster.heap.max=1G --set cluster.heap.new=256M \
    --set resources.requests.memory=2Gi --set resources.limits.memory=3Gi \
    --set persistence.size=10Gi --dependency-update "${HOOK[@]}"
  step "NATS, universal resolver"
  run helm upgrade --install nats "${DEP}/INFRA/core/nats" -n infrastructure --dependency-update "${HOOK[@]}"
  run helm upgrade --install universal-resolver "${DEP}/INFRA/core/universal-resolver" -n infrastructure --dependency-update "${HOOK[@]}"
}

gateway_ip() {
  kubectl -n infrastructure get svc -l gateway.envoyproxy.io/owning-gateway-name=envoy-gateway \
    -o jsonpath='{.items[0].status.loadBalancer.ingress[0].ip}' 2>/dev/null || true
}

# every host of the gateway: TLS 1.3 only, as on the ingress-nginx hosts (NFR-ICAM-01, NEG-EXPO-011)
stage_tls() {
  step "gateway: TLS 1.3 only"
  cat > "${SITE}/out/gateway-tls.yaml" <<EOF
apiVersion: gateway.envoyproxy.io/v1alpha1
kind: ClientTrafficPolicy
metadata: { name: tls13-only, namespace: infrastructure, labels: { app.kubernetes.io/part-of: facis-deploy } }
spec:
  targetRefs: [{ group: gateway.networking.k8s.io, kind: Gateway, name: envoy-gateway }]
  tls: { minVersion: "1.3" }
EOF
  run kubectl apply -f "${SITE}/out/gateway-tls.yaml"
}

stage_envoy() {
  step "Envoy Gateway"
  run helm upgrade --install envoy-gateway "${WRK}/envoy" -n infrastructure -f "${CFG}/envoy-values.yaml" "${HOOK[@]}"
  if [ "${APPLY}" = 1 ]; then
    local ip="" i
    for i in $(seq 1 30); do ip="$(gateway_ip)"; [ -n "$ip" ] && break; sleep 10; done
    [ -n "$ip" ] && ok "gateway public IP ${ip}: point ${TENANT_HOST}, ${WALLET_HOST}, ${ORG_A_HOST}, ${ORG_B_HOST} to it" \
                 || warn "the gateway has no public IP yet: kubectl -n infrastructure get svc"
  fi
  stage_tls
}

stage_certmanager() {
  step "cert-manager v1.21.3 (Gateway API)"
  run helm repo add jetstack https://charts.jetstack.io --force-update
  run helm upgrade --install cert-manager jetstack/cert-manager --version v1.21.3 -n cert-manager --create-namespace \
    --set crds.enabled=true --set config.enableGatewayAPI=true --wait --timeout 10m
  if [ -z "${ACME_EMAIL:-}" ]; then
    warn "ACME_EMAIL empty in site.env: ClusterIssuers not created (set it, then re-run this stage)"
    return
  fi
  step "ClusterIssuers letsencrypt-staging, letsencrypt (gateway HTTP-01), letsencrypt-nginx (ingress HTTP-01)"
  render "${CFG}/clusterissuers.yaml.tpl" "${SITE}/out/clusterissuers.yaml"
  run kubectl apply -f "${SITE}/out/clusterissuers.yaml"
}

stage_ocm() {
  step "${NS} namespace"
  run helm upgrade --install ocm-wstack-namespace "${DEP}/INFRA/app-management/app-namespace" -n "${NS}" --create-namespace \
    --take-ownership -f "${DEP}/INFRA/app-management/app-namespace-values/ocm-wstack-values.yaml" "${HOOK[@]}"
  step "W-Stack services"
  local F=(-n "${NS}" --dependency-update "${HOOK[@]}")
  run helm upgrade --install cache-service "${W}/Cache-Service" "${F[@]}"
  run helm upgrade --install credential-issuance "${W}/Credential Issuance" "${F[@]}"
  run helm upgrade --install credential-retrieval "${W}/Credential Retrieval" "${F[@]}"
  run helm upgrade --install credential-verification-service "${W}/Credential Verification Service Chart" "${F[@]}" \
    --set-string "credential-verification-service.image.tag=${CVS_TAG}"
  # Presentation checks under load (NFR-ICAM-02, 58-load.sh): one sd-jwt pod does about 6 a second. More
  # than 12 changes nothing: about 30 a second in all, with Cassandra at one core. Set through the
  # charts' values, so that a second run changes nothing (TC-ORC-001); kubectl scale after Helm
  # was undone, then redone, by each run.
  run helm upgrade --install crypto-service "${W}/Crypto Service" "${F[@]}" \
    --set signer.replicaCount=4 --set signer.resources.requests.cpu=150m --set signer.resources.requests.memory=128Mi \
    --set-string signer.resources.limits.cpu=2 --set signer.resources.limits.memory=512Mi
  run helm upgrade --install dummy-content-signer "${W}/Dummy Content Signer" "${F[@]}"
  run helm upgrade --install offering-dummy "${W}/Offering Dummy" "${F[@]}"
  run helm upgrade --install policy "${W}/Policy Chart" "${F[@]}"
  run helm upgrade --install pre-authorization-bridge "${W}/Pre Authorization Bridge Chart" "${F[@]}"
  run helm upgrade --install sdjwt-service "${W}/SdJwt Service" "${F[@]}" \
    --set-string "sd-jwt-service.image.tag=${SDJWT_TAG}" --set sd-jwt-service.replicaCount=12
  run helm upgrade --install status-list-service "${W}/Status List Service Chart" "${F[@]}" \
    --set-string "status-list-service.image.tag=${STATUSLIST_TAG}" \
    --set status-list-service.resources.requests.cpu=25m --set status-list-service.resources.requests.memory=64Mi \
    --set-string status-list-service.resources.limits.cpu=1 --set status-list-service.resources.limits.memory=256Mi
  run helm upgrade --install storage-service "${W}/Storage Service" "${F[@]}"
  run helm upgrade --install well-known "${W}/Well Known Chart" "${F[@]}"
}

# tenant ID GROUP: the signing key is <${NS}>/<GROUP>/keys/eckey, so each tenant
# needs its own GROUP, or all would sign with one key. ${TENANT} keeps "default",
# the guard's verifier profile default (services/guard/local/wstack/verifier-profile.sh).
tenant() {
  local id="$1" group="$2"
  step "tenant ${id} (did:web:${id}.${ZONE}, key ${NS}/${group}/keys/eckey)"
  run helm upgrade --install "${id}" "${DEP}/XFSC/tenant/ocm-wstack" -n "${NS}" \
    -f "${DEP}/XFSC/tenant/values/tenant-ocm-wstack-values.yaml" \
    --set-string "tenant.id=${id}" --set-string "tenant.domain=${ZONE}" \
    --set-string "tenant.groupid=${group}" --set-string "tenant.group=${group}" \
    --set-string "openbao.transit.mountPath=${NS}/${group}" \
    --set-string "certificate.issuerRef.name=${ISSUER_NAME}" "${HOOK[@]}"
}

stage_tenants() {
  tenant "${TENANT}" default
  tenant "${ORG_A_TENANT}" "${ORG_A_TENANT}"
  tenant "${ORG_B_TENANT}" "${ORG_B_TENANT}"
}

stage_status() {
  step "releases"; helm list -A -o table | grep -E "NAME|security|infrastructure|${NS}|cert-manager|external-secrets" || true
  step "pods not Running/Completed"
  for ns in security infrastructure "${NS}" cert-manager external-secrets; do
    kubectl -n "$ns" get pods --no-headers 2>/dev/null | awk -v ns="$ns" '$3!="Running" && $3!="Completed" {print ns"/"$1, $2, $3}'
  done
  step "certificates"; kubectl get certificate -A 2>/dev/null || true
  step "gateway"; log "public IP: $(gateway_ip)"
  step "memory"; kubectl top nodes
}

case "${STAGE}" in
  security|infra|envoy|tls|certmanager|ocm|tenants|status) "stage_${STAGE}" ;;
  --apply) die "usage: 20-wstack.sh STAGE [--apply]" ;;
  *) die "unknown stage ${STAGE}" ;;
esac
