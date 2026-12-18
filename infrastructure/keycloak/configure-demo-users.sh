#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Idempotently create the demo personas of Flow D (Lakehouse & AI access) in the
# Keycloak realm: realm roles from the OPA vocabulary, demo users with purpose /
# org_did attributes, the claim mappers that put them into access tokens, and the
# `trino` client used by the ai-insight-service to obtain its Trino token.
#
# Why:
#   The ai-insight UI dispatcher and the ai-insight flows verify the Keycloak
#   token and then ask the policy engine (OPA) with the token's claims:
#   realm_access.roles (AI_INSIGHT_AUTH__ROLES_CLAIM=realm_access.roles),
#   purpose and org_did. Without the mappers below, `purpose`/`org_did` are absent
#   and every ai_insight decision denies ("the ai_insight purpose must be
#   declared"). AI_INSIGHT_AUTH__AUDIENCE needs an `aud` claim on the token.
#
# Personas (password via env DEMO_PASSWORD, required, no default):
#   demo-scientist  role data_scientist  purpose ai_insight  -> 200 path (insight)
#   demo-analyst    role data_analyst    purpose analytics   -> 403 (purpose) path
#   demo-operator   role operator        purpose operations  -> 403 (no AI role) path
#
# Usage:
#   KEYCLOAK_BASE=https://keycloak.internal.example KEYCLOAK_ADMIN_USER=admin \
#     KEYCLOAK_ADMIN_PASSWORD=... DEMO_PASSWORD=... \
#     bash infrastructure/keycloak/configure-demo-users.sh
#
# Env: KEYCLOAK_BASE and DEMO_PASSWORD are REQUIRED, no defaults — this script
#      must never point at a live identity server with a known password.
#      KEYCLOAK_REALM (default facis), TRINO_CLIENT_SECRET.
set -euo pipefail

: "${KEYCLOAK_BASE:?KEYCLOAK_BASE must be set explicitly (no default — never target a live server by default)}"
: "${DEMO_PASSWORD:?DEMO_PASSWORD must be set explicitly (no default known password)}"
KC_BASE="$KEYCLOAK_BASE"
REALM="${KEYCLOAK_REALM:-facis}"
DEMO_PASSWORD="$DEMO_PASSWORD"
TRINO_CLIENT_SECRET="${TRINO_CLIENT_SECRET:-}"
# required: the trino client must not be created with an empty secret
[ -n "$TRINO_CLIENT_SECRET" ] || { echo "TRINO_CLIENT_SECRET must be set (no empty trino client secret)" >&2; exit 1; }
UI_CLIENT="${UI_CLIENT:-facis-ai-insight}"
TRINO_CLIENT="${TRINO_CLIENT:-trino}"

: "${KEYCLOAK_ADMIN_USER:?KEYCLOAK_ADMIN_USER must be set (master realm admin)}"
: "${KEYCLOAK_ADMIN_PASSWORD:?KEYCLOAK_ADMIN_PASSWORD must be set}"

api() { # api METHOD PATH [DATA]
  local method="$1" path="$2" data="${3:-}"
  if [ -n "$data" ]; then
    curl -sS -X "$method" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
      "$KC_BASE/admin/realms/$REALM$path" -d "$data"
  else
    curl -sS -X "$method" -H "Authorization: Bearer $TOKEN" \
      "$KC_BASE/admin/realms/$REALM$path"
  fi
}

jqpy() { python3 -c "import sys,json;d=json.load(sys.stdin);print($1)"; }

echo "[kc] obtaining master-realm admin token"
TOKEN=$(curl -sS --fail -X POST "$KC_BASE/realms/master/protocol/openid-connect/token" \
  -d grant_type=password -d client_id=admin-cli \
  -d "username=$KEYCLOAK_ADMIN_USER" -d "password=$KEYCLOAK_ADMIN_PASSWORD" | jqpy "d['access_token']")

# ── realm roles (OPA vocabulary, infrastructure/opa/bundle/facis/vocabulary/data.json)
for role in administrator data_engineer data_scientist data_analyst operator; do
  if api GET "/roles/$role" | grep -q '"id"'; then
    echo "[kc] realm role $role exists"
  else
    api POST /roles '{"name":"'$role'"}' >/dev/null && echo "[kc] created realm role $role"
  fi
done

# ── demo users with purpose / org_did attributes
create_user() { # create_user USERNAME ROLE PURPOSE ORG_DID
  local u="$1" role="$2" purpose="$3" org="$4"
  local uid
  uid=$(api GET "/users?username=$u&exact=true" | jqpy "d[0]['id'] if d else ''")
  if [ -z "$uid" ]; then
    api POST /users '{"username":"'$u'","enabled":true,"credentials":[{"type":"password","value":"'$DEMO_PASSWORD'","temporary":false}],"attributes":{"purpose":["'$purpose'"],"org_did":["'$org'"]}}' >/dev/null
    uid=$(api GET "/users?username=$u&exact=true" | jqpy "d[0]['id']")
    echo "[kc] created user $u (password: \$DEMO_PASSWORD)"
  else
    # keep attributes + password in sync (idempotent re-run)
    api PUT "/users/$uid" '{"enabled":true,"credentials":[{"type":"password","value":"'$DEMO_PASSWORD'","temporary":false}],"attributes":{"purpose":["'$purpose'"],"org_did":["'$org'"]}}' >/dev/null
    echo "[kc] user $u exists, attributes/password refreshed"
  fi
  local rid
  rid=$(api GET "/roles/$role" | jqpy "d['id']")
  api POST "/users/$uid/role-mappings/realm" '[{"id":"'$rid'","name":"'$role'"}]' >/dev/null
  echo "[kc] user $u <- realm role $role"
}

create_user demo-scientist data_scientist ai_insight did:web:facis.city.example
create_user demo-analyst   data_analyst   analytics  did:web:facis.city.example
create_user demo-operator  operator       operations did:web:facis.city.example

# ── client mappers on the UI client: aud + purpose + org_did claims
client_uuid() { api GET "/clients?clientId=$1" | jqpy "d[0]['id'] if d else ''"; }
add_mapper() { # add_mapper CLIENT_UUID NAME CONFIG_JSON
  local cu="$1" name="$2" cfg="$3"
  if api GET "/clients/$cu/protocol-mappers/models" | grep -q "\"name\":\"$name\""; then
    echo "[kc] mapper $name exists on client"
  else
    api POST "/clients/$cu/protocol-mappers/models" "$cfg" >/dev/null && echo "[kc] added mapper $name"
  fi
}

UI_UUID=$(client_uuid "$UI_CLIENT")
if [ -z "$UI_UUID" ]; then
  echo "[kc] ERROR: client $UI_CLIENT not found — run configure-ai-insight-client.sh context first" >&2
  exit 1
fi

add_mapper "$UI_UUID" "audience" '{"name":"audience","protocol":"openid-connect","protocolMapper":"oidc-audience-mapper","config":{"included.client.audience":"'$UI_CLIENT'","id.token.claim":"false","access.token.claim":"true"}}'
# the APISIX /lakehouse/data route checks aud against its own client_id
# (claim_validator match_with_client_id), so demo tokens must also carry
# aud facis-lakehouse-api or the gateway answers 401
add_mapper "$UI_UUID" "audience-lakehouse" '{"name":"audience-lakehouse","protocol":"openid-connect","protocolMapper":"oidc-audience-mapper","config":{"included.client.audience":"facis-lakehouse-api","id.token.claim":"false","access.token.claim":"true"}}'
add_mapper "$UI_UUID" "purpose-claim" '{"name":"purpose-claim","protocol":"openid-connect","protocolMapper":"oidc-usermodel-attribute-mapper","config":{"user.attribute":"purpose","claim.name":"purpose","jsonType.label":"String","multivalued":"true","id.token.claim":"false","access.token.claim":"true"}}'
add_mapper "$UI_UUID" "org-did-claim" '{"name":"org-did-claim","protocol":"openid-connect","protocolMapper":"oidc-usermodel-attribute-mapper","config":{"user.attribute":"org_did","claim.name":"org_did","jsonType.label":"String","id.token.claim":"false","access.token.claim":"true"}}'

# ── trino client (OIDC password grant for the ai-insight-service GetTrinoToken)
TRINO_UUID=$(client_uuid "$TRINO_CLIENT")
if [ -z "$TRINO_UUID" ]; then
  api POST /clients '{"clientId":"'$TRINO_CLIENT'","enabled":true,"publicClient":false,"secret":"'$TRINO_CLIENT_SECRET'","directAccessGrantsEnabled":true,"serviceAccountsEnabled":true,"protocol":"openid-connect"}' >/dev/null
  TRINO_UUID=$(client_uuid "$TRINO_CLIENT")
  echo "[kc] created confidential client $TRINO_CLIENT (secret: \$TRINO_CLIENT_SECRET)"
else
  echo "[kc] client $TRINO_CLIENT exists"
fi
# service account user for the password grant (integration-guide: FACIS_TRINO_USER)
SA_ID=$(api GET "/clients/$TRINO_UUID/service-account-user" | jqpy "d['id'] if d['id'] else ''")
if [ -z "$SA_ID" ]; then
  api POST "/clients/$TRINO_UUID/service-account-user" '{}' >/dev/null
  echo "[kc] enabled service account on $TRINO_CLIENT"
else
  echo "[kc] service account already enabled on $TRINO_CLIENT"
fi

echo "[kc] done. Demo logins: demo-scientist / demo-analyst / demo-operator (\$DEMO_PASSWORD)"
echo "[kc] token check:"
echo "  curl -s \"$KC_BASE/realms/$REALM/protocol/openid-connect/token\" -d grant_type=password \\"
echo "    -d client_id=$UI_CLIENT -d username=demo-scientist -d \"password=\$DEMO_PASSWORD\" | jq .access_token"
