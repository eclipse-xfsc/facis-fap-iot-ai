#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 45-service-identities.sh: the identity of each service that reads or writes the
# lakehouse (FR-IAM-008): no password, no client secret, no key in the service.
#   keys    one signing key per service in OpenBao, beside its organisation's
#           (ocm-wstack/<org>/svc-<name>, not exportable), a policy that allows signing
#           with it and nothing else, and a login role bound to the pod's ServiceAccount;
#   issue   its FapServiceCredential: the organisation's issuer offers it, the
#           organisation's wallet (W-Stack retrieval service) accepts it with the service's
#           key and stores it; a copy goes to the service's namespace as a Secret
#           (useless without the key, which stays in OpenBao). The signer makes them valid for a year: run it again before.
#   keycloak  the service's account in realm facis-wallet (setup-services.sh): Keycloak
#           issues its tokens. The guard opens it, with its own key in OpenBao
#           (transit/facis-guard/service-login), after it checked the credential;
#   check   each credential: subject, expiry, bound key, status entry
#
#   45-service-identities.sh keys|issue|keycloak|check [--apply] [--renew]     ONLY=<name>-<org> for one
# After keys: 32-issuers.sh (type FapServiceCredential), 30-guard.sh (registered services).

. "$(dirname "$0")/lib.sh"
load_config
require_context

STAGE="${1:-check}"; RENEW=0
for a in "$@"; do [ "$a" != --renew ] || RENEW=1; done
W="${WSTACK_NAMESPACE}"; STORAGE_REGION=EU; STORAGE_COUNTRY=DE
OUT="${SITE}/out/service-identities"; install -d -m 700 "${OUT}"

# name | organisation tenant | type | namespace | ServiceAccount | roles | purposes
. "${SITE}/services.env"   # the services of the site (example: services.env.example)

each() { # each FUNCTION
  local line name org type ns sa roles purposes lr lw lm
  while IFS='|' read -r name org type ns sa roles purposes lr lw lm; do
    [ -n "${name}" ] || continue
    [ -z "${ONLY:-}" ] || [ "${ONLY}" = "${name}-${org}" ] || continue
    "$1" "${name}" "${org}" "${type}" "${ns}" "${sa}" "${roles}" "${purposes}" "${lr}" "${lw}" "${lm}"
  done <<<"${SERVICES}"
}

# baosh SCRIPT: runs it in the OpenBao pod; the root token goes in on stdin, into that
# shell's memory only (no `bao login`: it would write the token to the pod's disk).
baosh() {
  kubectl -n security get secret openbao-bootstrap-root -o jsonpath='{.data.root_token}' | base64 -d \
    | kubectl -n security exec -i openbao-0 -- sh -c 'BAO_TOKEN=$(cat); export BAO_TOKEN BAO_ADDR=http://127.0.0.1:8200; set -e; '"$1"
}

keys_one() {
  local name="$1" org="$2" ns="$4" sa="$5" id="svc-$1"
  step "${name} of ${org}: key ${W}/${org}/${id}, role ${org}-${id} for ${ns}/${sa}"
  [ "${APPLY}" = 1 ] || return 0
  kubectl -n "${ns}" get sa "${sa}" >/dev/null 2>&1 || kubectl -n "${ns}" create sa "${sa}"
  baosh "
    bao read '${W}/${org}/keys/${id}' >/dev/null 2>&1 || bao write -f '${W}/${org}/keys/${id}' type=ecdsa-p256 exportable=false >/dev/null
    printf 'path \"${W}/${org}/sign/${id}/sha2-256\" { capabilities = [\"update\"] }\n' | bao policy write '${org}-${id}' - >/dev/null
    bao write 'auth/kubernetes/role/${org}-${id}' bound_service_account_names='${sa}' bound_service_account_namespaces='${ns}' audience=openbao \
      token_policies='${org}-${id}' token_no_default_policy=true token_ttl=60 token_max_ttl=60 token_num_uses=1 >/dev/null"
  ok "sign only, one signature per login, 60 s"
}

stage_keys() {
  each keys_one
  # the signer lists its keys at start: without this it does not know the new ones
  run kubectl -n "${W}" rollout restart deploy/signer
  run kubectl -n "${W}" rollout status deploy/signer --timeout=5m
}

PF=()
trap 'kill "${PF[@]}" 2>/dev/null || true' EXIT
forward() { # forward SERVICE PORT
  kubectl -n "${W}" port-forward "svc/$1" "$2:8080" >/dev/null 2>&1 & PF+=($!)
  for _ in $(seq 1 20); do curl -s -o /dev/null "http://127.0.0.1:$2/" && return 0; sleep 0.5; done
  die "$1 does not answer"
}
bearer() { printf 'Authorization: Bearer %s\n' "$(tr -d '[:space:]' < "$1")"; }   # only read from a file descriptor

issue_one() {
  local name="$1" org="$2" type="$3" ns="$4" roles="$6" purposes="$7" rec="${OUT}/$1-$2.json"
  local did="did:web:$2.${ZONE}" iport offer id rows req code claims cred
  step "${did}:services:${name} (${type}: ${roles})"
  if [ -s "${rec}" ] && [ "${RENEW}" = 0 ]; then ok "issued $(jq -r .issuedAt "${rec}") (--renew to issue again)"; return 0; fi
  claims="$(jq -cn --arg d "${did}" --arg n "${name}" --arg t "${type}" --arg r "${roles}" --arg p "${purposes}" \
    '{sub: ($d + ":services:" + $n), org_did: $d, serviceType: $t, serviceName: $n, roles: ($r | split(",")), purposes: ($p | split(","))}')"
  log "claims ${claims}"
  [ "${APPLY}" = 1 ] || return 0
  need_file "${SITE}/secrets/issuer-api-token-${org}"
  case "${org}" in "${ORG_A_TENANT}") iport=18291 ;; *) iport=18292 ;; esac
  curl -s -o /dev/null "http://127.0.0.1:${iport}/healthz" || forward "issuer-${org}" "${iport}"
  offer="$(jq -cn --argjson c "${claims}" '{configuration: "FapServiceCredential", claims: $c}' \
    | curl -sS --max-time 60 -H @<(bearer "${SITE}/secrets/issuer-api-token-${org}") -X POST --data @- "http://127.0.0.1:${iport}/offers")"
  id="$(jq -r '.id // empty' <<<"${offer}")"
  [ -n "${id}" ] || die "no offer: $(jq -c 'del(.offer, .qr)' <<<"${offer}" 2>/dev/null || echo unreadable)"
  # the organisation's wallet resolves the offer, then accepts it with the service's key
  local base="http://127.0.0.1:18293/v1/tenants/${org}/offering"
  req="$(jq -c '{credential_offer_uri: .offer} | if (.credential_offer_uri | test("credential_offer_uri=")) then . else {credential_offer: .credential_offer_uri} end' <<<"${offer}" \
    | curl -sS --max-time 60 -X PUT -H 'Content-Type: application/json' --data @- "${base}/retrieve/${org}" | jq -r 'if type == "string" then . else empty end')"
  [ -n "${req}" ] || die "the wallet of ${org} could not resolve the offer"
  code="$(jq -cn --arg k "svc-${name}" --arg g "${org}" --arg n "${W}" '{accept: true, holderKey: $k, holderNamespace: $n, holderGroup: $g}' \
    | curl -sS --max-time 90 -o "${OUT}/answer.json" -w '%{http_code}' -X DELETE -H 'Content-Type: application/json' --data @- "${base}/clear/${org}/${req}")"
  [ "${code}" = 200 ] || die "the wallet of ${org} answered ${code}: $(head -c 400 "${OUT}/answer.json")"
  # read back from the organisation's credential storage: the one with this subject, the latest
  cred="${OUT}/credential"
  ( umask 077; jq -cn --arg v "https://${org}.${ZONE}/api/schema/FapServiceCredential" '{credentials: [{id: "service", format: "dc+sd-jwt", meta: {vct_values: [$v]}}]}' \
    | curl -sS --max-time 60 -X POST -H 'Content-Type: application/json' --data @- \
        "http://127.0.0.1:18294/v1/tenants/${org}/storage/${STORAGE_REGION}/${STORAGE_COUNTRY}/${org}/credentials" \
    | "${NODE:-node}" "${KIT_DIR}/45-service-identities.js" pick "${did}:services:${name}" > "${cred}" )
  need_file "${cred}"
  apply_secret "${ns}" "facis-service-${name}-${org}" "credential=${cred}"
  curl -sS --max-time 30 -H @<(bearer "${SITE}/secrets/issuer-api-token-${org}") "http://127.0.0.1:${iport}/offers/${id}" \
    | jq --arg o "${id}" --arg d "${did}:services:${name}" --arg t "$(stamp)" '{did: $d, offerId: $o, issuedAt: $t, status: .status}' > "${rec}"
  : > "${cred}"
  ok "Secret ${ns}/facis-service-${name}-${org}"
}

stage_issue() {
  if [ "${APPLY}" = 1 ]; then forward credential-retrieval-service 18293; forward storage-service 18294; fi
  each issue_one
}

check_one() {
  kubectl -n "$4" get secret "facis-service-$1-$2" -o jsonpath='{.data.credential}' 2>/dev/null | base64 -d \
    | "${NODE:-node}" "${KIT_DIR}/45-service-identities.js" show || warn "$1-$2: no credential"
}
stage_check() { each check_one; }

# the guard's register (30-guard.sh reads it): {<service DID>: {type, allowed_roles, purposes, audiences, lakehouse}}
register_one() { jq -cn --arg d "did:web:$2.${ZONE}:services:$1" --arg t "$3" --arg r "$6" --arg p "$7" --arg lr "$8" --arg lw "$9" --arg lm "${10}" '{($d): {type: $t, allowed_roles: ($r | split(",")), purposes: ($p | split(",")), audiences: ["facis-lakehouse"],
  lakehouse: ({read: $lr, write: $lw, maintain: $lm} | with_entries(select(.value != "") | .value |= split(",")))}}'; }
stage_register() { each register_one | jq -s add > "${OUT}/register.json"; ok "${OUT}/register.json"; }

stage_keycloak() {
  local mount=facis-guard key=service-login
  step "the guard's key ${mount}/${key}: sign only, by the pod of the login page only"
  stage_register
  [ "${APPLY}" = 1 ] || return 0
  baosh "
    bao secrets list | grep -q '^${mount}/' || bao secrets enable -path='${mount}' transit >/dev/null
    bao read '${mount}/keys/${key}' >/dev/null 2>&1 || bao write -f '${mount}/keys/${key}' type=ecdsa-p256 exportable=false >/dev/null
    printf 'path \"${mount}/sign/${key}/sha2-256\" { capabilities = [\"update\"] }\n' | bao policy write facis-guard-service-login - >/dev/null
    bao write auth/kubernetes/role/facis-guard-service-login bound_service_account_names=guard-facis-guard-login bound_service_account_namespaces=guard audience=openbao \
      token_policies=facis-guard-service-login token_no_default_policy=true token_ttl=60 token_max_ttl=60 token_num_uses=1 >/dev/null
    bao read -format=json '${mount}/keys/${key}'" | "${NODE:-node}" -e '
      const k = JSON.parse(require("fs").readFileSync(0, "utf8")).data, c = require("crypto");
      const { kty, crv, x, y } = c.createPublicKey(k.keys[k.latest_version].public_key).export({ format: "jwk" });
      const kid = c.createHash("sha256").update(JSON.stringify({ crv, kty, x, y })).digest("base64url");
      console.log(JSON.stringify({ kty, crv, x, y, kid }));' > "${OUT}/guard-service-key.jwk"
  ok "public key $(jq -r .kid "${OUT}/guard-service-key.jwk")"
  step "accounts in realm ${WALLET_REALM}"
  need_file "${SITE}/secrets/kc-admin-password"
  KC_URL="${KC_URL}" KC_REALM="${WALLET_REALM}" KC_ADMIN_USER="${KC_ADMIN_USER}" KC_ADMIN_PASSWORD_FILE="${SITE}/secrets/kc-admin-password" \
    SERVICES_FILE="${OUT}/register.json" GUARD_SERVICE_JWK_FILE="${OUT}/guard-service-key.jwk" bash "${FAP_DIR}/services/guard/keycloak/setup-services.sh"
}

case "${STAGE}" in
  keys|issue|keycloak|check|register) "stage_${STAGE}" ;;
  *) die "usage: 45-service-identities.sh keys|issue|keycloak|check|register [--apply] [--renew]" ;;
esac
