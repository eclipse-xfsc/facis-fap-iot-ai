#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 34-connectors.sh: the two DSP connectors of TC-DCP-001, both in namespace orce (the
# guard chart's policy engine admits only that namespace, templates/networkpolicy.yaml):
#   A  release facis-dsp-connector    (the name infrastructure/ingress/facis-ingress.yaml
#      routes to: https://${FAP_HOST}/dsp, /iam, /api/data), participant ${ORG_A_TENANT}
#   B  release facis-dsp-connector-b  https://${CONN_B_HOST} (its own Ingress, 37-ingress.sh),
#      participant ${ORG_B_TENANT}
# Each: its own ORCE (chart's dedicatedOrce), Postgres, state PVC; identity from its W-Stack
# tenant (key ${WSTACK_NAMESPACE}/<tenant>/eckey); participant credentials from the federation
# issuer did:web:${TENANT_HOST}; role credentials of its organisation from issuer-<tenant>;
# negotiation permits from the guard's policy engine. Data from the cluster's Trino and
# Kafka (the chart defaults are this cluster's load balancers).
#
#   34-connectors.sh [a|b|both] [--apply]

. "$(dirname "$0")/lib.sh"
load_config
require_context

WHICH="${1:-both}"
NS="${ORCE_NAMESPACE:-orce}"
CHART="${FAP_DIR}/services/dsp-connector/helm/facis-dsp-connector"
OUT="${SITE}/out/connectors"; install -d -m 700 "${OUT}"
W="${WSTACK_NAMESPACE}.svc.cluster.local"

connector() { # id release tenant public-url
  local id="$1" rel="$2" t="$3" url="$4" s
  step "connector ${id^^}: release ${rel}, tenant ${t}, ${url}"
  # the gateway's signed decisions (PR #51): APISIX only fronts connector A (37-apisix.sh)
  local sig=(); [ "${id}" != a ] || sig=(--set-file "dsp.decisionHmacSecret=$(secret_file facis-decision-hmac)")
  for s in hmac pg-password admin-token orce-admin-token; do secret_file "dsp-${id}-${s}" >/dev/null; done
  cat > "${OUT}/values-${id}.yaml" <<EOF
# ops/deploy (34-connectors.sh), connector ${id^^}. No secret value here.
dedicatedOrce:
  kafkaCertsSecret: facis-kafka-certs
  rdkafkaPatchConfigMap: facis-orce-rdkafka-patch
  extraEnv:
    # Trino's certificate is signed by the Stackable CA, the one in facis-kafka-certs
    - name: NODE_EXTRA_CA_CERTS
      value: /etc/kafka-certs/ca.crt
orceFlowDeploy:
  enabled: true
dspStatePvc:
  name: ${rel}-state
dsp:
  # a pull link lives no longer than the revocation bound of FR-IAM-005 (5 min)
  defaultTtlSeconds: 300
  dataApiBaseUrl: ${url}
  iam:
    enforce: enforce
    audience: ${url}
    trustedIssuers: did:web:${TENANT_HOST}
    participantVct: https://${TENANT_HOST}/api/schema/FacisParticipantCredential
    catalogueMode: verified
    statusListBitOrder: lsb   # status list service 1.6.0 and later (20-wstack.sh)
    policyUrl: ${POLICY_ENGINE_URL}
    issuerUrl: http://issuer-${t}.${W}:8080
    statusUrl: http://status-list-service.${W}:8080
    roleIssuer: did:web:${t}.${ZONE}
    wallet:
      cryptoUrl: http://signer.${W}:8080
      storageUrl: http://storage-service.${W}:8080
      retrievalUrl: http://credential-retrieval-service.${W}:8080
      tenant: ${t}
      account: ${t}
      keyNamespace: ${WSTACK_NAMESPACE}
      keyGroup: ${t}
      key: eckey
  trino:
    # a name Trino's certificate carries (trino-coordinator.stackable... is not in it)
    url: https://trino-coordinator-default-headless.${TRINO_NAMESPACE}.svc.cluster.local:8443
  # its login to Trino: its own FapServiceCredential, no password (45-service-identities.sh)
  serviceIdentity:
    tokenUrl: https://${LOGIN_HOST}/guard/service/token
    credentialSecret: facis-service-dsp-connector-${t}
    openbao:
      address: ${OPENBAO_ADDR}
      role: ${t}-svc-dsp-connector
      key: ${WSTACK_NAMESPACE}/${t}/svc-dsp-connector
EOF
  ok "${OUT}/values-${id}.yaml"
  local sec=(--set-file "dsp.hmacSecret=${SITE}/secrets/dsp-${id}-hmac"
    --set-file "dsp.pg.password=${SITE}/secrets/dsp-${id}-pg-password"
    --set-file "dsp.iam.adminToken=${SITE}/secrets/dsp-${id}-admin-token"
    --set-file "dsp.iam.issuerToken=${SITE}/secrets/issuer-api-token-${t}"
    --set-file "dedicatedOrce.adminToken=${SITE}/secrets/dsp-${id}-orce-admin-token" "${sig[@]}")
  local es=()
  if chart_store "${NS}"; then
    # NFR-ICAM-01: the chart's Secrets go to OpenBao (values rendered by the chart; the
    # plain settings stay in the ConfigMap <rel>-dsp-settings), made by the operator
    step "connector ${id^^}: secrets to OpenBao"
    local all settings
    all="$(helm template "${rel}" "${CHART}" -n "${NS}" -f "${OUT}/values-${id}.yaml" "${sec[@]}" \
      --show-only templates/orce-secret.yaml --show-only templates/orce-admin-secret.yaml | kubectl create --dry-run=client -o json -f -)"
    settings="$(helm template "${rel}" "${CHART}" -n "${NS}" -f "${OUT}/values-${id}.yaml" "${sec[@]}" --set dsp.renderSecret=false \
      --show-only templates/orce-settings.yaml | kubectl create --dry-run=client -o json -f - | jq -c '[.data // {} | keys[]]')"
    store_rendered "${NS}" "${rel}-dsp-secrets" "${settings}" <<<"${all}"
    store_rendered "${NS}" "${rel}-orce-admin" <<<"${all}"
    es=(--set dsp.renderSecret=false --set dedicatedOrce.renderAdminSecret=false
      --set externalSecrets.enabled=true --set externalSecrets.secretStoreRef.name=openbao
      --set "externalSecrets.dspSecrets.remoteKey=${rel}-dsp-secrets" --set "externalSecrets.orceAdmin.remoteKey=${rel}-orce-admin")
  fi
  run helm upgrade --install "${rel}" "${CHART}" -n "${NS}" -f "${OUT}/values-${id}.yaml" "${sec[@]}" "${es[@]}" \
    --set "orceFlowDeploy.jobImage.repository=${ORCE_IMAGE%%:*}" --set "orceFlowDeploy.jobImage.tag=${ORCE_IMAGE#*:}" \
    --wait --timeout 25m
  # Helm leaves a key that the chart no longer has in an existing Secret (stringData)
  [ "${#es[@]}" -gt 0 ] || run kubectl -n "${NS}" patch secret "${rel}-dsp-secrets" --type=merge -p '{"data":{"DSP_TRINO_PASSWORD":null,"DSP_TRINO_USER":null}}'
  # the chart restarts ORCE itself when its settings or secrets change (checksum annotations)
  run kubectl -n "${NS}" rollout status "deploy/${rel}-orce" --timeout=15m
  # The chart ships contracts.json (the ODRL templates of the agreements) but does not mount
  # it before PR #50: add it to the datasets ConfigMap. To remove once the sources have #50.
  if ! grep -q 'contracts.json' "${CHART}/templates/orce-datasets-configmap.yaml"; then
    if [ "${APPLY}" = 1 ]; then
      jq -n --rawfile c "${CHART}/files/orce-config/contracts.json" '{data: {"contracts.json": $c}}' > "${OUT}/contracts-patch.json"
      kubectl -n "${NS}" patch configmap "${rel}-orce-datasets" --type merge --patch-file "${OUT}/contracts-patch.json"
    else log "would add contracts.json to ConfigMap ${rel}-orce-datasets"; fi
  fi
}

need_file "${SITE}/secrets/kafka-client/tls.key"   # 35-orce.sh kafka-certs
case "${WHICH}" in
  a|both) connector a facis-dsp-connector "${ORG_A_TENANT}" "https://${FAP_HOST}" ;;&
  b|both) connector b facis-dsp-connector-b "${ORG_B_TENANT}" "https://${CONN_B_HOST}" ;;
  a) ;;
  *) die "usage: 34-connectors.sh [a|b|both] [--apply]" ;;
esac
