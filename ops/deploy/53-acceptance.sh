#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 53-acceptance.sh: the acceptance tests that need several roles or a second issuer, with a
# pass or fail for each criterion, over the public URLs and with the repository's scripted wallet:
#   gov   TC-GOV-001  the same data link used by two roles: other rows, other columns; none without a credential
#   acc   TC-ACC-001  wallet login through Keycloak (realm ${WALLET_REALM}), token made by Keycloak
#   ai    TC-AI-003   AI Insight: role and purpose decide
#   lake  TC-GOV-001  Trino itself: each role logs in there with a wallet and queries it; rows,
#                     columns and organisation as the policy says, whatever the SQL
#   sch   TC-SCH-001  three credential schemas published and validated
#   aud   TC-AUD-001  every audit event carries a correlation ID (after the others: it reads their events)
# Results: ${SITE}/out/acceptance/<test>.json and .log, no token or credential in them.
#
#   53-acceptance.sh [gov|acc|ai|lake|sch|aud ...] --apply     default: all

. "$(dirname "$0")/lib.sh"
load_config
require_context
# namespaces of the reference installation, unless site.env names others
: "${ORCE_NAMESPACE:=orce}" "${GUARD_NAMESPACE:=guard}" "${LOGS_NAMESPACE:=logging}" "${OPENBAO_NAMESPACE:=security}"
export WSTACK_NAMESPACE WALLET_REALM
[ "${APPLY}" = 1 ] || { log "dry run: rerun with --apply"; exit 0; }
tests=(); for a in "$@"; do case "$a" in gov|acc|ai|lake|sch|aud|months) tests+=("$a") ;; esac; done
[ "${#tests[@]}" -gt 0 ] || tests=(gov acc ai lake sch aud)
OUT="${SITE}/out/acceptance"; install -d -m 700 "${OUT}"
pids=(); tmp="$(mktemp -d)"
trap 'for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done; rm -f "${tmp}"/wallet-*.json' EXIT
fwd() { kubectl -n "$1" port-forward "svc/$2" "$3:$4" >/dev/null 2>&1 & pids+=($!)
  for _ in $(seq 1 40); do curl -s -o /dev/null "http://127.0.0.1:$3/" && return 0; sleep 0.25; done; die "no port-forward to $2"; }
fwd "${WSTACK_NAMESPACE}" "issuer-${ORG_A_TENANT}" 18194 8080; fwd "${WSTACK_NAMESPACE}" signer 18180 8080
fwd "${WSTACK_NAMESPACE}" "issuer-${ORG_B_TENANT}" 18195 8080; fwd "${WSTACK_NAMESPACE}" storage-service 18181 8080; fwd "${LOGS_NAMESPACE}" facis-logs-loki 18310 3100

export FAP_DIR OUT TMP="${tmp}" OFFERS="http://127.0.0.1:18194/offers" TOKEN_FILE="${SITE}/secrets/issuer-api-token-${ORG_A_TENANT}"
export HMAC_FILE="${SITE}/secrets/dsp-a-hmac" WALLET="${FAP_DIR}/services/guard/local/test-wallet.js" LOKI="http://127.0.0.1:18310"
export LOGIN="https://${LOGIN_HOST}" APP="https://${FAP_HOST}" KC="${KC_URL}/realms/${WALLET_REALM}" CONN_A="https://${FAP_HOST}"
export ORG_DID="did:web:${ORG_A_HOST}" ORG_B_DID="did:web:${ORG_B_HOST}" ORG_B_TENANT TENANT_HOST ORG_A_HOST ORG_B_HOST
# a period outside the analyst's first half of 2026 that holds data (53-acceptance.sh months --apply lists them)
export OUTSIDE="${OUTSIDE:-2026-12-19T00:00:00Z/2026-12-21T00:00:00Z}"
export VCT="https://${TENANT_HOST}/api/schema/FacisParticipantCredential" AGREEMENT_HEADER=agreement-ui ASSET_HEADER=asset-ui
export OFFERS_B="http://127.0.0.1:18195/offers" TOKEN_FILE_B="${SITE}/secrets/issuer-api-token-${ORG_B_TENANT}" NODE_EXTRA_CA_CERTS="${SITE}/out/lakehouse-jobs/ca.crt"
TRINO="https://$(kubectl -n "${TRINO_NAMESPACE}" get svc trino-coordinator -o jsonpath='{.status.loadBalancer.ingress[0].ip}'):8443"; export TRINO TRINO_SECRET_FILE="${SITE}/secrets/kc-client-facis-trino"
rc=0
one() { node "${KIT_DIR}/53-acceptance.js" "$1" > "${OUT}/$1.log" 2>&1 || echo "$1" >> "${tmp}/failed"; }
jobs=(); for x in "${tests[@]}"; do [ "$x" = aud ] || { one "$x" & jobs+=($!); }; done
for j in "${jobs[@]}"; do wait "$j"; done
for x in "${tests[@]}"; do [ "$x" != aud ] || { sleep 8; one aud; }; done   # the collector sends in batches
for x in "${tests[@]}"; do step "$x"; cat "${OUT}/$x.log"; done
[ ! -s "${tmp}/failed" ] || { echo; echo "not passed: $(tr '\n' ' ' < "${tmp}/failed")"; rc=1; }
exit "${rc}"
