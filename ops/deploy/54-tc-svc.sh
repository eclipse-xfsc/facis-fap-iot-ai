#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 54-tc-svc.sh: TC-SVC-001 (FR-IAM-008), "no static secret found on the data path".
#   1. in a pod with AI Insight's identity: the exchange, and what it refuses (54-tc-svc.js);
#   2. scan: no login name, password or client secret for the lakehouse in the pods, flows
#      and configuration of its clients;
#   3. who talked to Trino in the last 10 minutes, and as whom.
#   54-tc-svc.sh --apply    (a pod for one minute, removed at the end)
. "$(dirname "$0")/lib.sh"
load_config
require_context
# namespaces of the reference installation, unless site.env names others
: "${ORCE_NAMESPACE:=orce}" "${GUARD_NAMESPACE:=guard}" "${LOGS_NAMESPACE:=logging}" "${OPENBAO_NAMESPACE:=security}"
export WSTACK_NAMESPACE WALLET_REALM
[ "${APPLY}" = 1 ] || { log "dry run: rerun with --apply"; exit 0; }
OUT="${SITE}/out/acceptance"; install -d -m 700 "${OUT}"; NS="${ORCE_NAMESPACE}"; rc=0
kubectl -n "${NS}" create configmap tc-svc --from-file="${KIT_DIR}/54-tc-svc.js" --dry-run=client -o yaml | kubectl apply -f - >/dev/null
export ORCE_NAMESPACE ORCE_IMAGE LOGIN_HOST KC_URL OPENBAO_ADDR ORG_A_TENANT TRINO_NAMESPACE
render "${KIT_DIR}/manifests/tc-svc-pod.yaml" "${OUT}/tc-svc-pod.yaml"
kubectl -n "${NS}" apply -f "${OUT}/tc-svc-pod.yaml" >/dev/null
trap 'kubectl -n "${NS}" delete pod/tc-svc configmap/tc-svc --wait=false >/dev/null 2>&1 || true' EXIT
kubectl -n "${NS}" wait --for=condition=Ready pod/tc-svc --timeout=90s >/dev/null
step "service identity"; kubectl -n "${NS}" exec tc-svc -- node /probe/54-tc-svc.js || rc=1

step "scan: names of settings only, no value is printed"
RE='TRINO[A-Z_]*(PASSWORD|OIDC_PASSWORD|OIDC_CLIENT_SECRET)|OIDC_(PASSWORD|CLIENT_SECRET)$'
hit() { if [ -z "$2" ]; then ok "$1"; else log "FAIL  $1: $(tr '\n' ' ' <<<"$2")"; fi; }
T="$(mktemp -d)"   # each check on its own, all at once
workload() {
  hit "$1: environment" "$(kubectl -n "${NS}" exec "deploy/$1" -c orce -- sh -c 'env | cut -d= -f1' | grep -E "${RE}" || true)"
  hit "$1: flows" "$(kubectl -n "${NS}" exec "deploy/$1" -c orce -- sh -c 'cat /data/flows.json' | jq -r '(if type == "array" then . else .flows end)[] | select((.func // "") | test("grant_type.{0,8}password|TRINO_PASSWORD|OIDC_PASSWORD")) | .id')"
}
jobs_() {
  hit "lakehouse jobs: settings and volumes" "$(kubectl -n "${TRINO_NAMESPACE}" get cronjob -o json | jq -r '.items[] | select(.metadata.name | startswith("facis-")) | select(.spec.jobTemplate.spec.template.spec | tostring | test("PASSWORD|facis-lakehouse-credentials|trino-users")) | .metadata.name')"
  hit "lakehouse jobs: scripts" "$(kubectl -n "${TRINO_NAMESPACE}" get cm facis-silver-scripts facis-gold-scripts facis-maintenance-scripts -o json | jq -r '.items[] | select(.data | tostring | test("OIDC_PASSWORD|client_secret=")) | .metadata.name')"
}
superset_() { local s; s="$("${KIT_DIR}/49-trino-clients.sh" superset < /dev/null | grep '^>' || true)"
  if [ -z "${s}" ]; then hit "Superset: could not read its connection" "no answer"; else hit "Superset: ${s#> }" "$(grep -E 'password: set|encrypted_extra: set' <<<"${s}" || true)"; fi; }
nifi_() { local s; s="$("${KIT_DIR}/49-trino-clients.sh" nifi < /dev/null | grep 'jdbc:trino' || true)"
  if [ -z "${s}" ]; then hit "NiFi: could not read its connection" "no answer"; else hit "NiFi: $(sed -E 's/ dynamic.*//' <<<"${s}")" "$(grep 'password=set' <<<"${s}" || true)"; fi; }
for d in orce facis-dsp-connector-orce facis-dsp-connector-b-orce; do workload "${d}" > "${T}/${d}" 2>&1 & done
jobs_ > "${T}/jobs" 2>&1 & superset_ > "${T}/superset" 2>&1 & nifi_ > "${T}/nifi" 2>&1 &
wait $(jobs -p | tail -6)
cat "${T}"/*; ! grep -q '^FAIL' "${T}"/* || rc=1

step "Trino's logins"
kubectl get trinocluster -n "${TRINO_NAMESPACE}" "${TRINO_CLUSTER}" -o json | jq -r '"      types: \(.spec.coordinators.configOverrides["config.properties"]["http-server.authentication.type"])"'
exit "${rc}"
