#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 44-live-suite.sh: the repository's live negative suite (ops/negative) against this cluster's
# services, and its report on the test hub (https://${DEMO_HOST}, page "Live results").
#
#   44-live-suite.sh run [--apply]       play every live case (logins, lockouts, revocations of its
#                                        own credentials, short outages): not during a demonstration
#   44-live-suite.sh publish [--apply]   publish the last reports on the hub (no restart needed)
#
# Runs the suite of this checkout (${FAP_DIR}/ops/negative). Working folder ${SITE}/live-suite:
# guard.env and dsp.env (targets: the guard trusts the roles of ${ORG_A_TENANT}, the connector
# the participants of ${TENANT}; ISSUER_TOKEN_FILE names the issuer's API token file,
# GATEWAY_NAMESPACE / GATEWAY_POD_LABELS the ingress controller, OUTAGE_SETTLE_SECONDS the wait
# after an outage starts), py (PyYAML), reports. Those target settings need the suite to read
# them (docs/deployment-overview.md, "Required repository changes").

. "$(dirname "$0")/lib.sh"
load_config
require_context
STAGE="${1:-}"; L="${SITE}/live-suite"; NS="${TEST_HUB_NAMESPACE:-test-hub}"
need_file "${L}/guard.env"; need_file "${L}/dsp.env"
export PYTHONPATH="${L}/py" PYTHONUNBUFFERED=1

case "${STAGE}" in
  run)
    [ "${APPLY}" = 1 ] || { log "dry run: rerun with --apply"; exit 0; }
    cd "${FAP_DIR}"; rc=0
    # one after the other: a run ends the outages of any other run
    python3 ops/negative/run.py --target "${L}/guard.env" --only guard,oauth,exposure,network --report "${L}/reports/guard" || rc=1
    python3 ops/negative/run.py --target "${L}/dsp.env" --only dsp --report "${L}/reports/dsp" || rc=1
    exit "${rc}" ;;
  publish)
    python3 "${KIT_DIR}/44-live-report.py" "${L}" "${FAP_HOST}" > "${L}/reports/hub.json"
    jq -c .counts "${L}/reports/hub.json"
    [ "${APPLY}" = 1 ] || { log "would publish it"; exit 0; }
    kubectl -n "${NS}" create configmap test-hub-live-report --from-file=report.json="${L}/reports/hub.json" --dry-run=client -o yaml | kubectl apply -f - ;;
  *) die "usage: 44-live-suite.sh run|publish [--apply]" ;;
esac
