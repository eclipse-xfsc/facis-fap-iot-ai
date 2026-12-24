#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 21-keycloak-realm.sh: the PCM Cloud realm on the existing Keycloak.
# Adds realm ${TENANT} (self-registration) and the public client wallet-web
# (PKCE S256, redirect https://${WALLET_HOST}/*, audience "account").
# Only adds objects: existing realms and clients are not touched. Idempotent.
#
#   21-keycloak-realm.sh            show what exists and what would be created
#   21-keycloak-realm.sh --apply    create what is missing

. "$(dirname "$0")/lib.sh"
load_config

PW="${SITE}/secrets/kc-admin-password"
need_file "${PW}"
: "${KC_ADMIN_USER:?set KC_ADMIN_USER in site.env}"
REALM="${TENANT}"
W="https://${WALLET_HOST}"

token() {
  curl -fsS -d grant_type=password -d client_id=admin-cli \
    --data-urlencode "username=${KC_ADMIN_USER}" --data-urlencode "password@${PW}" \
    "${KC_URL}/realms/master/protocol/openid-connect/token" | jq -r .access_token
}
T="$(token)"; [ -n "$T" ] && [ "$T" != null ] || die "no admin token from ${KC_URL}"
A=(-H "Authorization: Bearer ${T}" -H 'Content-Type: application/json')
kc() { curl -fsS "${A[@]}" "$@"; }

step "realm ${REALM}"
if kc "${KC_URL}/admin/realms/${REALM}" >/dev/null 2>&1; then
  ok "exists"
else
  body="$(jq -nc --arg r "${REALM}" '{realm:$r, displayName:"FACIS wallet", enabled:true, registrationAllowed:true}')"
  if [ "${APPLY}" = 1 ]; then kc -X POST "${KC_URL}/admin/realms" -d "${body}" && ok "created"; else log "would create: ${body}"; fi
fi

step "client wallet-web"
if [ "${APPLY}" = 1 ] || kc "${KC_URL}/admin/realms/${REALM}" >/dev/null 2>&1; then
  n="$(kc "${KC_URL}/admin/realms/${REALM}/clients?clientId=wallet-web" 2>/dev/null | jq length || echo 0)"
else
  n=0
fi
if [ "${n}" -gt 0 ]; then
  ok "exists"
else
  body="$(jq -nc --arg w "${W}" '{
    clientId:"wallet-web", name:"Wallet", protocol:"openid-connect", enabled:true,
    publicClient:true, standardFlowEnabled:true, implicitFlowEnabled:false,
    directAccessGrantsEnabled:false, serviceAccountsEnabled:false,
    redirectUris:[($w+"/*")], webOrigins:["+"],
    attributes:{"pkce.code.challenge.method":"S256","post.logout.redirect.uris":($w+"/*")},
    protocolMappers:[{name:"aud-account", protocol:"openid-connect", protocolMapper:"oidc-audience-mapper",
      config:{"included.client.audience":"account","access.token.claim":"true","id.token.claim":"false"}}]}')"
  if [ "${APPLY}" = 1 ]; then kc -X POST "${KC_URL}/admin/realms/${REALM}/clients" -d "${body}" && ok "created"; else log "would create: ${body}"; fi
fi

if [ "${APPLY}" = 1 ]; then
  step "check"
  log "issuer: $(curl -fsS "${KC_URL}/realms/${REALM}/.well-known/openid-configuration" | jq -r .issuer)"
  kc "${KC_URL}/admin/realms/${REALM}" | jq -c '{realm, enabled, registrationAllowed, eventsListeners}'
  kc "${KC_URL}/admin/realms/${REALM}/clients?clientId=wallet-web" | jq -c '.[0] | {clientId, publicClient, redirectUris, webOrigins, pkce: .attributes["pkce.code.challenge.method"]}'
fi
