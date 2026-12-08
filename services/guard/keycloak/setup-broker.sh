#!/usr/bin/env bash
# Sets up a Keycloak realm to issue the web applications' tokens with the guard
# as its identity provider (the wallet login): Keycloak mode, see
# services/guard/docs/keycloak-broker.md. Idempotent: run it again after a
# change; it creates what is missing and updates what exists.
#
# What it sets up in the realm:
#   - the identity provider "facis-guard" (OpenID Connect, confidential client of
#     the guard, PKCE, signature checked against the guard's JWKS, sync mode
#     FORCE: every login rewrites the imported claims and roles);
#   - its mappers: org_did, purpose and the holder DID (sub) into user
#     attributes; one mapper per FAP role, from the credential's roles claim to
#     the realm role of the same name (granted when the claim has it, removed
#     when it no longer does);
#   - a first login flow that only creates a new user: no account is ever linked
#     on an e-mail address or a username;
#   - the application's client (public, PKCE): roles, org_did, purpose and
#     holder_did at the top level of its tokens, its API audience, 5-minute
#     tokens, no refresh or offline token, and a browser flow that sends every
#     login to the wallet (no Keycloak session reuse, no password form);
#   - the realm roles and the user profile attributes it needs.
#
# Usage: services/guard/keycloak/setup-broker.sh
# Settings (environment):
#   KC_URL                     Keycloak base URL, e.g. https://keycloak.example.org
#   KC_REALM                   realm (default facis)
#   CREATE_REALM=1             create the realm when it doesn't exist (local tests)
#   Admin access, one of:
#     KC_ADMIN_USER + KC_ADMIN_PASSWORD_FILE         (admin-cli, password grant)
#     KC_ADMIN_CLIENT_ID + KC_ADMIN_CLIENT_SECRET_FILE (client credentials; the
#                                service account needs realm-management manage-realm,
#                                manage-clients, manage-identity-providers, manage-users)
#   KC_ADMIN_REALM             realm of that admin (default master)
#   GUARD_ISSUER               the guard's issuer, exactly as in its tokens,
#                              e.g. https://login.example.org/ (trailing slash)
#   GUARD_BACKCHANNEL_URL      base URL Keycloak itself uses for the guard's token
#                              endpoint and JWKS (default GUARD_ISSUER), e.g. an
#                              in-cluster address
#   GUARD_CLIENT_ID            the guard's client for Keycloak (default facis-keycloak-broker)
#   GUARD_CLIENT_SECRET_FILE   file holding its secret (the guard chart's
#                              existingSecrets.clients, key = client id)
#   GUARD_CLIENT_AUTH          client_secret_basic (default) or client_secret_post,
#                              as registered at the guard
#   IDP_ALIAS                  identity provider alias (default facis-guard)
#   APP_CLIENT_ID              the application's client (default facis-ai-insight-ui)
#   APP_REDIRECT_URIS          comma-separated redirect URIs (required)
#   APP_WEB_ORIGINS            comma-separated origins allowed to call the token
#                              endpoint from a browser (default: those of the redirect URIs)
#   APP_POST_LOGOUT_URIS       comma-separated (default: the redirect URIs)
#   APP_AUDIENCE               API audience added to the access token (default facis-ai-insight)
#   APP_WALLET_ONLY            1 (default): the client's logins all go to the
#                              wallet login; 0: Keycloak's own login page, which
#                              offers the wallet login next to the other methods
#   TOKEN_LIFESPAN_SECONDS     the client's access token and session lifespan
#                              (default 300: a revoked credential stops working
#                              within 5 minutes)
# Needs: curl, jq.
set -euo pipefail

KC_URL="${KC_URL:?set KC_URL to the Keycloak base URL}"
KC_URL="${KC_URL%/}"
REALM="${KC_REALM:-facis}"
ADMIN_REALM="${KC_ADMIN_REALM:-master}"
GUARD_ISSUER="${GUARD_ISSUER:?set GUARD_ISSUER to the guard issuer, as in its tokens}"
BACK="${GUARD_BACKCHANNEL_URL:-${GUARD_ISSUER}}"
BACK="${BACK%/}/"
GUARD_CLIENT_ID="${GUARD_CLIENT_ID:-facis-keycloak-broker}"
GUARD_CLIENT_AUTH="${GUARD_CLIENT_AUTH:-client_secret_basic}"
ALIAS="${IDP_ALIAS:-facis-guard}"
APP="${APP_CLIENT_ID:-facis-ai-insight-ui}"
AUDIENCE="${APP_AUDIENCE:-facis-ai-insight}"
WALLET_ONLY="${APP_WALLET_ONLY:-1}"
LIFESPAN="${TOKEN_LIFESPAN_SECONDS:-300}"
ROLES=(administrator data_engineer data_scientist data_analyst operator)

for t in curl jq; do command -v "$t" >/dev/null || { echo "missing: $t" >&2; exit 2; }; done
[ -n "${APP_REDIRECT_URIS:-}" ] || { echo "set APP_REDIRECT_URIS (comma-separated)" >&2; exit 2; }
[ -r "${GUARD_CLIENT_SECRET_FILE:-}" ] || { echo "set GUARD_CLIENT_SECRET_FILE to a readable file holding the guard client secret" >&2; exit 2; }
case "${GUARD_CLIENT_AUTH}" in client_secret_basic|client_secret_post) ;; *) echo "GUARD_CLIENT_AUTH must be client_secret_basic or client_secret_post" >&2; exit 2 ;; esac
[[ "${LIFESPAN}" =~ ^[0-9]+$ ]] && [ "${LIFESPAN}" -ge 60 ] || { echo "TOKEN_LIFESPAN_SECONDS must be an integer of at least 60" >&2; exit 2; }
[[ "${ALIAS}" =~ ^[a-z0-9-]+$ ]] || { echo "IDP_ALIAS: lower-case letters, digits and dashes only" >&2; exit 2; }

work="$(mktemp -d)"; chmod 700 "${work}"; trap 'rm -rf "${work}"' EXIT
csv() { jq -Rc 'split(",") | map(gsub("^\\s+|\\s+$"; "")) | map(select(length > 0))' <<<"$1"; }

# --- admin token: secrets go through files, the token through a header file ---
if [ -n "${KC_ADMIN_CLIENT_ID:-}" ]; then
    [ -r "${KC_ADMIN_CLIENT_SECRET_FILE:-}" ] || { echo "set KC_ADMIN_CLIENT_SECRET_FILE" >&2; exit 2; }
    tr -d '\n' < "${KC_ADMIN_CLIENT_SECRET_FILE}" > "${work}/s"
    curl -s --max-time 20 -o "${work}/tok.json" "${KC_URL}/realms/${ADMIN_REALM}/protocol/openid-connect/token" \
        -d grant_type=client_credentials --data-urlencode "client_id=${KC_ADMIN_CLIENT_ID}" --data-urlencode "client_secret@${work}/s"
else
    [ -n "${KC_ADMIN_USER:-}" ] && [ -r "${KC_ADMIN_PASSWORD_FILE:-}" ] || { echo "set KC_ADMIN_USER and KC_ADMIN_PASSWORD_FILE (or KC_ADMIN_CLIENT_ID and KC_ADMIN_CLIENT_SECRET_FILE)" >&2; exit 2; }
    tr -d '\n' < "${KC_ADMIN_PASSWORD_FILE}" > "${work}/s"
    curl -s --max-time 20 -o "${work}/tok.json" "${KC_URL}/realms/${ADMIN_REALM}/protocol/openid-connect/token" \
        -d grant_type=password -d client_id=admin-cli --data-urlencode "username=${KC_ADMIN_USER}" --data-urlencode "password@${work}/s"
fi
rm -f "${work}/s"
jq -e -r '.access_token' "${work}/tok.json" >/dev/null 2>&1 || { echo "no admin token from ${KC_URL} (realm ${ADMIN_REALM}): $(jq -c '{error, error_description}' "${work}/tok.json" 2>/dev/null)" >&2; exit 1; }
printf 'Authorization: Bearer %s\n' "$(jq -r .access_token "${work}/tok.json")" > "${work}/auth"
rm -f "${work}/tok.json"

# kc METHOD PATH [BODY_FILE] -> HTTP code on stdout, body in ${work}/out
kc() {
    local data=()
    [ -n "${3:-}" ] && data=(-H 'content-type: application/json' --data @"$3")
    curl -s --max-time 30 -o "${work}/out" -w '%{http_code}' -X "$1" -H @"${work}/auth" ${data[@]+"${data[@]}"} "${KC_URL}/admin/realms$2"
}
must() { # expected-codes METHOD PATH [BODY_FILE]
    local want="$1" code; shift
    code="$(kc "$@")"
    [[ " ${want} " == *" ${code} "* ]] || { echo "FAIL: $1 $2 answered HTTP ${code}: $(head -c 300 "${work}/out")" >&2; exit 1; }
}
R="/${REALM}"

echo "== realm ${REALM} on ${KC_URL}"
code="$(kc GET "${R}")"
if [ "${code}" = 404 ]; then
    [ "${CREATE_REALM:-0}" = 1 ] || { echo "realm ${REALM} does not exist (CREATE_REALM=1 creates it)" >&2; exit 1; }
    jq -n --arg r "${REALM}" '{realm: $r, enabled: true}' > "${work}/b"
    curl -s --max-time 30 -o "${work}/out" -w '%{http_code}' -X POST -H @"${work}/auth" -H 'content-type: application/json' \
        --data @"${work}/b" "${KC_URL}/admin/realms" | grep -q 201 || { echo "FAIL: realm creation: $(head -c 300 "${work}/out")" >&2; exit 1; }
    echo "   realm created"
elif [ "${code}" != 200 ]; then
    echo "FAIL: GET realm answered HTTP ${code} (admin rights on ${REALM}?)" >&2; exit 1
fi

echo "== user profile: org_did, purpose, holder_did (administrators only)"
must 200 GET "${R}/users/profile"
jq '.attributes as $a
    | reduce (["org_did", false], ["purpose", true], ["holder_did", false]) as [$n, $multi] (.;
        if any($a[]; .name == $n) then .
        else .attributes += [{name: $n, displayName: $n, multivalued: $multi,
                              permissions: {view: ["admin"], edit: ["admin"]}}] end)' "${work}/out" > "${work}/b"
must "200 204" PUT "${R}/users/profile" "${work}/b"

echo "== realm roles"
for r in "${ROLES[@]}"; do
    if [ "$(kc GET "${R}/roles/${r}")" = 404 ]; then
        jq -n --arg r "${r}" '{name: $r, description: "FAP IoT & AI role, from the role credential (wallet login)"}' > "${work}/b"
        must 201 POST "${R}/roles" "${work}/b"
        echo "   created ${r}"
    fi
done

# flow ALIAS PROVIDER [CONFIG_JSON] -> creates a top-level flow with one REQUIRED
# execution when the flow doesn't exist; prints the flow id
flow() {
    local alias="$1" provider="$2" config="${3:-}" enc id
    enc="$(jq -rn --arg a "${alias}" '$a|@uri')"
    must 200 GET "${R}/authentication/flows"
    id="$(jq -r --arg a "${alias}" '.[] | select(.alias == $a) | .id' "${work}/out")"
    if [ -z "${id}" ]; then
        jq -n --arg a "${alias}" '{alias: $a, providerId: "basic-flow", topLevel: true, builtIn: false,
            description: "Wallet login through the guard (setup-broker.sh)"}' > "${work}/b"
        must 201 POST "${R}/authentication/flows" "${work}/b"
        jq -n --arg p "${provider}" '{provider: $p}' > "${work}/b"
        must 201 POST "${R}/authentication/flows/${enc}/executions/execution" "${work}/b"
        must 200 GET "${R}/authentication/flows/${enc}/executions"
        jq '.[0] | .requirement = "REQUIRED"' "${work}/out" > "${work}/b"
        local ex; ex="$(jq -r .id "${work}/b")"
        must "202 204" PUT "${R}/authentication/flows/${enc}/executions" "${work}/b"
        if [ -n "${config}" ]; then
            printf '%s' "${config}" > "${work}/b"
            must 201 POST "${R}/authentication/executions/${ex}/config" "${work}/b"
        fi
        must 200 GET "${R}/authentication/flows"
        id="$(jq -r --arg a "${alias}" '.[] | select(.alias == $a) | .id' "${work}/out")"
        echo "   flow created: ${alias}" >&2
    fi
    printf '%s' "${id}"
}

echo "== flows"
FIRST_LOGIN="${ALIAS} first login"
flow "${FIRST_LOGIN}" idp-create-user-if-unique >/dev/null
BROWSER_ID=""
if [ "${WALLET_ONLY}" = 1 ]; then
    BROWSER_ID="$(flow "${ALIAS} wallet only" identity-provider-redirector \
        "$(jq -cn --arg a "${ALIAS}" '{alias: ($a + "-redirect"), config: {defaultProvider: $a}}')")"
fi

echo "== identity provider ${ALIAS} -> ${GUARD_ISSUER}"
jq -n --arg alias "${ALIAS}" --arg iss "${GUARD_ISSUER}" --arg back "${BACK}" --arg cid "${GUARD_CLIENT_ID}" \
      --rawfile sec "${GUARD_CLIENT_SECRET_FILE}" --arg auth "${GUARD_CLIENT_AUTH}" --arg first "${FIRST_LOGIN}" '{
    alias: $alias, displayName: "Wallet login", providerId: "oidc", enabled: true,
    trustEmail: false, storeToken: false, addReadTokenRoleOnCreate: false, linkOnly: false,
    hideOnLogin: false, firstBrokerLoginFlowAlias: $first, postBrokerLoginFlowAlias: "",
    config: {
        issuer: $iss,
        authorizationUrl: ($iss + "oauth2/auth"),
        tokenUrl: ($back + "oauth2/token"),
        jwksUrl: ($back + ".well-known/jwks.json"),
        useJwksUrl: "true", validateSignature: "true",
        disableUserInfo: "true",
        clientId: $cid, clientSecret: ($sec | rtrimstr("\n")),
        clientAuthMethod: $auth,
        defaultScope: "openid",
        pkceEnabled: "true", pkceMethod: "S256",
        syncMode: "FORCE",
        backchannelSupported: "false",
        prompt: "login",
        guiOrder: "0"
    }}' > "${work}/b"
if [ "$(kc GET "${R}/identity-provider/instances/${ALIAS}")" = 200 ]; then
    must "200 204" PUT "${R}/identity-provider/instances/${ALIAS}" "${work}/b"
else
    must 201 POST "${R}/identity-provider/instances" "${work}/b"
fi
rm -f "${work}/b"

echo "== identity provider mappers"
idp_mapper() { # NAME TYPE CONFIG_JSON
    local id
    must 200 GET "${R}/identity-provider/instances/${ALIAS}/mappers"
    id="$(jq -r --arg n "$1" '.[] | select(.name == $n) | .id' "${work}/out")"
    jq -n --arg n "$1" --arg t "$2" --arg a "${ALIAS}" --argjson c "$3" --arg id "${id}" \
        '{name: $n, identityProviderAlias: $a, identityProviderMapper: $t, config: ({syncMode: "FORCE"} + $c)}
         + (if $id == "" then {} else {id: $id} end)' > "${work}/b"
    if [ -n "${id}" ]; then must "200 204" PUT "${R}/identity-provider/instances/${ALIAS}/mappers/${id}" "${work}/b"
    else must 201 POST "${R}/identity-provider/instances/${ALIAS}/mappers" "${work}/b"; fi
}
idp_mapper org_did oidc-user-attribute-idp-mapper '{"claim": "org_did", "user.attribute": "org_did"}'
idp_mapper purpose oidc-user-attribute-idp-mapper '{"claim": "purpose", "user.attribute": "purpose"}'
idp_mapper holder_did oidc-user-attribute-idp-mapper '{"claim": "sub", "user.attribute": "holder_did"}'
for r in "${ROLES[@]}"; do
    idp_mapper "role ${r}" oidc-role-idp-mapper "$(jq -cn --arg r "${r}" '{"claim": "roles", "claim.value": $r, "role": $r}')"
done

echo "== client ${APP}"
redirects="$(csv "${APP_REDIRECT_URIS}")"
origins="$(csv "${APP_WEB_ORIGINS:-}")"
[ "${origins}" != '[]' ] || origins="$(jq -c '[.[] | capture("^(?<o>[a-z]+://[^/]+)").o] | unique' <<<"${redirects}")"
logout="$(csv "${APP_POST_LOGOUT_URIS:-${APP_REDIRECT_URIS}}")"
must 200 GET "${R}/clients?clientId=$(jq -rn --arg c "${APP}" '$c|@uri')"
CID="$(jq -r '.[0].id // empty' "${work}/out")"
jq -n --arg c "${APP}" --argjson ru "${redirects}" --argjson wo "${origins}" --argjson lo "${logout}" \
      --arg life "${LIFESPAN}" --arg browser "${BROWSER_ID}" '{
    clientId: $c, name: $c, enabled: true, protocol: "openid-connect",
    publicClient: true, standardFlowEnabled: true, directAccessGrantsEnabled: false,
    implicitFlowEnabled: false, serviceAccountsEnabled: false, frontchannelLogout: true,
    redirectUris: $ru, webOrigins: $wo,
    attributes: {
        "pkce.code.challenge.method": "S256",
        "post.logout.redirect.uris": ($lo | join("##")),
        "access.token.lifespan": $life,
        "client.session.idle.timeout": $life,
        "client.session.max.lifespan": $life,
        "use.refresh.tokens": "false",
        "client_credentials.use_refresh_token": "false"
    },
    authenticationFlowBindingOverrides: (if $browser == "" then {} else {browser: $browser} end)
}' > "${work}/b"
if [ -n "${CID}" ]; then
    must "200 204" PUT "${R}/clients/${CID}" "${work}/b"
else
    must 201 POST "${R}/clients" "${work}/b"
    must 200 GET "${R}/clients?clientId=$(jq -rn --arg c "${APP}" '$c|@uri')"
    CID="$(jq -r '.[0].id' "${work}/out")"
fi
# no offline token: it would outlive a revoked credential
must 200 GET "${R}/clients/${CID}/optional-client-scopes"
off="$(jq -r '.[] | select(.name == "offline_access") | .id' "${work}/out")"
[ -z "${off}" ] || must 204 DELETE "${R}/clients/${CID}/optional-client-scopes/${off}"

echo "== client mappers: roles, org_did, purpose, holder_did at the top level; audience ${AUDIENCE}"
client_mapper() { # NAME TYPE CONFIG_JSON
    local id
    must 200 GET "${R}/clients/${CID}/protocol-mappers/models"
    id="$(jq -r --arg n "$1" '.[] | select(.name == $n) | .id' "${work}/out")"
    jq -n --arg n "$1" --arg t "$2" --argjson c "$3" --arg id "${id}" \
        '{name: $n, protocol: "openid-connect", protocolMapper: $t, config: $c} + (if $id == "" then {} else {id: $id} end)' > "${work}/b"
    if [ -n "${id}" ]; then must "200 204" PUT "${R}/clients/${CID}/protocol-mappers/models/${id}" "${work}/b"
    else must 201 POST "${R}/clients/${CID}/protocol-mappers/models" "${work}/b"; fi
}
claim() { # attribute multivalued
    jq -cn --arg a "$1" --arg m "$2" '{"user.attribute": $a, "claim.name": $a, "jsonType.label": "String", "multivalued": $m,
        "id.token.claim": "true", "access.token.claim": "true", "userinfo.token.claim": "true", "introspection.token.claim": "true"}'
}
client_mapper "audience ${AUDIENCE}" oidc-audience-mapper "$(jq -cn --arg a "${AUDIENCE}" '{"included.custom.audience": $a,
    "access.token.claim": "true", "id.token.claim": "false", "introspection.token.claim": "true"}')"
client_mapper org_did oidc-usermodel-attribute-mapper "$(claim org_did false)"
client_mapper purpose oidc-usermodel-attribute-mapper "$(claim purpose true)"
client_mapper holder_did oidc-usermodel-attribute-mapper "$(claim holder_did false)"
client_mapper roles oidc-usermodel-realm-role-mapper '{"claim.name": "roles", "jsonType.label": "String", "multivalued": "true",
    "id.token.claim": "true", "access.token.claim": "true", "userinfo.token.claim": "true", "introspection.token.claim": "true"}'

echo
echo "done. The applications use the realm as their token issuer:"
echo "   issuer   ${KC_URL}/realms/${REALM}"
echo "   JWKS     ${KC_URL}/realms/${REALM}/protocol/openid-connect/certs"
echo "   client   ${APP} (public, PKCE), audience ${AUDIENCE}, roles claim: roles"
echo "The guard must list ${GUARD_CLIENT_ID} among its clients (confidential, redirect URI"
echo "   ${KC_URL}/realms/${REALM}/broker/${ALIAS}/endpoint) and in its login policy data."
