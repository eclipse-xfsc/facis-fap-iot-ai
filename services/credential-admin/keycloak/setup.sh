#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Sets up a Keycloak realm (the FACIS realm) for the organisation credential
# administration app. Idempotent: run it again after changing a setting.
#
# Creates or updates:
#   - the confidential client facis-credential-admin (authorization code with
#     PKCE S256, service account), its secret from CLIENT_SECRET_FILE;
#   - its client role credential_admin;
#   - a mapper putting the user attribute org_did in the tokens (Keycloak
#     resolves it from the user's groups), and one putting the client's roles
#     in the ID token;
#   - the service account's rights to list users and groups (realm-management
#     view-users, query-groups);
#   - the organisation: a group ORG_GROUP with the attribute org_did=ORG_DID;
#   - optionally (QA_PASSWORD_FILE set) two test accounts in that group:
#     qa-credential-admin (credential_admin) and qa-employee.
#
# Settings (environment):
#   KC_URL                  Keycloak base URL            default http://localhost:8180
#   KC_REALM                realm                        default facis
#   KC_ADMIN_USER           master realm admin           default admin
#   KC_ADMIN_PASSWORD_FILE  file holding its password    required
#   APP_URL                 the app's public URL         default http://localhost:8099
#   CLIENT_SECRET_FILE      the client secret; created (random) when missing   required
#   ORG_DID                 the organisation's did:web   required
#   ORG_GROUP               the organisation's group     default the DID's host
#   QA_PASSWORD_FILE        password of the two test accounts; no test accounts without it
# Secrets are read from files, never from the command line.
set -Eeuo pipefail

KC_URL="${KC_URL:-http://localhost:8180}"; KC_URL="${KC_URL%/}"
KC_REALM="${KC_REALM:-facis}"
KC_ADMIN_USER="${KC_ADMIN_USER:-admin}"
APP_URL="${APP_URL:-http://localhost:8099}"; APP_URL="${APP_URL%/}"
CLIENT_ID=facis-credential-admin
ADMIN_ROLE=credential_admin
: "${KC_ADMIN_PASSWORD_FILE:?set KC_ADMIN_PASSWORD_FILE to a file holding the Keycloak admin password}"
: "${CLIENT_SECRET_FILE:?set CLIENT_SECRET_FILE: the client secret file, created when missing}"
: "${ORG_DID:?set ORG_DID to the organisation did:web}"
[[ "${ORG_DID}" =~ ^did:web:[A-Za-z0-9.%-]+(:[A-Za-z0-9._%-]+)*$ ]] || { echo "FAIL: ORG_DID is not a did:web" >&2; exit 2; }
ORG_GROUP="${ORG_GROUP:-$(printf '%s' "${ORG_DID#did:web:}" | cut -d: -f1)}"
for t in curl jq openssl; do command -v "$t" >/dev/null || { echo "FAIL: $t is required" >&2; exit 2; }; done

if [[ ! -s "${CLIENT_SECRET_FILE}" ]]; then
    (umask 077; openssl rand -hex 32 > "${CLIENT_SECRET_FILE}")
    echo "created a client secret in ${CLIENT_SECRET_FILE}"
fi
SECRET="$(tr -d '\r\n' < "${CLIENT_SECRET_FILE}")"

# --- admin API -----------------------------------------------------------------------
TOKEN="$(tr -d '\r\n' < "${KC_ADMIN_PASSWORD_FILE}" | curl -fsS "${KC_URL}/realms/master/protocol/openid-connect/token" \
    -d grant_type=password -d client_id=admin-cli --data-urlencode "username=${KC_ADMIN_USER}" --data-urlencode "password@-" | jq -r .access_token)"
[[ -n "${TOKEN}" && "${TOKEN}" != null ]] || { echo "FAIL: no admin token from ${KC_URL}" >&2; exit 1; }
A="${KC_URL}/admin/realms/${KC_REALM}"
api() { # method path [json]
    local m=$1 p=$2
    if [[ $# -ge 3 ]]; then
        curl -fsS -X "$m" "${A}${p}" -H "authorization: Bearer ${TOKEN}" -H 'content-type: application/json' --data-binary @- <<<"$3"
    else
        curl -fsS -X "$m" "${A}${p}" -H "authorization: Bearer ${TOKEN}"
    fi
}
ok() { printf '  ok  %s\n' "$*"; }
uri() { jq -rn --arg v "$1" '$v|@uri'; }

api GET "" >/dev/null || { echo "FAIL: realm ${KC_REALM} not found at ${KC_URL}" >&2; exit 1; }

# --- the client ----------------------------------------------------------------------
client_json="$(jq -n --arg id "${CLIENT_ID}" --arg url "${APP_URL}" --arg secret "${SECRET}" '{
  clientId: $id, name: "Organisation credentials", enabled: true, protocol: "openid-connect",
  publicClient: false, clientAuthenticatorType: "client-secret", secret: $secret,
  standardFlowEnabled: true, implicitFlowEnabled: false, directAccessGrantsEnabled: false, serviceAccountsEnabled: true,
  redirectUris: [($url + "/callback")], webOrigins: [$url], rootUrl: $url, baseUrl: ($url + "/"),
  attributes: { "pkce.code.challenge.method": "S256", "post.logout.redirect.uris": ($url + "/"), "frontchannel.logout": "false" } }')"
cid="$(api GET "/clients?clientId=${CLIENT_ID}" | jq -r '.[0].id // empty')"
if [[ -z "${cid}" ]]; then api POST /clients "${client_json}" >/dev/null; cid="$(api GET "/clients?clientId=${CLIENT_ID}" | jq -r '.[0].id')"; ok "client ${CLIENT_ID} created"
else api PUT "/clients/${cid}" "$(jq --arg i "${cid}" '. + {id: $i}' <<<"${client_json}")" >/dev/null; ok "client ${CLIENT_ID} updated"; fi

api GET "/clients/${cid}/roles/${ADMIN_ROLE}" >/dev/null 2>&1 || api POST "/clients/${cid}/roles" "$(jq -n --arg r "${ADMIN_ROLE}" '{name: $r, description: "Grants and revokes the role credentials of the organisation'"'"'s people"}')" >/dev/null
ok "client role ${ADMIN_ROLE}"

mapper="$(jq -n '{name: "org_did", protocol: "openid-connect", protocolMapper: "oidc-usermodel-attribute-mapper",
  config: {"user.attribute": "org_did", "claim.name": "org_did", "jsonType.label": "String", "id.token.claim": "true",
           "access.token.claim": "true", "userinfo.token.claim": "true", "multivalued": "true", "aggregate.attrs": "true"}}')"
mid="$(api GET "/clients/${cid}/protocol-mappers/models" | jq -r '.[] | select(.name=="org_did") | .id' | head -1)"
if [[ -z "${mid}" ]]; then api POST "/clients/${cid}/protocol-mappers/models" "${mapper}" >/dev/null
else api PUT "/clients/${cid}/protocol-mappers/models/${mid}" "$(jq --arg i "${mid}" '. + {id: $i}' <<<"${mapper}")" >/dev/null; fi
ok "mapper org_did (user attribute, resolved from the groups)"

# The app reads the administrator role from the ID token. Keycloak's default
# "roles" scope puts client roles in the access token only, so this client adds
# its own roles to the ID token too.
rmapper="$(jq -n --arg c "${CLIENT_ID}" '{name: "client roles in ID token", protocol: "openid-connect", protocolMapper: "oidc-usermodel-client-role-mapper",
  config: {"usermodel.clientRoleMapping.clientId": $c, "claim.name": "resource_access.${client_id}.roles", "jsonType.label": "String",
           "multivalued": "true", "id.token.claim": "true", "access.token.claim": "true", "userinfo.token.claim": "false"}}')"
rmid="$(api GET "/clients/${cid}/protocol-mappers/models" | jq -r '.[] | select(.name=="client roles in ID token") | .id' | head -1)"
if [[ -z "${rmid}" ]]; then api POST "/clients/${cid}/protocol-mappers/models" "${rmapper}" >/dev/null
else api PUT "/clients/${cid}/protocol-mappers/models/${rmid}" "$(jq --arg i "${rmid}" '. + {id: $i}' <<<"${rmapper}")" >/dev/null; fi
ok "mapper: ${ADMIN_ROLE} and the client's other roles in the ID token"

# the service account lists users and groups
sa="$(api GET "/clients/${cid}/service-account-user" | jq -r .id)"
rm_id="$(api GET "/clients?clientId=realm-management" | jq -r '.[0].id')"
roles="$(api GET "/clients/${rm_id}/roles" | jq -c '[.[] | select(.name=="view-users" or .name=="query-groups") | {id, name}]')"
api POST "/users/${sa}/role-mappings/clients/${rm_id}" "${roles}" >/dev/null
ok "service account: view-users, query-groups"

# --- the organisation ----------------------------------------------------------------
gid="$(api GET "/groups?search=$(uri "${ORG_GROUP}")&exact=true" | jq -r --arg n "${ORG_GROUP}" '.[] | select(.name==$n) | .id' | head -1)"
group_json="$(jq -n --arg n "${ORG_GROUP}" --arg d "${ORG_DID}" '{name: $n, attributes: {org_did: [$d]}}')"
if [[ -z "${gid}" ]]; then api POST /groups "${group_json}" >/dev/null; gid="$(api GET "/groups?search=$(uri "${ORG_GROUP}")&exact=true" | jq -r --arg n "${ORG_GROUP}" '.[] | select(.name==$n) | .id' | head -1)"
else api PUT "/groups/${gid}" "$(jq --arg i "${gid}" '. + {id: $i}' <<<"${group_json}")" >/dev/null; fi
ok "group ${ORG_GROUP} (org_did=${ORG_DID})"

# --- test accounts (QA) ---------------------------------------------------------------
if [[ -n "${QA_PASSWORD_FILE:-}" ]]; then
    pw="$(tr -d '\r\n' < "${QA_PASSWORD_FILE}")"
    domain="${ORG_GROUP}"
    for u in qa-credential-admin qa-employee; do
        uid="$(api GET "/users?username=${u}&exact=true" | jq -r '.[0].id // empty')"
        user_json="$(jq -n --arg u "$u" --arg e "${u}@${domain}" --arg f "$( [[ $u == qa-employee ]] && echo Employee || echo Administrator )" \
            '{username: $u, email: $e, emailVerified: true, enabled: true, firstName: "QA", lastName: $f, requiredActions: []}')"
        if [[ -z "${uid}" ]]; then api POST /users "${user_json}" >/dev/null; uid="$(api GET "/users?username=${u}&exact=true" | jq -r '.[0].id')"
        else api PUT "/users/${uid}" "${user_json}" >/dev/null; fi
        api PUT "/users/${uid}/reset-password" "$(jq -n --arg p "${pw}" '{type: "password", value: $p, temporary: false}')" >/dev/null
        api PUT "/users/${uid}/groups/${gid}" >/dev/null
        ok "test account ${u} (${u}@${domain}) in ${ORG_GROUP}"
    done
    admin_uid="$(api GET "/users?username=qa-credential-admin&exact=true" | jq -r '.[0].id')"
    api POST "/users/${admin_uid}/role-mappings/clients/${cid}" "$(api GET "/clients/${cid}/roles/${ADMIN_ROLE}" | jq -c '[{id, name}]')" >/dev/null
    ok "qa-credential-admin has ${ADMIN_ROLE}"
fi

echo "done: issuer ${KC_URL}/realms/${KC_REALM}, client ${CLIENT_ID}, redirect ${APP_URL}/callback"
