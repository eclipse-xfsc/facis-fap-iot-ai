#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 40-netpol.sh: the W-Stack's ingress NetworkPolicies (infrastructure/networkpolicy/chart,
# trust boundary TB3) for this cluster. Callers found on the cluster on 17 Dec 2026:
#   guard login provider (guard)            -> verifier
#   connectors A and B (orce, dsp-orce)     -> signer, storage, retrieval (identity),
#                                              issuer-<own tenant>, status list (iam.admin)
#   credential-admin (credential-admin)     -> issuer-org-a, status list
#   PCM Cloud account-service (wstack)      -> verifier (holder side)
#   PCM Cloud api-proxy (wstack)            -> verifier, retrieval, storage (the wallet's own calls)
#   Envoy Gateway proxies (infrastructure)  -> the chart's backends + dummy content signer
#                                              (/api/schema route)
#   NATS clients: Keycloak (NATS listener, PCM option A), PCM account-service, nats-box
# The test issuers have no route of their own: only the callers above reach them.
# Not covered by the chart (see its README): namespace wstack, the databases, OpenBao,
# egress.
#
#   40-netpol.sh [--apply]     render, apply, then check that each caller still connects
#   40-netpol.sh check         the connection checks only

. "$(dirname "$0")/lib.sh"
load_config
require_context

CHART="${FAP_DIR}/infrastructure/networkpolicy/chart"
OUT="${SITE}/out/netpol"; install -d -m 700 "${OUT}"

cat > "${OUT}/values.yaml" <<EOF
# ops/deploy (40-netpol.sh)
services:
  # the deployment repo's release labels the status list pods instance=status-list-service
  # (the chart's default, status-list-service-chart, is the local setup's)
  statusList:
    podLabels: { app.kubernetes.io/instance: status-list-service }
    port: 8080
  issuerOrgA:
    podLabels: { app.kubernetes.io/name: issuer-${ORG_A_TENANT} }
    port: 8080
  issuerOrgB:
    podLabels: { app.kubernetes.io/name: issuer-${ORG_B_TENANT} }
    port: 8080
gateway:
  extraBackends: [dummyContentSigner]
callers:
  - name: guard
    enabled: true
    to: [verifier]
    from:
      namespace: ${GUARD_NAMESPACE:-guard}
      podLabels: { app.kubernetes.io/name: facis-guard, app.kubernetes.io/component: login-provider }
  - name: dsp-connector
    enabled: true
    to: [signer, storage, retrieval, statusList]
    from:
      namespace: ${ORCE_NAMESPACE:-orce}
      podLabels: { app.kubernetes.io/name: facis-dsp-connector, app.kubernetes.io/component: dsp-orce }
  - name: dsp-connector-a-issuer
    enabled: true
    to: [issuerOrgA]
    from:
      namespace: ${ORCE_NAMESPACE:-orce}
      podLabels: { app.kubernetes.io/instance: facis-dsp-connector, app.kubernetes.io/component: dsp-orce }
  - name: dsp-connector-b-issuer
    enabled: true
    to: [issuerOrgB]
    from:
      namespace: ${ORCE_NAMESPACE:-orce}
      podLabels: { app.kubernetes.io/instance: facis-dsp-connector-b, app.kubernetes.io/component: dsp-orce }
  - name: credential-admin
    enabled: true
    to: [issuerOrgA, statusList]
    from:
      namespace: ${CREDENTIAL_ADMIN_NAMESPACE:-credential-admin}
      podLabels: { app.kubernetes.io/name: facis-credential-admin }
  - name: pcm-account-service
    enabled: true
    to: [verifier]
    from:
      namespace: ${TENANT}
      podLabels: { app.kubernetes.io/instance: account-service }
  - name: pcm-api-proxy
    enabled: true
    to: [verifier, retrieval, storage]
    from:
      namespace: ${TENANT}
      podLabels: { app.kubernetes.io/instance: api-proxy }
datastores:
  stores:
    # the W-Stack's databases run in namespace infrastructure on this cluster
    - name: cassandra
      namespace: infrastructure
      podLabels: { app.kubernetes.io/name: cassandra }
      port: 9042
      extraCallers: [{ namespace: infrastructure }]
    - name: postgresql
      namespace: infrastructure
      podLabels: { app.kubernetes.io/name: postgresql, app.kubernetes.io/instance: postgres }
      port: 5432
      # the operator of the database, the wallet's own services
      extraCallers: [{ namespace: infrastructure }, { namespace: ${TENANT} }]
    # the W-Stack's cache and pre-authorisation bridge (NEG-NET-003)
    - name: redis
      namespace: infrastructure
      podLabels: { app: redis, app.kubernetes.io/instance: redis }
      port: 6379
      extraCallers: [{ namespace: infrastructure }]
    - name: openbao
      namespace: security
      podLabels: { app.kubernetes.io/name: openbao }
      port: 8200
      # the service logins sign with their own key there (FR-IAM-008); PCM Cloud; the
      # password synchronisation; the operator that copies Secrets; the pods that write
      # a namespace's values to its store (lib.sh store_put)
      extraCallers:
        - namespace: security
        - namespace: ${ORCE_NAMESPACE:-orce}
        - namespace: ${TRINO_NAMESPACE}
        - namespace: ${GUARD_NAMESPACE:-guard}
        - namespace: ${CREDENTIAL_ADMIN_NAMESPACE:-credential-admin}
        - namespace: ${TENANT}
        - namespace: infrastructure
        - namespace: external-secrets
nats:
  clients:
    - namespace: ${KC_NAMESPACE:-keycloak}
      podLabels: { app.kubernetes.io/name: keycloak, app.kubernetes.io/component: keycloak }
    - namespace: ${TENANT}
      podLabels: { app.kubernetes.io/instance: account-service }
    - namespace: infrastructure
      podLabels: { app.kubernetes.io/component: nats-box }
EOF

# tcp_check NS SELECTOR-or-deploy HOST PORT: can a pod open a TCP connection?
tcp_check() {
  local ns="$1" target="$2" host="$3" port="$4" want="$5" got
  if kubectl -n "${ns}" exec "${target}" -- sh -c "command -v nc >/dev/null" >/dev/null 2>&1; then
    kubectl -n "${ns}" exec "${target}" -- sh -c "nc -z -w 4 ${host} ${port}" >/dev/null 2>&1 && got=open || got=closed
  elif ! kubectl -n "${ns}" exec "${target}" -- sh -c "command -v node >/dev/null" >/dev/null 2>&1; then
    kubectl -n "${ns}" exec "${target}" -- bash -c "timeout 4 bash -c 'exec 3<>/dev/tcp/${host}/${port}'" >/dev/null 2>&1 && got=open || got=closed
  else
    kubectl -n "${ns}" exec "${target}" -- node -e "
      const s=require('net').connect(${port},'${host}');s.setTimeout(4000);
      s.on('connect',()=>{console.log('open');process.exit(0)});
      s.on('timeout',()=>{console.log('closed');process.exit(1)});s.on('error',()=>{console.log('closed');process.exit(1)})" >/dev/null 2>&1 \
      && got=open || got=closed
  fi
  if [ "${got}" = "${want}" ]; then ok "${ns}/${target#*/} -> ${host%%.*}:${port} ${got}"; else warn "${ns}/${target#*/} -> ${host%%.*}:${port} ${got}, expected ${want}"; FAILS=$((FAILS+1)); fi
}

check() {
  step "connections (expected open / closed)"
  FAILS=0
  local W="${WSTACK_NAMESPACE}.svc.cluster.local"
  tcp_check guard deploy/guard-facis-guard-login "credential-verification-service.${W}" 8080 open
  tcp_check orce deploy/facis-dsp-connector-orce "signer.${W}" 8080 open
  tcp_check orce deploy/facis-dsp-connector-orce "issuer-${ORG_A_TENANT}.${W}" 8080 open
  tcp_check orce deploy/facis-dsp-connector-orce "issuer-${ORG_B_TENANT}.${W}" 8080 closed
  tcp_check orce deploy/facis-dsp-connector-b-orce "issuer-${ORG_B_TENANT}.${W}" 8080 open
  tcp_check orce deploy/facis-dsp-connector-b-orce "storage-service.${W}" 8080 open
  tcp_check orce deploy/facis-dsp-connector-b-orce "status-list-service.${W}" 8080 open
  # the Envoy proxy image has no tool to open a test connection: a short-lived busybox pod
  # with the proxy's labels stands in for it
  kubectl -n infrastructure delete pod np-probe --ignore-not-found --wait=true >/dev/null
  kubectl -n infrastructure run np-probe --image=busybox:1.37 --restart=Never \
    --labels=app.kubernetes.io/name=envoy,app.kubernetes.io/component=proxy \
    --overrides='{"spec":{"automountServiceAccountToken":false,"securityContext":{"runAsNonRoot":true,"runAsUser":1000}}}' \
    --command -- sleep 120 >/dev/null
  kubectl -n infrastructure wait --for=condition=Ready pod/np-probe --timeout=90s >/dev/null
  tcp_check infrastructure pod/np-probe "status-list-service.${W}" 8080 open
  tcp_check infrastructure pod/np-probe "dummycontentsigner.${W}" 8080 open
  tcp_check infrastructure pod/np-probe "storage-service.${W}" 8080 closed
  kubectl -n infrastructure delete pod np-probe --wait=false >/dev/null
  tcp_check "${TENANT}" deploy/api-proxy "credential-verification-service.${W}" 8080 open
  tcp_check "${TENANT}" deploy/api-proxy "credential-retrieval-service.${W}" 8080 open
  tcp_check "${TENANT}" deploy/api-proxy "storage-service.${W}" 8080 open
  tcp_check "${TENANT}" deploy/api-proxy "signer.${W}" 8080 closed
  tcp_check credential-admin deploy/credential-admin-facis-credential-admin "issuer-${ORG_A_TENANT}.${W}" 8080 open
  tcp_check credential-admin deploy/credential-admin-facis-credential-admin "status-list-service.${W}" 8080 open
  tcp_check credential-admin deploy/credential-admin-facis-credential-admin "signer.${W}" 8080 closed
  tcp_check orce deploy/orce "credential-verification-service.${W}" 8080 closed
  tcp_check orce deploy/orce "nats.infrastructure.svc.cluster.local" 4222 closed
  tcp_check "${KC_NAMESPACE:-keycloak}" sts/keycloak "nats.infrastructure.svc.cluster.local" 4222 open
  log "Keycloak NATS listener: $(kubectl -n "${KC_NAMESPACE:-keycloak}" logs sts/keycloak --since=30m 2>/dev/null | grep -ciE 'nats.*(disconnect|error)') NATS errors in the last 30 min"
  [ "${FAILS}" = 0 ] && ok "all connection checks as expected" || warn "${FAILS} unexpected"
}

if [ "${1:-}" = check ]; then check; exit 0; fi

step "render"
helm template wstack-policies "${CHART}" -f "${OUT}/values.yaml" > "${OUT}/policies.yaml"
ok "$(grep -c '^kind: NetworkPolicy' "${OUT}/policies.yaml") NetworkPolicies -> ${OUT}/policies.yaml"
if [ "${APPLY}" = 1 ]; then
  kubectl apply -f "${OUT}/policies.yaml"
  sleep 5
  check
else
  log "would apply ${OUT}/policies.yaml"
fi
