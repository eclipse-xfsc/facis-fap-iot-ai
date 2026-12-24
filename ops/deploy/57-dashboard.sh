#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 57-dashboard.sh: the AI Insight dashboard as its page uses it, over the public socket (TC-SSO-001, TC-GOV-001,
# TC-AI-003 b): an administrator, an analyst, an analyst without the purpose ai_insight, and a page without a login.
# Each reads with its own rights; the free question passes the policy; live updates go to who may see them.
# About 2 minutes and up to 11 short requests to the language model. Nothing stays: its credentials are revoked.
#
#   57-dashboard.sh --apply     result: ${SITE}/out/acceptance/dashboard.json and .log

. "$(dirname "$0")/lib.sh"
load_config
require_context
# namespaces of the reference installation, unless site.env names others
: "${ORCE_NAMESPACE:=orce}" "${GUARD_NAMESPACE:=guard}" "${LOGS_NAMESPACE:=logging}" "${OPENBAO_NAMESPACE:=security}"
export WSTACK_NAMESPACE WALLET_REALM
[ "${APPLY}" = 1 ] || { log "dry run: rerun with --apply"; exit 0; }
OUT="${SITE}/out/acceptance"; install -d -m 700 "${OUT}"; tmp="$(mktemp -d)"
kubectl -n "${WSTACK_NAMESPACE}" port-forward "svc/issuer-${ORG_A_TENANT}" 18892:8080 >/dev/null 2>&1 & p1=$!
kubectl -n "${ORCE_NAMESPACE}" port-forward svc/facis-dsp-connector-orce 18890:1880 >/dev/null 2>&1 & p2=$!
trap 'kill "${p1}" "${p2}" 2>/dev/null || true; for f in "${tmp}"/wallet-*.json; do [ ! -e "$f" ] || : > "$f"; done' EXIT
for p in 18892 18890; do for _ in $(seq 1 40); do curl -s -o /dev/null "http://127.0.0.1:${p}/" && break; sleep 0.25; done; done
export OUT TMP="${tmp}" RUN_ID="${RUN_ID:-acc-$(date -u +%Y%m%d%H%M%S)}" OFFERS="http://127.0.0.1:18892/offers" TOKEN_FILE="${SITE}/secrets/issuer-api-token-${ORG_A_TENANT}"
export IAM_ADMIN="http://127.0.0.1:18890" IAM_ADMIN_TOKEN_FILE="${SITE}/secrets/dsp-a-admin-token" WALLET="${FAP_DIR}/services/guard/local/test-wallet.js" ORG_DID="did:web:${ORG_A_HOST}"
export LOGIN="https://${LOGIN_HOST}" APP="https://${FAP_HOST}" KC="${KC_URL}/realms/${WALLET_REALM}" SUPERSET="https://${SUPERSET_HOST}" NIFI="https://${NIFI_HOST}" TRINO="https://unused.invalid"
node "${KIT_DIR}/57-dashboard.js" dashboard 2>&1 | tee "${OUT}/dashboard.log"; exit "${PIPESTATUS[0]}"
