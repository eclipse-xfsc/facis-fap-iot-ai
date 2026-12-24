#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 00-preflight.sh: read-only snapshot of the cluster before any change.
# Changes nothing, with or without --apply. Output in ${FACIS_SITE}/out/preflight-<time>/.
. "$(dirname "$0")/lib.sh"
load_config
require_context

out="${SITE}/out/preflight-$(stamp)"
install -d "${out}"
snap() { local name="$1"; shift; "$@" > "${out}/${name}.txt" 2>&1 || true; }

step "cluster"
snap version        kubectl version
snap nodes          kubectl get nodes -o wide
snap allocated      kubectl describe nodes
snap top-nodes      kubectl top nodes
snap top-pods       kubectl top pods -A --containers
snap namespaces     kubectl get ns
snap helm           helm list -A
snap storage        kubectl get storageclass
snap ingressclass   kubectl get ingressclass
snap lb             kubectl get svc -A --field-selector spec.type=LoadBalancer
snap ingress        kubectl get ingress -A
snap crds           kubectl get crd
snap webhooks       kubectl get validatingwebhookconfigurations,mutatingwebhookconfigurations
snap netpol         kubectl get networkpolicy -A
snap pvc            kubectl get pvc -A

step "Trino"
snap trino-cr       kubectl -n "${TRINO_NAMESPACE}" get trinocluster "${TRINO_CLUSTER}" -o yaml
snap trino-pods     kubectl -n "${TRINO_NAMESPACE}" get pods -l app.kubernetes.io/name=trino -o wide
snap trino-svc      kubectl -n "${TRINO_NAMESPACE}" get svc

step "Keycloak"
snap kc-sts         kubectl -n "${KC_NAMESPACE}" get statefulset "${KC_STATEFULSET}" -o yaml
snap kc-pods        kubectl -n "${KC_NAMESPACE}" get pods -o wide
snap kc-ingress     kubectl -n "${KC_NAMESPACE}" get ingress,svc

step "summary"
for ns in security infrastructure "${WSTACK_NAMESPACE}" "${TENANT}" guard "${ORCE_NAMESPACE:-orce}" logging cert-manager external-secrets; do
  if kubectl get ns "${ns}" >/dev/null 2>&1; then
    log "namespace ${ns}: exists ($(kubectl -n "${ns}" get pods --no-headers 2>/dev/null | wc -l) pods)"
  else
    log "namespace ${ns}: absent"
  fi
done
for crd in certificates.cert-manager.io externalsecrets.external-secrets.io gateways.gateway.networking.k8s.io servicemonitors.monitoring.coreos.com; do
  kubectl get crd "${crd}" >/dev/null 2>&1 && log "CRD ${crd}: present" || log "CRD ${crd}: absent"
done
log "Keycloak issuer (master): $(curl -fsS "${KC_URL}/realms/master/.well-known/openid-configuration" 2>/dev/null | jq -r .issuer 2>/dev/null || echo unreachable)"
for h in "${FAP_HOST}" "${LOGIN_HOST}" "${ADMIN_HOST}" "${CONN_B_HOST}" "${DEMO_HOST:-}" "${TENANT_HOST}" "${WALLET_HOST:-}" "${ORG_A_HOST:-}" "${ORG_B_HOST:-}"; do
  [ -n "${h}" ] || continue
  log "DNS ${h}: $(dig +short "${h}" 2>/dev/null | tr '\n' ' ')"
done
log
log "snapshot written to ${out}"
