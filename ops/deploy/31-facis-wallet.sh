#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 31-facis-wallet.sh: realm facis-wallet on the existing Keycloak, with the guard as its
# only identity provider (Keycloak mode, services/guard/docs/keycloak-broker.md), by the
# repository's own setup-broker.sh. Every access token of this installation comes from this
# realm. One run per application, with the roles and organisations that may log in to it.
# The services' accounts: 45-service-identities.sh keycloak. Idempotent.
#
#   31-facis-wallet.sh            show the settings
#   31-facis-wallet.sh --apply    run setup-broker.sh

. "$(dirname "$0")/lib.sh"
load_config

SCRIPT="${FAP_DIR}/services/guard/keycloak/setup-broker.sh"
need_file "${SCRIPT}"
need_file "${SITE}/secrets/kc-admin-password"
need_file "${SITE}/secrets/guard-client-facis-keycloak-broker"

export KC_URL KC_REALM="${WALLET_REALM}" CREATE_REALM=1
export KC_ADMIN_USER KC_ADMIN_PASSWORD_FILE="${SITE}/secrets/kc-admin-password"
export GUARD_ISSUER="https://${LOGIN_HOST}/"
# Keycloak refuses an identity provider whose token URL is plain http ("requires secure
# connections"), so the backchannel is the guard's public https host: this phase needs
# DNS for ${LOGIN_HOST} and the guard's certificate (30-guard.sh status).
export GUARD_BACKCHANNEL_URL="${GUARD_BACKCHANNEL_URL:-${GUARD_ISSUER}}"
curl -fsS --max-time 10 "${GUARD_ISSUER}.well-known/openid-configuration" >/dev/null 2>&1 \
  || [ "${APPLY}" != 1 ] || die "${GUARD_ISSUER} is not reachable over https yet (DNS, certificate)"
export GUARD_CLIENT_SECRET_FILE="${SITE}/secrets/guard-client-facis-keycloak-broker"
OUT="${SITE}/out/facis-wallet"; install -d -m 700 "${OUT}"
# app CLIENT ROLES ORGS AUDIENCES REDIRECTS LOGOUTS [SECRET_FILE]
app() {
  [ -z "${ONLY:-}" ] || [ "${ONLY}" = "$1" ] || return 0
  step "$1: roles $2; organisations ${3:-all trusted}"
  log "redirects $5"
  [ "${APPLY}" = 1 ] || return 0
  APP_CLIENT_ID="$1" APP_ALLOWED_ROLES="$2" APP_ALLOWED_ORGS="$3" APP_AUDIENCE="$4" APP_REDIRECT_URIS="$5" APP_POST_LOGOUT_URIS="$6" APP_CLIENT_SECRET_FILE="${7:-}" \
    bash "${SCRIPT}" > "${OUT}/$1.log" 2>&1 || { cat "${OUT}/$1.log"; die "$1"; }
  tail -3 "${OUT}/$1.log"
}

step "realm ${WALLET_REALM} on ${KC_URL}"
log "guard issuer ${GUARD_ISSUER}, backchannel ${GUARD_BACKCHANNEL_URL}"
UI="https://${FAP_HOST}/orce/aiInsight/*"
# Role names are shared by all participants: without the organisation, an administrator of
# organisation B would be one here. APP_ORGS opens AI Insight and Superset to others.
ORGS="${APP_ORGS:-did:web:${ORG_A_HOST}}"
# A person's token opens the lakehouse itself only when Trino asks the policy engine about
# them (46-trino-login.sh policy); before that it would open everything.
LAKE="$(kubectl -n "${TRINO_NAMESPACE}" get trinocluster "${TRINO_CLUSTER}" -o json | jq -r 'if .spec.clusterConfig.authorization.opa then ",facis-lakehouse" else "" end')"
# LAKEHOUSE_PEOPLE=no: before the policy is switched off (46-trino-login.sh policy-off)
P="${LAKE}"; [ "${LAKEHOUSE_PEOPLE:-yes}" = yes ] || LAKE=
log "Trino's policy: $([ -n "${LAKE}" ] && echo on || echo "off, people get no lakehouse token")"
# ONLY=<client> for one application
app facis-ai-insight-ui administrator,data_scientist,data_analyst "${ORGS}" "facis-ai-insight,facis-lakehouse-api${LAKE}" "${UI}" "${UI}"
# Trino itself (its web page, SQL clients): every role of both organisations, its policy
# decides what each may read. It sends no PKCE challenge.
if [ -n "${P}" ]; then
  T="https://$(kubectl -n "${TRINO_NAMESPACE}" get svc trino-coordinator -o jsonpath='{.status.loadBalancer.ingress[0].ip}'):8443"
  APP_PKCE=off app facis-trino administrator,data_engineer,data_scientist,data_analyst,operator "did:web:${ORG_A_HOST},did:web:${ORG_B_HOST}" "${LAKE#,}" \
    "${T}/oauth2/callback" "${T}/ui/logout/logout.html" "$(secret_file kc-client-facis-trino)"
fi
# NiFi gives everybody who is let in full rights over organisation A's pipelines:
# administrators of organisation A only. Behind the Ingress it writes the port into its
# addresses, and the match is exact.
nifi() { local h o=; for h in "${NIFI_HOST}" "${NIFI_HOST}:443" "${NIFI_LB}"; do o="${o},https://${h}/$1"; done; printf '%s' "${o#,}"; }
app facis-nifi administrator "did:web:${ORG_A_HOST}" "" "$(nifi nifi-api/access/oidc/callback)" "$(nifi nifi/logout-complete)" "$(secret_file guard-client-facis-nifi)"
app facis-superset administrator,data_engineer,data_scientist,data_analyst,operator "${ORGS}" "" "https://${SUPERSET_HOST}/oauth-authorized/facis-guard" "https://${SUPERSET_HOST}/login/" \
  "$(secret_file guard-client-facis-superset)"
if [ "${APPLY}" = 1 ]; then
  log "issuer: $(curl -fsS "${KC_URL}/realms/${WALLET_REALM}/.well-known/openid-configuration" | jq -r .issuer)"
else
  log "dry run: rerun with --apply"
fi
