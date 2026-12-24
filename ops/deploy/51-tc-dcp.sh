#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 51-tc-dcp.sh: TC-DCP-001 between connectors A and B (after 50-participants.sh).
#   51-tc-dcp.sh main --apply       valid, replayed, missing, misdirected, stolen and expired
#                                   presentations; negotiation and transfer both ways (~6 min).
#                                   The transfers publish rows on the ingest topic.
#   51-tc-dcp.sh revoked --apply    revokes connector A's participant credential, checks the
#                                   refusal, then issues a new one (50-participants.sh --renew)
. "$(dirname "$0")/lib.sh"
load_config
require_context
# namespaces of the reference installation, unless site.env names others
: "${ORCE_NAMESPACE:=orce}" "${GUARD_NAMESPACE:=guard}" "${LOGS_NAMESPACE:=logging}" "${OPENBAO_NAMESPACE:=security}"
export WSTACK_NAMESPACE WALLET_REALM
MODE="${1:-main}"; case "${MODE}" in main|revoked) ;; *) die "usage: 51-tc-dcp.sh [main|revoked] --apply" ;; esac
[ "${APPLY}" = 1 ] || { log "dry run: rerun with --apply"; exit 0; }
NS="${WSTACK_NAMESPACE}"
OUT="${SITE}/out/tc-dcp"; install -d -m 700 "${OUT}"
pids=(); trap 'for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done' EXIT
fwd() { kubectl -n "${NS}" port-forward "svc/$1" "$2:8080" >/dev/null 2>&1 & pids+=($!)
  for _ in $(seq 1 20); do curl -s -o /dev/null "http://127.0.0.1:$2/" && return 0; sleep 0.5; done; die "no port-forward to $1"; }
fwd signer 18180; fwd storage-service 18181

export FAP_DIR CFG
CFG="$(jq -cn --arg vct "https://${TENANT_HOST}/api/schema/FacisParticipantCredential" --arg out "${OUT}" \
  --arg from "${FROM:-2026-06-01T00:00:00Z}" --arg to "${TO:-2026-06-02T00:00:00Z}" \
  --arg ah "${ORG_A_HOST}" --arg at "${ORG_A_TENANT}" --arg au "https://${FAP_HOST}" --arg bh "${ORG_B_HOST}" --arg bt "${ORG_B_TENANT}" --arg bu "https://${CONN_B_HOST}" --arg s "${SITE}/secrets" \
  '{vct:$vct,out:$out,from:$from,to:$to,participants:{a:{id:"A",did:("did:web:"+$ah),tenant:$at,url:$au,adminTokenFile:($s+"/dsp-a-admin-token")},b:{id:"B",did:("did:web:"+$bh),tenant:$bt,url:$bu,adminTokenFile:($s+"/dsp-b-admin-token")}}}')"

if [ "${MODE}" = main ]; then step "TC-DCP-001"; node "${KIT_DIR}/51-tc-dcp.js" main; exit; fi

step "revoke connector A's participant credential"
PART="${SITE}/out/participants/${ORG_A_HOST}.json"; need_file "${PART}"
# an older record has no status list entry: issue again, the connector presents the newest
jq -e .status "${PART}" >/dev/null || ONLY=a bash "${KIT_DIR}/50-participants.sh" --apply --renew
fwd status-list-service 18183
st="$(jq -r '.status | "\(.statusListUri | split("/") | last) \(.index)"' "${PART}")"
[[ "${st}" =~ ^[0-9]+\ [0-9]+$ ]] || die "no status list entry for this credential: ${st}"
list="${st% *}"; index="${st#* }"
code="$(curl -sS --max-time 20 -o "${OUT}/revoke.txt" -w '%{http_code}' -X POST "http://127.0.0.1:18183/v1/tenants/${TENANT}/status/${list}/revoke/${index}")"
case "${code}" in
  404) code="$(curl -sS --max-time 20 -o "${OUT}/revoke.txt" -w '%{http_code}' -X POST "http://127.0.0.1:18183/status/${TENANT}/${list}/revoke/${index}")" ;;
esac
[[ "${code}" == 2* ]] || die "status list service: ${code} $(head -c 300 "${OUT}/revoke.txt")"
ok "revoked: list ${list}, index ${index}"
step "present it"; rc=0; since="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
node "${KIT_DIR}/51-tc-dcp.js" revoked | tee "${OUT}/revoked.txt" || rc=1
if grep -q invalid_signature "${OUT}/revoked.txt"; then
  if kubectl -n "${NS}" logs deploy/sd-jwt-service --since-time="${since}" | grep -q 'Status is not valid'; then ok "refused for its status (SD-JWT service: Status is not valid)"
  else warn "refused, but not for its status"; rc=1; fi
fi
step "a new credential for connector A"
for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done; pids=()
ONLY=a bash "${KIT_DIR}/50-participants.sh" --apply --renew
exit "${rc}"
