#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 52-tc-sso.sh: rehearsal of the wallet login (TC-SSO-001, TC-GOV-001) with the repository's
# scripted wallet (services/guard/local/test-wallet.js), over the public URLs only, as a phone
# would: receive a role credential, log in to AI Insight, call the protected APIs with the token.
# The offer comes from issuer-${ORG_A_TENANT}'s API (credential-admin does the same for a person).
# It does not replace the acceptance run with a real wallet.
#
#   REVOKE=1 ROLES=data_analyst 52-tc-sso.sh --apply   TC-IAM-005: logs in, revokes that credential,
#                               then the same wallet must be refused, and the next credential accepted
#   52-tc-sso.sh --apply        roles: ROLES="data_analyst administrator operator" (operator must be refused)

. "$(dirname "$0")/lib.sh"
load_config
require_context
# namespaces of the reference installation, unless site.env names others
: "${ORCE_NAMESPACE:=orce}" "${GUARD_NAMESPACE:=guard}" "${LOGS_NAMESPACE:=logging}" "${OPENBAO_NAMESPACE:=security}"
export WSTACK_NAMESPACE WALLET_REALM
[ "${APPLY}" = 1 ] || { log "dry run: rerun with --apply"; exit 0; }
OUT="${SITE}/out/tc-sso"; install -d -m 700 "${OUT}"
PORT=18194
kubectl -n "${WSTACK_NAMESPACE}" port-forward "svc/issuer-${ORG_A_TENANT}" "${PORT}:8080" >/dev/null 2>&1 & PF=$!
# the wallets hold valid credentials (an administrator's too): never kept
PF2=
if [ "${REVOKE:-0}" = 1 ]; then
  kubectl -n "${WSTACK_NAMESPACE}" port-forward svc/status-list-service 18195:8080 >/dev/null 2>&1 & PF2=$!
  export REVOKE STATUS_API="http://127.0.0.1:18195" STATUS_TENANT="${ORG_A_TENANT}"
fi
trap 'kill ${PF} ${PF2} 2>/dev/null || true; rm -f "${OUT}"/wallet-*.json' EXIT
for _ in $(seq 1 40); do curl -fs -o /dev/null "http://127.0.0.1:${PORT}/healthz" && break; sleep 0.5; done
export HMAC_FILE="${SITE}/secrets/dsp-a-hmac" OFFERS="http://127.0.0.1:${PORT}/offers" TOKEN_FILE="${SITE}/secrets/issuer-api-token-${ORG_A_TENANT}"
export WALLET="${FAP_DIR}/services/guard/local/test-wallet.js" OUT LOGIN="https://${LOGIN_HOST}" KC="${KC_URL}/realms/${WALLET_REALM}" APP="https://${FAP_HOST}" ORG_DID="did:web:${ORG_A_HOST}"
# the data calls need an agreement finalised with connector A as provider: the last B->A one of 51-tc-dcp.sh
export AGREEMENT="${AGREEMENT:-$(cat "${SITE}"/out/51-tc-dcp-main*.log 2>/dev/null | grep -oE 'B->A negotiate.*agr-[0-9a-f]+' | tail -1 | grep -oE 'agr-[0-9a-f]+')}"
step "wallet login over the public URLs"
pids=(); rc=0
for r in ${ROLES:-data_analyst administrator operator}; do node "${KIT_DIR}/52-tc-sso.js" "$r" > "${OUT}/$r.log" 2>&1 & pids+=($!); done
for p in "${pids[@]}"; do wait "$p" || rc=1; done
for r in ${ROLES:-data_analyst administrator operator}; do echo; cat "${OUT}/$r.log"; done
exit "${rc}"
