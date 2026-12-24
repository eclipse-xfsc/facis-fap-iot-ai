#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 25-wallet-sso.sh: employees open PCM Cloud with their account of realm ${STAFF_REALM} (default facis). Adds a login
# option "FACIS account" to the wallet's realm ${TENANT}; its own accounts and self-registration
# stay. The wallet account is created at the first login, by the NATS listener (22-keycloak-nats.sh).
#   1. realm ${STAFF_REALM}: confidential client pcm-cloud-wallet;
#   2. realm ${TENANT}: identity provider `facis` using it;
#   3. Keycloak's Ingress: 16 KB for the response headers. With a session in both realms they
#      exceed nginx's 4 KB, and the login ends in "502 Bad Gateway".
# An e-mail address never links to an existing wallet account by itself (trustEmail off).
#
#   25-wallet-sso.sh [--apply]
#   25-wallet-sso.sh disable [--apply]    hides the option; accounts and wallets stay

. "$(dirname "$0")/lib.sh"
load_config
require_context
PW="${SITE}/secrets/kc-admin-password"; need_file "${PW}"
FROM="${STAFF_REALM:-facis}"; CLIENT=pcm-cloud-wallet; ALIAS=facis
BROKER="${KC_URL}/realms/${TENANT}/broker/${ALIAS}/endpoint"; OIDC="${KC_URL}/realms/${FROM}/protocol/openid-connect"
T="$(curl -fsS -d grant_type=password -d client_id=admin-cli --data-urlencode "username=${KC_ADMIN_USER}" \
  --data-urlencode "password@${PW}" "${KC_URL}/realms/master/protocol/openid-connect/token" | jq -r .access_token)"
[ -n "${T}" ] && [ "${T}" != null ] || die "no admin token from ${KC_URL}"
kc() { curl -fsS -H @<(printf 'Authorization: Bearer %s\n' "${T}") -H 'Content-Type: application/json' "$@"; }
IDP="${KC_URL}/admin/realms/${TENANT}/identity-provider/instances"

if [ "${1:-}" = disable ]; then
  if [ "${APPLY}" = 1 ]; then kc "${IDP}/${ALIAS}" | jq '.enabled = false | del(.config.clientSecret)' | kc -X PUT "${IDP}/${ALIAS}" --data-binary @- && ok "option hidden"
  else log "would disable the identity provider ${ALIAS} of realm ${TENANT}"; fi
  exit 0
fi

CS="$(secret_file wallet-sso-client-secret)"
step "realm ${FROM}: client ${CLIENT}"
CLIENTS="${KC_URL}/admin/realms/${FROM}/clients"
ID="$(kc "${CLIENTS}?clientId=${CLIENT}" | jq -r '.[0].id // empty')"
body() { jq -n --rawfile s "${CS}" --arg c "${CLIENT}" --arg b "${BROKER}" '{clientId: $c, name: "PCM Cloud wallet", protocol: "openid-connect", enabled: true,
  publicClient: false, secret: ($s | rtrimstr("\n")), standardFlowEnabled: true, directAccessGrantsEnabled: false, serviceAccountsEnabled: false,
  fullScopeAllowed: false, redirectUris: [$b], webOrigins: [],
  attributes: {"pkce.code.challenge.method": "S256", "post.logout.redirect.uris": ($b + "/logout_response")}}'; }
if [ "${APPLY}" != 1 ]; then log "would $([ -n "${ID}" ] && echo update || echo create) it, redirect ${BROKER}"
elif [ -n "${ID}" ]; then body | kc -X PUT "${CLIENTS}/${ID}" --data-binary @- && ok "updated"
else body | kc -X POST "${CLIENTS}" --data-binary @- && ok "created"; fi

step "realm ${TENANT}: identity provider ${ALIAS}"
idp() { jq -n --rawfile s "${CS}" --arg a "${ALIAS}" --arg c "${CLIENT}" --arg o "${OIDC}" --arg i "${KC_URL}/realms/${FROM}" '{alias: $a, displayName: "FACIS account",
  providerId: "keycloak-oidc", enabled: true, trustEmail: false, storeToken: false, linkOnly: false, firstBrokerLoginFlowAlias: "first broker login",
  config: {issuer: $i, authorizationUrl: ($o + "/auth"), tokenUrl: ($o + "/token"), userInfoUrl: ($o + "/userinfo"), jwksUrl: ($o + "/certs"), logoutUrl: ($o + "/logout"),
    clientId: $c, clientSecret: ($s | rtrimstr("\n")), clientAuthMethod: "client_secret_basic", defaultScope: "openid profile email", syncMode: "IMPORT",
    validateSignature: "true", useJwksUrl: "true", pkceEnabled: "true", pkceMethod: "S256"}}'; }
if [ "${APPLY}" != 1 ]; then log "would add the login option \"FACIS account\" (issuer ${KC_URL}/realms/${FROM})"
elif kc "${IDP}/${ALIAS}" >/dev/null 2>&1; then idp | kc -X PUT "${IDP}/${ALIAS}" --data-binary @- && ok "updated"
else idp | kc -X POST "${IDP}" --data-binary @- && ok "created"; fi

step "Ingress of Keycloak: room for the headers of two sessions"
run kubectl -n "${KC_NAMESPACE}" annotate ingress "${KC_INGRESS:-keycloak}" nginx.ingress.kubernetes.io/proxy-buffer-size=16k --overwrite
