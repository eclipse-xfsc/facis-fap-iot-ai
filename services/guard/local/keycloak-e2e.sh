#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# End-to-end check of Keycloak as token issuer (docs/keycloak-broker.md), on the
# local setup of up.sh (with values-keycloak.yaml) and keycloak-up.sh, the stub
# verifier playing the wallet (level 1). Real logins: the AI Insight UI's client
# at Keycloak -> Keycloak's identity provider "facis-guard" -> the guard's
# wallet login -> back through Keycloak, which issues the tokens.
#
#   1. a valid presentation logs in: Keycloak's access token carries the
#      credential's roles, org_did, purpose and holder DID at the top level, the
#      API audience, lives 5 minutes, and comes without a refresh token
#   2. the roles follow the credential: a later login with other roles removes
#      the earlier ones
#   3. a Keycloak session doesn't skip the guard: with the guard's remembered
#      login off (the local default), a new login asks for a
#      presentation again
#   4. refused by the guard, so no Keycloak token: revoked credential, issuer
#      not trusted, a role not allowed through Keycloak
#   5. wallet logins only, in every client of the realm: Keycloak's own account
#      console goes to the guard, the password grant gives no token, and a
#      request to set a password ends without a password form
#   6. no self-asserted profile: a credential without name or e-mail logs in
#      without a profile form, and a new wallet key with an e-mail already known
#      logs in as another user (the username is the holder DID)
#
# Usage: services/guard/local/keycloak-e2e.sh
# Env:   KC (default http://localhost:8181), BASE (the guard, default
#        http://localhost:8444), KUBE_CONTEXT, NAMESPACE (as up.sh)
# Needs: curl, jq, openssl, opa, kubectl.
set -euo pipefail

KC="${KC:-http://localhost:8181}"
BASE="${BASE:-http://localhost:8444}"
REALM="${KC_REALM:-facis-wallet}"
REALM_URL="${KC}/realms/${REALM}"
APP_CLIENT=facis-ai-insight-ui
APP_REDIRECT=http://localhost:3000/orce/aiInsight/
CLIENT="${APP_CLIENT}" REDIRECT="${APP_REDIRECT}" EXTRA_QUERY=""
ROLES='["administrator","data_engineer","data_scientist","data_analyst","operator"]'
ns="${NAMESPACE:-guard-local}"
ctx="${KUBE_CONTEXT:-$(kubectl config current-context)}"
case "${ctx}" in
    kind-*|k3d-*|minikube|docker-desktop|rancher-desktop|orbstack) ;;
    *) [ "${ALLOW_ANY_CONTEXT:-}" = 1 ] || { echo "refusing context ${ctx}: not a local cluster (ALLOW_ANY_CONTEXT=1 to override); this check restarts the login provider" >&2; exit 2; } ;;
esac
ISSUER_DID=did:web:guard-stub-verifier%3A8080 ORG=did:web:org-a.local.test HOLDER=did:key:z6MkLocalTestHolder
work="$(mktemp -d)"; trap 'rm -rf "${work}"' EXIT
pass=0; fail=0
ok()  { echo "  ok    $1"; pass=$((pass + 1)); }
bad() { echo "  FAIL  $1"; fail=$((fail + 1)); }
for t in curl jq openssl opa kubectl; do command -v "$t" >/dev/null || { echo "missing: $t" >&2; exit 2; }; done
curl -sf --max-time 20 -o /dev/null "${BASE}/.well-known/openid-configuration" || { echo "the guard does not answer on ${BASE}: run up.sh first" >&2; exit 2; }
verifier="$(kubectl --context "${ctx}" -n "${ns}" get configmaps -o json 2>/dev/null | jq -r '[.items[].data.GUARD_VERIFIER_URL // empty][0] // empty' || true)"
case "${verifier}" in
    ""|*//guard-stub-verifier[:./]*) ;;
    *) echo "this guard uses a real verifier (${verifier}): this check runs at level 1; at level 2, follow the manual test (docs/keycloak-broker.md)" >&2; exit 2 ;;
esac
curl -sf --max-time 20 -o /dev/null "${REALM_URL}/.well-known/openid-configuration" || { echo "no realm ${REALM} on ${KC}: run keycloak-up.sh first" >&2; exit 2; }

b64url() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }
urldecode() { local s="${1//+/ }"; printf '%b' "${s//%/\\x}"; }
location() { curl -s --max-time 20 -b "${work}/jar" -c "${work}/jar" -o "${work}/hop.html" -w '%{http_code} %{redirect_url}' "$1" || true; }

# start_login -> follows Keycloak's redirects to the guard's login page; sets
# PAGE_URL, ATTEMPT, STATE (empty when no wallet login page was reached)
start_login() {
    local url hop code challenge
    VERIFIER="$(openssl rand 32 | b64url)"
    challenge="$(printf '%s' "${VERIFIER}" | openssl dgst -sha256 -binary | b64url)"
    url="${REALM_URL}/protocol/openid-connect/auth?response_type=code&client_id=${CLIENT}&redirect_uri=$(jq -rn --arg u "${REDIRECT}" '$u|@uri')"
    url="${url}&scope=openid&state=$(openssl rand -hex 8)&nonce=$(openssl rand -hex 8)&code_challenge=${challenge}&code_challenge_method=S256${EXTRA_QUERY}"
    PAGE_URL=""; ATTEMPT=""; STATE=""; FIRST_HOP=""
    for _ in $(seq 1 8); do
        hop="$(location "${url}")"; code="${hop%% *}"
        [ -z "${FIRST_HOP}" ] && FIRST_HOP="${hop#* }"
        if [ "${code}" = 200 ]; then PAGE_URL="${url}"; break; fi
        url="${hop#* }"
        [ -n "${url}" ] || { PAGE_URL="http-${code}"; return 0; }
        case "${url}" in "${REDIRECT}"*) PAGE_URL="code-without-wallet"; return 0 ;; esac
    done
    ATTEMPT="$(grep -o 'var id="[0-9a-f]\{64\}"' "${work}/hop.html" | cut -d'"' -f2 || true)"
    local link; link="$(grep -o 'href="openid4vp://[^"]*"' "${work}/hop.html" | head -1 | cut -d'"' -f2 | sed 's/&amp;/\&/g' || true)"
    STATE="$(urldecode "$(sed -n 's/.*request_uri=\([^&]*\).*/\1/p' <<<"${link}")" | sed -n 's#.*/proof/\([^/]*\)/request-object.*#\1#p')"
}

# login ROLES-JSON [EXTRA-JSON] -> LOGIN_STATE (done|refused|...), CODE, KC_PAGE,
# FINAL_URL (where Keycloak sent the browser back), PASSWORD_FORM (1 when a page
# asked for a new password)
login() {
    local s url hop code
    rm -f "${work}/jar"
    LOGIN_STATE=""; CODE=""; KC_PAGE=""; FINAL_URL=""; PASSWORD_FORM=0
    start_login
    grep -q 'password-new' "${work}/hop.html" 2>/dev/null && PASSWORD_FORM=1
    [ -n "${ATTEMPT}" ] && [ -n "${STATE}" ] || { LOGIN_STATE="no-wallet-page(${PAGE_URL})"; return 0; }
    jq -cn --argjson r "$1" --argjson x "${2:-{\}}" --arg s "${STATE}" --arg i "${ISSUER_DID}" --arg o "${ORG}" --arg h "${HOLDER}" \
        '{state: $s, roles: $r, issuer: $i, org_did: $o, holder: $h, purposes: ["analytics", "ai_insight"]} + $x' > "${work}/present.json"
    curl -sf --max-time 20 -o /dev/null -X POST -H 'content-type: application/json' --data @"${work}/present.json" "${BASE}/stub/present" \
        || { LOGIN_STATE=stub-unreachable; return 0; }
    for _ in $(seq 1 20); do
        s="$(curl -s --max-time 20 "${BASE}/guard/login/status?attempt=${ATTEMPT}" || true)"
        LOGIN_STATE="$(jq -r .state <<<"${s}" 2>/dev/null || echo status-unreadable)"
        [ "${LOGIN_STATE}" = pending ] || break
        sleep 1
    done
    [ "${LOGIN_STATE}" = done ] || return 0
    # guard -> consent -> guard -> Keycloak's broker endpoint -> (first login) -> application
    url="$(jq -r .redirect_to <<<"${s}")"
    for _ in $(seq 1 10); do
        hop="$(location "${url}")"; code="${hop%% *}"; url="${hop#* }"
        grep -q 'password-new' "${work}/hop.html" 2>/dev/null && PASSWORD_FORM=1
        case "${url}" in "${REDIRECT}"*) FINAL_URL="${url}"; break ;; esac
        if [ -z "${url}" ]; then FINAL_URL="page"; KC_PAGE="HTTP ${code}: $(sed -e 's/<[^>]*>//g' "${work}/hop.html" | tr -s ' \n' ' ' | head -c 200)"; LOGIN_STATE=keycloak-stopped; return 0; fi
    done
    CODE="$(sed -n 's/.*[?&]code=\([^&]*\).*/\1/p' <<<"${url}")"
    [ -n "${CODE}" ] || LOGIN_STATE="no-code(${url})"
}
token() {
    curl -s --max-time 20 -X POST "${REALM_URL}/protocol/openid-connect/token" -d grant_type=authorization_code \
        --data-urlencode "code=${CODE}" --data-urlencode "redirect_uri=${REDIRECT}" -d client_id="${CLIENT}" \
        --data-urlencode "code_verifier=${VERIFIER}" || echo '{}'
}
verify() { # access token -> opa decode_verify result
    curl -s --max-time 20 "${REALM_URL}/protocol/openid-connect/certs" > "${work}/jwks.json" || echo '{}' > "${work}/jwks.json"
    jq -n --arg t "$1" --slurpfile k "${work}/jwks.json" '{t: $t, jwks: ($k[0] | tostring)}' > "${work}/in.json"
    opa eval -I --format raw "io.jwt.decode_verify(input.t, {\"cert\": input.jwks, \"iss\": \"${REALM_URL}\", \"aud\": \"facis-ai-insight\"})" < "${work}/in.json"
}

echo "== 0. fresh login provider (no attempts, no lockout counts)"
kubectl --context "${ctx}" -n "${ns}" rollout restart deployment/guard-login >/dev/null
kubectl --context "${ctx}" -n "${ns}" rollout status deployment/guard-login --timeout 180s >/dev/null
for _ in $(seq 1 60); do
    [ "$(curl -s --max-time 20 -o /dev/null -w '%{http_code}' "${BASE}/guard/login?login_challenge=%21")" = 400 ] && break
    sleep 2
done

echo "== 1. a valid presentation logs in through Keycloak"
login '["data_analyst"]'
if [ "${LOGIN_STATE}" = done ] && [ -n "${CODE}" ]; then
    ok "wallet login accepted by the guard, Keycloak issued an authorization code"
    tr="$(token)"; at="$(jq -r .access_token <<<"${tr}")"
    [ "$(jq -r '.refresh_token // empty' <<<"${tr}")" = "" ] && ok "no refresh token" || bad "a refresh token was issued"
    v="$(verify "${at}")"
    [ "$(jq -r '.[0]' <<<"${v}")" = true ] && ok "access token verified: Keycloak's JWKS, issuer ${REALM_URL}, audience facis-ai-insight" || bad "access token does not verify: $(jq -c '.[2] | {iss, aud}' <<<"${v}")"
    p="$(jq '.[2]' <<<"${v}")"
    jq -e '.roles | index("data_analyst")' >/dev/null <<<"${p}" && ok "roles claim carries data_analyst" || bad "roles $(jq -c .roles <<<"${p}")"
    jq -e --argjson f "${ROLES}" '(.roles - $f) == []' >/dev/null <<<"${p}" && ok "roles claim holds FAP roles only (no Keycloak defaults)" || bad "roles $(jq -c .roles <<<"${p}")"
    jq -e --arg o "${ORG}" --arg h "${HOLDER}" '.org_did == $o and .holder_did == $h' >/dev/null <<<"${p}" \
        && ok "org_did and holder_did from the credential" || bad "claims $(jq -c '{org_did, holder_did}' <<<"${p}")"
    jq -e '(.purpose | sort) == ["ai_insight", "analytics"]' >/dev/null <<<"${p}" && ok "purpose from the credential" || bad "purpose $(jq -c .purpose <<<"${p}")"
    life="$(jq '.exp - .iat' <<<"${p}")"
    [ "${life}" -le 305 ] && ok "access token lives at most 5 minutes (${life}s)" || bad "lifetime ${life}s"
else
    bad "valid presentation did not end with a Keycloak code (${LOGIN_STATE}${KC_PAGE:+: ${KC_PAGE}})"
fi

echo "== 2. the roles follow the credential"
login '["data_scientist"]'
if [ "${LOGIN_STATE}" = done ] && [ -n "${CODE}" ]; then
    p="$(jq '.[2]' <<<"$(verify "$(jq -r .access_token <<<"$(token)")")")"
    jq -e '(.roles | index("data_scientist")) and ((.roles | index("data_analyst")) | not)' >/dev/null <<<"${p}" \
        && ok "data_scientist granted, data_analyst removed" || bad "roles $(jq -c .roles <<<"${p}")"
else
    bad "second login (${LOGIN_STATE}${KC_PAGE:+: ${KC_PAGE}})"
fi

echo "== 3. the Keycloak session doesn't skip the wallet"
start_login     # same cookie jar as the login of step 2
[ -n "${ATTEMPT}" ] && ok "a new login asks for a presentation again" || bad "no wallet login page (${PAGE_URL})"
case "${FIRST_HOP}" in *"/broker/facis-guard/"*|"${BASE}"*) ok "Keycloak sends the login straight to the guard (no password form)" ;; *) bad "first hop ${FIRST_HOP}" ;; esac

echo "== 4. refused by the guard: no Keycloak token"
refused() { # name roles-json [extra-json]
    login "$2" "${3:-}"
    [ "${LOGIN_STATE}" = refused ] && [ -z "${CODE}" ] && ok "$1 -> refused" || bad "$1 -> ${LOGIN_STATE}"
}
refused "revoked credential" '["data_analyst"]' '{"revoked": true}'
refused "issuer not trusted" '["data_analyst"]' '{"issuer": "did:web:untrusted.local.test"}'
refused "role not allowed through Keycloak" '["operator"]'

echo "== 5. wallet logins only, in every client of the realm"
CLIENT=account-console REDIRECT="${REALM_URL}/account/"
start_login
case "${FIRST_HOP}" in *"/broker/facis-guard/"*|"${BASE}"*) ok "Keycloak's account console sends its login to the guard" ;; *) bad "account console first hop ${FIRST_HOP} (${PAGE_URL})" ;; esac
EXTRA_QUERY="&kc_action=UPDATE_PASSWORD"
login '["data_analyst"]'
if [ "${PASSWORD_FORM}" = 1 ]; then
    bad "a request to set a password showed the password form"
else
    ok "a request to set a password ends without a password form (${LOGIN_STATE}${FINAL_URL:+, back to ${FINAL_URL%%\?*}})"
fi
EXTRA_QUERY=""
CLIENT="${APP_CLIENT}" REDIRECT="${APP_REDIRECT}"
holder_user="$(tr '[:upper:]' '[:lower:]' <<<"${HOLDER}")"
g="$(curl -s --max-time 20 -X POST "${REALM_URL}/protocol/openid-connect/token" -d grant_type=password -d client_id=admin-cli \
    --data-urlencode "username=${holder_user}" -d password=any-password || echo '{}')"
[ -z "$(jq -r '.access_token // empty' <<<"${g}" 2>/dev/null)" ] && ok "the password grant gives no token ($(jq -r '.error // "no answer"' <<<"${g}" 2>/dev/null))" \
    || bad "the password grant gave a token"

echo "== 6. no self-asserted profile"
login '["data_analyst"]' '{"anonymous": true, "holder": "did:key:z6MkLocalTestNoNameHolder"}'
[ "${LOGIN_STATE}" = done ] && [ -n "${CODE}" ] && ok "a credential without name or e-mail logs in, no profile form" \
    || bad "credential without name or e-mail -> ${LOGIN_STATE}${KC_PAGE:+: ${KC_PAGE}}"
login '["data_analyst"]' '{"holder": "did:key:z6MkLocalTestNewWalletKey"}'
[ "${LOGIN_STATE}" = done ] && [ -n "${CODE}" ] && ok "a new wallet key with a known e-mail logs in (another user)" \
    || bad "new wallet key, same e-mail -> ${LOGIN_STATE}${KC_PAGE:+: ${KC_PAGE}}"

echo; echo "${pass} passed, ${fail} failed"
[ "${fail}" = 0 ]
