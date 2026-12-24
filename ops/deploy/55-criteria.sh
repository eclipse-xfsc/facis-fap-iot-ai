#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 55-criteria.sh: the acceptance sub-cases that 51 to 54 do not cover, with a pass or fail for each:
#   pcm       TC-PCM-001, TC-IAM-005 a, TC-SSO-001 a and c: a new user registers in PCM Cloud, receives the
#             five role credentials there and logs in from it to every application; then declines there
#   adminapi  FR-IAM-005: the connector's administration API for role offers
#   change    TC-IAM-005 b, c: another role (reissued, old one revoked), then revoked after a login, measured
#   declined  TC-SSO-001 c: a wallet that declines, or never answers
#   misuse    TC-SSO-001 d: replayed, wrong nonce, wrong verifier, wrong key, at every application through Keycloak
#   tokens    TC-ACC-001 c, TC-GOV-001 c: tokens that are not good, at AI Insight, the gateway and Trino.
#             Needs an expired token: 53-acceptance.sh gov, 7 minutes before
#   rights    FR-DL-011: a purpose that is not for reading; organisation B; one person's reports
#   prompts   TC-AI-003 b: size and number of prompts (about 12 requests to the language model)
#   personal  NFR-ICAM-04: the claims of an issued role credential, and what a login discloses
#   events    TC-AUD-001: last, it reads the events of the others (SINCE=<ISO time> to look further back)
# Nothing is restarted. What stays: one PCM Cloud account per run of pcm (acc-<date>, its password is not kept)
# with five revoked test credentials.
# Every credential given here is revoked at the end. Accounts made in Superset are removed.
# Results: ${SITE}/out/acceptance/<test>.json and .log, no token or credential in them.
#
#   55-criteria.sh [pcm|adminapi|change|declined|misuse|tokens|rights|prompts|personal|events ...] --apply     default: all

. "$(dirname "$0")/lib.sh"
load_config
require_context
# namespaces of the reference installation, unless site.env names others
: "${ORCE_NAMESPACE:=orce}" "${GUARD_NAMESPACE:=guard}" "${LOGS_NAMESPACE:=logging}" "${OPENBAO_NAMESPACE:=security}"
export WSTACK_NAMESPACE WALLET_REALM
[ "${APPLY}" = 1 ] || { log "dry run: rerun with --apply"; exit 0; }
tests=(); for a in "$@"; do case "$a" in pcm|adminapi|change|declined|misuse|tokens|rights|prompts|personal|events) tests+=("$a") ;; esac; done
[ "${#tests[@]}" -gt 0 ] || tests=(pcm adminapi change declined tokens rights prompts personal misuse events)
OUT="${SITE}/out/acceptance"; install -d -m 700 "${OUT}"
pids=(); tmp="$(mktemp -d)"
trap 'for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done; for f in "${tmp}"/wallet-*.json; do [ ! -e "$f" ] || : > "$f"; done' EXIT
fwd() { kubectl -n "$1" port-forward "svc/$2" "$3:$4" >/dev/null 2>&1 & pids+=($!)
  for _ in $(seq 1 40); do curl -s -o /dev/null "http://127.0.0.1:$3/" && return 0; sleep 0.25; done; die "no port-forward to $2"; }
fwd "${ORCE_NAMESPACE}" facis-dsp-connector-orce 18880 1880; fwd "${GUARD_NAMESPACE}" guard-facis-guard-policy 18881 8181; fwd "${LOGS_NAMESPACE}" facis-logs-loki 18310 3100; fwd "${WSTACK_NAMESPACE}" "issuer-${ORG_A_TENANT}" 18882 8080; fwd "${WSTACK_NAMESPACE}" "issuer-${ORG_B_TENANT}" 18883 8080

export FAP_DIR OUT TMP="${tmp}" RUN_ID="${RUN_ID:-acc-$(date -u +%Y%m%d%H%M%S)}" IAM_ADMIN="http://127.0.0.1:18880" POLICY="http://127.0.0.1:18881" LOKI="http://127.0.0.1:18310" OFFERS="http://127.0.0.1:18882/offers" OFFERS_B="http://127.0.0.1:18883/offers" TOKEN_FILE_B="${SITE}/secrets/issuer-api-token-${ORG_B_TENANT}" ORG_B_DID="did:web:${ORG_B_HOST}" TOKEN_FILE="${SITE}/secrets/issuer-api-token-${ORG_A_TENANT}"
export IAM_ADMIN_TOKEN_FILE="${SITE}/secrets/dsp-a-admin-token" HMAC_FILE="${SITE}/secrets/dsp-a-hmac" PCM_PASSWORD_FILE="${SITE}/secrets/demo-wallet-password"
export WALLET="${FAP_DIR}/services/guard/local/test-wallet.js" ORG_DID="did:web:${ORG_A_HOST}" ROLE_VCTS="https://${ORG_A_HOST}/api/schema/FapIotAiRoleCredential"
export LOGIN="https://${LOGIN_HOST}" APP="https://${FAP_HOST}" KC="${KC_URL}/realms/${WALLET_REALM}" PCM="https://${WALLET_HOST}" PCM_KC="${KC_URL}/realms/${TENANT}"
export SUPERSET="https://${SUPERSET_HOST}" NIFI="https://${NIFI_HOST}" NODE_EXTRA_CA_CERTS="${SITE}/out/lakehouse-jobs/ca.crt"
TRINO="https://$(kubectl -n "${TRINO_NAMESPACE}" get svc trino-coordinator -o jsonpath='{.status.loadBalancer.ingress[0].ip}'):8443"; export TRINO TRINO_SECRET_FILE="${SITE}/secrets/kc-client-facis-trino"
# the gateway reads an agreement of which connector A is the provider: the last one of 51-tc-dcp.sh main
AGREEMENT="${AGREEMENT:-$(jq -r '[.[] | select(.id == "B->A negotiate" and .ok)][-1].detail // ""' "${SITE}/out/tc-dcp/main.json" 2>/dev/null | grep -oE 'agr-[0-9a-f]+' || true)}"; export AGREEMENT
case " ${tests[*]} " in *" tokens "*) [ -n "${AGREEMENT}" ] || die "no agreement: run 51-tc-dcp.sh main --apply first" ;; esac
rc=0; one() { node "${KIT_DIR}/55-criteria.js" "$1" > "${OUT}/$1.log" 2>&1 || echo "$1" >> "${tmp}/failed"; }
jobs=(); for x in "${tests[@]}"; do case "$x" in misuse|events) ;; *) one "$x" & jobs+=($!) ;; esac; done
for j in "${jobs[@]}"; do wait "$j"; done
# alone: it makes refusals on purpose, and five in a row pause the logins of this address
for x in "${tests[@]}"; do [ "$x" != misuse ] || one misuse; done
for x in "${tests[@]}"; do [ "$x" != events ] || { sleep 10; one events; }; done   # the collector sends in batches
for x in "${tests[@]}"; do step "$x"; cat "${OUT}/$x.log"; done
# the accounts Superset made for these throw-away wallets, by their exact names (as in 42-fap-guis.sh)
names="$(for x in "${tests[@]}"; do grep -ohE 'wallet-[0-9a-f]{40}' "${OUT}/$x.log" || true; done | sort -u | tr '\n' ' ')"
# shellcheck disable=SC2086
[ -z "${names// }" ] || kubectl -n "${TRINO_NAMESPACE}" exec -i superset-node-default-0 -c superset -- sh -c 'cat > /tmp/facis-deploy-clean.py; cd /stackable; python /tmp/facis-deploy-clean.py "$@" 2>/dev/null | grep "^ok"' _ ${names} <<'PY' || warn "test accounts left in Superset: ${names}"
import sys
from superset.app import create_app
with create_app().app_context():
    from superset import db, security_manager as sm
    for name in sys.argv[1:]:
        user = sm.find_user(username=name)
        if user and len(name) == 47 and name.startswith("wallet-"):
            db.session.delete(user); db.session.commit(); print("ok    removed test account", name)
PY
[ ! -s "${tmp}/failed" ] || { echo; echo "not passed: $(tr '\n' ' ' < "${tmp}/failed")"; rc=1; }
exit "${rc}"
