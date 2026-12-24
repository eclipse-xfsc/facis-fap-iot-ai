#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 38-ingress.sh: the platform Ingresses in namespace ${ORCE_NAMESPACE}, from the repository's
# infrastructure/ingress files, unchanged except for two fields set per site: every rule's
# host and the TLS Secret.
#   - https://${FAP_HOST}: the shared ORCE (AI Insight UI and API, simulation API),
#     connector A (/dsp, /iam, /api/data, .well-known), APISIX (/lakehouse), and the blocks
#     that refuse /iam/admin, the simulation's control calls and /dsp/metrics on the public
#     host (in-cluster callers are unaffected).
#   - https://${CONN_B_HOST}: connector B (facis-ingress-dsp-b.yaml) with the same blocks.
# Left out: the Superset Ingress (an existing data-lake service). Hosts set up elsewhere:
# ${LOGIN_HOST} (30), ${ADMIN_HOST} (33), the W-Stack tenants and the wallet (20, 23).
# With CERT_ISSUER set, cert-manager makes the TLS Secrets (one annotation per host).
#
#   38-ingress.sh [--apply]

. "$(dirname "$0")/lib.sh"
load_config
require_context

NS="${ORCE_NAMESPACE:-orce}"
SRC="${FAP_DIR}/infrastructure/ingress"
OUT="${SITE}/out/ingress"; install -d -m 700 "${OUT}"
FAP_TLS_SECRET="${FAP_TLS_SECRET:-facis-wild}"
CONN_B_TLS_SECRET="${CONN_B_TLS_SECRET:-${FAP_TLS_SECRET}}"
CERT_ISSUER="${CERT_ISSUER:-}"

# for_site HOST SECRET FILE...: the files as JSON, with HOST in every rule and TLS entry
# and SECRET as the TLS Secret; the first Ingress gets the cert-manager annotation.
for_site() {
  local host="$1" secret="$2" f; shift 2
  for f in "$@"; do need_file "${SRC}/${f}"; done
  for f in "$@"; do kubectl create --dry-run=client -o json -f "${SRC}/${f}"; done \
    | jq -s --arg h "${host}" --arg s "${secret}" --arg ci "${CERT_ISSUER}" --arg ns "${NS}" '
        [.[] | if .kind == "List" then .items[] else . end]
        | map(.metadata.namespace = $ns
              | .metadata.labels["app.kubernetes.io/part-of"] = "facis-deploy"
              | .spec.rules |= map(.host = $h)
              | if .spec.tls then .spec.tls |= map(.hosts = [$h] | .secretName = $s) else . end)
        | if $ci != "" then .[0].metadata.annotations["cert-manager.io/cluster-issuer"] = $ci else . end
        | .[]'
}

step "Ingresses for ${FAP_HOST} (TLS ${FAP_TLS_SECRET})"
for_site "${FAP_HOST}" "${FAP_TLS_SECRET}" facis-ingress.yaml facis-ingress-iam-admin-block.yaml \
  facis-ingress-simulation-control-block.yaml facis-ingress-metrics-block.yaml \
  facis-ingress-aiinsight-rewrite.yaml facis-ingress-aiinsight-legacy-redirect.yaml \
  facis-ingress-uibuilder-vendor.yaml facis-ingress-apisix.yaml > "${OUT}/fap.json"
step "Ingresses for ${CONN_B_HOST} (TLS ${CONN_B_TLS_SECRET})"
for_site "${CONN_B_HOST}" "${CONN_B_TLS_SECRET}" facis-ingress-dsp-b.yaml > "${OUT}/dsp-b.json"
ok "$(jq -s length "${OUT}/fap.json") + $(jq -s length "${OUT}/dsp-b.json") Ingresses in ${OUT}"

step "apply"
for f in fap dsp-b; do
  run kubectl apply --server-side --field-manager=facis-deploy -f "${OUT}/${f}.json"   # DIFF=1: compared only
done
[ "${APPLY}" = 1 ] && kubectl -n "${NS}" get ingress \
  -o custom-columns=NAME:.metadata.name,HOSTS:.spec.rules[*].host,ADDRESS:.status.loadBalancer.ingress[0].ip
true
