#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 62-openbao.sh: NFR-ICAM-01, secrets from OpenBao. Gives the namespaces guard, orce and
# credential-admin their own OpenBao store, then moves the Secrets the workloads use there.
#
#   62-openbao.sh zones   [--apply]  per namespace the XFSC zone chart (deployment repo,
#                                    INFRA/app-management/app-namespace) with the namespace's
#                                    existing name: KV mount <ns>/system, SecretStore "openbao"
#                                    (read-only identity), writer identity <ns>-resource-provisioner.
#                                    Done by the central provisioner of the OpenBao chart: no
#                                    root token. The zone's service token stays in OpenBao.
#   62-openbao.sh move    [--apply]  the Secrets the steps made (apply_secret): their current
#                                    values go to <ns>/system/<name> and an ExternalSecret of the
#                                    same name makes them. The Secrets of the guard and connector
#                                    charts: 30-guard.sh and 34-connectors.sh switch them
#                                    (externalSecrets.*) once the store exists; this stage runs them.
#   62-openbao.sh check              read-only: which Secrets the workloads use are not made by
#                                    the operator (the list of 59-config-review.sh secrets).
#
# Not moved: keycloak/keycloak and keycloak/keycloak-postgresql (the shared Keycloak's chart),
# orce/facis-kafka-certs (written by the Stackable certificate job), and the two Secrets the
# W-Stack charts render themselves in ${WSTACK_NAMESPACE} (state signing key, nonce secret).
# Values never reach a command line or a log: they cross pipes only (lib.sh store_put).
. "$(dirname "$0")/lib.sh"
load_config
require_context

STAGE="${1:-check}"
ZONES="${OPENBAO_ZONES:-guard orce credential-admin}"
DEP="${DEP_DIR}"; ZCHART="${DEP}/INFRA/app-management/app-namespace"

stage_zones() {
  need_file "${ZCHART}/Chart.yaml"
  local ns
  for ns in ${ZONES}; do
    step "zone ${ns}: mount ${ns}/system, SecretStore openbao"
    run helm upgrade --install "${ns}-namespace" "${ZCHART}" -n "${ns}" \
      --set targetNamespace.create=false --set "targetNamespace.name=${ns}" \
      --set "openbao.storeMountPath=${ns}/system" \
      --set "openbao.resourceProvisioner.engineMountPrefix=${ns}" \
      --set "openbao.resourceProvisioner.serviceAccount.name=${ns}-resource-provisioner" \
      --set openbao.resourceProvisioner.serviceToken.period=0 \
      --set openbao.bootstrapProvisioner.image.repository=quay.io/openbao/openbao \
      --set "openbao.bootstrapProvisioner.image.tag=${OPENBAO_IMAGE##*:}" \
      --set clusterSecretStore.enabled=false --set externalSecret.enabled=false \
      --wait=hookOnly --timeout 10m
    [ "${APPLY}" != 1 ] || kubectl -n "${ns}" wait --for=condition=Ready secretstore/openbao --timeout=120s
  done
}

# move NS NAME: the current values of Secret NAME into the store, then the ExternalSecret.
move() {
  local ns="$1" name="$2"
  if ! kubectl -n "${ns}" get secret "${name}" >/dev/null 2>&1; then warn "${ns}/${name}: no such Secret"; return; fi
  if kubectl -n "${ns}" get externalsecret "${name}" >/dev/null 2>&1; then ok "${ns}/${name}: already from OpenBao"; return; fi
  if [ "${APPLY}" != 1 ]; then log "would move ${ns}/${name} ($(kubectl -n "${ns}" get secret "${name}" -o json | jq -r '.data | keys | join(",")'))"; return; fi
  kubectl -n "${ns}" get secret "${name}" -o json | jq -c '.data | map_values(@base64d)' | store_put "${ns}" "${name}"
  external_secret "${ns}" "${name}"
}

stage_move() {
  for ns in ${ZONES} "${WSTACK_NAMESPACE}"; do has_store "${ns}" || [ "${APPLY}" != 1 ] || die "${ns} has no store: run the zones stage first"; done
  step "Secrets made by the steps"
  move credential-admin credential-admin
  move guard guard-clients
  for t in "${ORG_A_TENANT}" "${ORG_B_TENANT}" "${TENANT}"; do move "${WSTACK_NAMESPACE}" "issuer-${t}-api"; done
  local n
  for n in facis-apisix-oidc facis-apisix-decision-hmac facis-orce-admin orce-editor-admin facis-ai-insight-secrets; do move "${ORCE_NAMESPACE:-orce}" "${n}"; done
  for n in $(kubectl -n "${ORCE_NAMESPACE:-orce}" get secret -o name | sed -n 's#^secret/\(facis-service-.*\)#\1#p'); do move "${ORCE_NAMESPACE:-orce}" "${n}"; done
  step "Secrets of the guard and connector charts"
  run "${KIT_DIR}/30-guard.sh" install $([ "${APPLY}" = 1 ] && echo --apply)
  run "${KIT_DIR}/34-connectors.sh" both $([ "${APPLY}" = 1 ] && echo --apply)
}

stage_check() {
  step "Secrets the workloads use, not made by the External Secrets Operator"
  local tmp; tmp="$(mktemp -d)"
  for n in "${ORCE_NAMESPACE:-orce}" guard "${WSTACK_NAMESPACE}" "${TENANT}" credential-admin "${KC_NAMESPACE}"; do
    kubectl -n "$n" get deploy,sts,job,cronjob -o json | jq -r --arg n "$n" '[.. | objects | (.secretKeyRef?.name, .secretRef?.name, .secretName?, (.secret? | objects | .name))] | map(select(type == "string")) | unique[] | $n + " " + .'
  done | sort -u > "${tmp}/used"
  kubectl get secret -A -o json | jq -r '.items[] | select(.type != "kubernetes.io/tls" and .type != "helm.sh/release.v1") | .metadata.namespace + " " + .metadata.name + " " + (if any(.metadata.ownerReferences[]?; .kind == "ExternalSecret") then "eso" else "other" end)' | sort -u > "${tmp}/all"
  awk 'NR == FNR {u[$1 " " $2] = 1; next} (($1 " " $2) in u) && $3 == "other" {print "  " $1 "/" $2}' "${tmp}/used" "${tmp}/all"
  log "$(kubectl get externalsecret -A --no-headers | wc -l) ExternalSecrets, not ready: $(kubectl get externalsecret -A -o json | jq -r '[.items[] | select([.status.conditions[]? | select(.type == "Ready" and .status == "True")] | length == 0) | .metadata.namespace + "/" + .metadata.name] | join(" ") | if . == "" then "none" else . end')"
}

case "${STAGE}" in
  zones|move|check) "stage_${STAGE}" ;;
  *) die "usage: $0 zones|move|check [--apply]" ;;
esac
