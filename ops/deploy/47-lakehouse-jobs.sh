#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 47-lakehouse-jobs.sh: the lakehouse jobs (silver, gold, maintenance) from the
# repository, with their own identity instead of the password in facis-lakehouse-credentials.
# After 45-service-identities.sh and 46-trino-login.sh.
#   47-lakehouse-jobs.sh [--apply]
#   47-lakehouse-jobs.sh test       runs the maintenance job's login and the silver job once
. "$(dirname "$0")/lib.sh"
load_config
require_context
L="${FAP_DIR}/infrastructure/lakehouse"; NS="${TRINO_NAMESPACE}"; OUT="${SITE}/out/lakehouse-jobs"; install -d -m 700 "${OUT}"

if [ "${1:-}" = test ]; then
  for j in silver-materializer gold-materializer; do
    kubectl -n "${NS}" create job --from="cronjob/facis-${j}" "facis-${j}-check-$(date +%H%M%S)"
  done
  exit 0
fi

step "settings and Trino's CA"
kubectl -n "${NS}" get cronjob facis-silver-materializer facis-gold-materializer facis-lakehouse-maintenance -o yaml > "${SITE}/backup/lakehouse-cronjobs-$(stamp).yaml"
kubectl -n "${NS}" get configmap facis-silver-scripts facis-gold-scripts facis-maintenance-scripts -o yaml > "${SITE}/backup/lakehouse-scripts-$(stamp).yaml"
kubectl -n "${ORCE_NAMESPACE:-orce}" get secret facis-kafka-certs -o jsonpath='{.data.ca\.crt}' | base64 -d > "${OUT}/ca.crt"
apply() { if [ "${APPLY}" = 1 ]; then kubectl apply --server-side --force-conflicts --field-manager=facis-deploy -f -; else grep -E '^(kind|  name):' | paste -sd' '; fi; }
kubectl -n "${NS}" create configmap facis-trino-ca --from-file=ca.crt="${OUT}/ca.crt" --dry-run=client -o yaml | apply
kubectl -n "${NS}" create configmap facis-lakehouse-service-identity --dry-run=client -o yaml \
  --from-literal=FACIS_SERVICE_TOKEN_URL="https://${LOGIN_HOST}/guard/service/token" \
  --from-literal=FACIS_SERVICE_BAO_ADDR=${OPENBAO_ADDR} \
  --from-literal=FACIS_SERVICE_BAO_ROLE="${ORG_A_TENANT}-svc-lakehouse-jobs" \
  --from-literal=FACIS_SERVICE_KEY="${WSTACK_NAMESPACE}/${ORG_A_TENANT}/svc-lakehouse-jobs" \
  --from-literal=FACIS_TRINO_HOST=trino-coordinator-default-headless.${TRINO_NAMESPACE}.svc.cluster.local \
  --from-literal=FACIS_TRINO_PORT=8443 | apply

step "scripts and jobs"
cm() { local n="$1" a=() f; shift; for f in "$@"; do a+=(--from-file="${f}=${L}/${f}"); done
  kubectl -n "${NS}" create configmap "${n}" "${a[@]}" --dry-run=client -o yaml | apply; }
cm facis-silver-scripts materialize_silver.py setup_lakehouse.py
cm facis-gold-scripts materialize_gold.py setup_lakehouse.py
cm facis-maintenance-scripts maintain_lakehouse.py materialize_gold.py materialize_silver.py setup_lakehouse.py
for f in silver-materializer gold-materializer lakehouse-maintenance; do apply < "${L}/${f}-cronjob.yaml"; done
