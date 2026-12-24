#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 50-participants.sh: the participant credential of each connector (TC-IAM-001).
# Two roles act here, each with its own token:
#   1. the federation operator asks the federation's issuer (issuer-wstack) for an offer
#      for the participant's DID: the API token of issuer-wstack;
#   2. the participant's administrator hands the offer to their connector
#      (POST /iam/credentials/offers), which accepts it only from a trusted issuer and
#      stores the credential in its own W-Stack tenant: the connector's admin token.
#
#   50-participants.sh                    show what would be issued
#   50-participants.sh --apply            issue to the participants that have none yet
#   50-participants.sh --apply --renew    issue again (the previous one stays valid until revoked)
#   50-participants.sh status             what was issued, with its status list entry

. "$(dirname "$0")/lib.sh"
load_config
require_context
# namespaces of the reference installation, unless site.env names others
: "${ORCE_NAMESPACE:=orce}" "${GUARD_NAMESPACE:=guard}" "${LOGS_NAMESPACE:=logging}" "${OPENBAO_NAMESPACE:=security}"
export WSTACK_NAMESPACE WALLET_REALM

NS="${WSTACK_NAMESPACE}"
ISSUER="issuer-${TENANT}"
OUT="${SITE}/out/participants"; install -d -m 700 "${OUT}"
RENEW=0; MODE=issue
for a in "$@"; do case "$a" in --renew) RENEW=1 ;; status) MODE=status ;; esac; done

need_file "${SITE}/secrets/issuer-api-token-${TENANT}"
bearer() { printf 'Authorization: Bearer %s\n' "$(tr -d '[:space:]' < "$1")"; }   # only read from a file descriptor

PORT=18190
kubectl -n "${NS}" port-forward "svc/${ISSUER}" "${PORT}:8080" >/dev/null 2>&1 & PF=$!
trap 'kill ${PF} 2>/dev/null || true' EXIT
for _ in $(seq 1 20); do curl -fs -o /dev/null "http://127.0.0.1:${PORT}/healthz" && break; sleep 1; done
curl -fs -o /dev/null "http://127.0.0.1:${PORT}/healthz" || die "${ISSUER} does not answer"
issuer() { curl -sS --max-time 60 -H @<(bearer "${SITE}/secrets/issuer-api-token-${TENANT}") "$@"; }

# participant ID HOST LEGAL-NAME CONNECTOR-URL
participant() {
  local id="$1" host="$2" name="$3" url="$4" rec="${OUT}/$2.json" claims offer code
  step "participant did:web:${host} (${name}), connector ${url}"
  if [ "${MODE}" = status ]; then
    [ -s "${rec}" ] || { warn "nothing issued"; return 0; }
    jq . "${rec}"
    return 0
  fi
  if [ -s "${rec}" ] && [ "${RENEW}" = 0 ]; then ok "issued $(jq -r .issuedAt "${rec}") (--renew to issue again)"; return 0; fi
  claims="$(jq -cn --arg d "did:web:${host}" --arg n "${name}" --arg u "${url}/dsp" \
    '{sub: $d, legalName: $n, participantRoles: ["data_provider", "data_consumer"], trustFramework: "FACIS", dspEndpoint: $u}')"
  log "claims ${claims}"
  [ "${APPLY}" = 1 ] || { log "dry run: rerun with --apply"; return 0; }
  need_file "${SITE}/secrets/dsp-${id}-admin-token"
  [ "$(curl -fsS --max-time 10 "https://${host}/.well-known/did.json" | jq -r .id)" = "did:web:${host}" ] \
    || die "https://${host}/.well-known/did.json is not that DID's document"

  # the offer holds a one-time code: kept in a variable, never printed
  offer="$(jq -cn --argjson c "${claims}" '{configuration: "FacisParticipantCredential", claims: $c}' \
    | issuer -X POST --data @- "http://127.0.0.1:${PORT}/offers")"
  jq -e '.offer and .id' >/dev/null 2>&1 <<<"${offer}" || die "no offer: $(jq -c 'del(.offer, .qr)' <<<"${offer}" 2>/dev/null || echo unreadable)"
  ok "offer $(jq -r .id <<<"${offer}")"

  code="$(jq -c '{offer}' <<<"${offer}" | curl -sS --max-time 90 -o "${OUT}/${host}.answer.json" -w '%{http_code}' \
    -X POST -H 'Content-Type: application/json' -H @<(bearer "${SITE}/secrets/dsp-${id}-admin-token") --data @- \
    "${url}/iam/credentials/offers")"
  [ "${code}" = 201 ] || die "the connector answered ${code}: $(head -c 600 "${OUT}/${host}.answer.json")"
  ok "stored in the connector's tenant: $(jq -c . "${OUT}/${host}.answer.json")"
  jq -n --arg o "$(jq -r .id <<<"${offer}")" --arg d "did:web:${host}" --arg t "$(stamp)" '{did: $d, offerId: $o, issuedAt: $t}' > "${rec}"
  # kept here: the issuer forgets its offers when it restarts, and revoking needs this entry
  local st; st="$(issuer "http://127.0.0.1:${PORT}/offers/$(jq -r .offerId "${rec}")" | jq -c '.status // empty')"
  [ -n "${st}" ] || die "no status list entry reported for the credential"
  jq --argjson s "${st}" '. + {status: $s}' "${rec}" > "${rec}.new" && mv "${rec}.new" "${rec}"
  jq -c . "${rec}"
}

# ONLY=a or ONLY=b limits the run to one participant
[ "${ONLY:-a}" != a ] || participant a "${ORG_A_HOST}" "Organisation A (acceptance test)" "https://${FAP_HOST}"
[ "${ONLY:-b}" != b ] || participant b "${ORG_B_HOST}" "Organisation B (acceptance test)" "https://${CONN_B_HOST}"
