#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Runs the organisation credential administration app on this machine, against
# the local Keycloak (realm facis) and the local W-Stack on kind: the test
# issuer and the status list service are reached by port-forward. Ctrl-C stops
# everything. The app is then at http://localhost:8099.
#
# Settings (environment):
#   CLIENT_SECRET_FILE  the client secret keycloak/setup.sh wrote      required
#   ISSUER_TOKEN_FILE   the test issuer's API token (the same file as ISSUER_API_TOKEN_FILE
#                       given to infrastructure/wstack/local/issuer/deploy.sh)   required
#   KC_URL              default http://localhost:8180;  KC_REALM default facis
#   APP_PORT            default 8099
#   DATA_FILE           default ~/.local/state/facis-credential-admin/data.json
#   WEB_WALLETS         default walt.id on http://localhost:7106
#   STATUS_URL_OVERRIDE another status list address (manual test CA-16: a closed port)
#   W-Stack settings as infrastructure/wstack/local/up.sh (WSTACK_CONTEXT, WSTACK_ZONE, ...)
set -Eeuo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "${here}/../../.." && pwd)"
# shellcheck source=../../../infrastructure/wstack/local/lib.sh
. "${repo}/infrastructure/wstack/local/lib.sh"
require_local_context
: "${CLIENT_SECRET_FILE:?set CLIENT_SECRET_FILE (written by keycloak/setup.sh)}"
: "${ISSUER_TOKEN_FILE:?set ISSUER_TOKEN_FILE (the test issuer API token file)}"
command -v node >/dev/null || { echo "FAIL: node 20+ is required" >&2; exit 2; }
KC_URL="${KC_URL:-http://localhost:8180}"; KC_URL="${KC_URL%/}"
KC_REALM="${KC_REALM:-facis}"
port="${APP_PORT:-8099}"
data="${DATA_FILE:-${HOME}/.local/state/facis-credential-admin/data.json}"
mkdir -p "$(dirname "${data}")"
# in a variable: a } inside ${VAR:-...} would end the expansion early
default_wallets='[{"name":"walt.id","url":"http://localhost:7106/?link={offer}"}]'

"${K[@]}" -n "${TENANT_NS}" get svc local-issuer status-list-service >/dev/null || { echo "FAIL: the test issuer or the status list service is missing in ${TENANT_NS}" >&2; exit 1; }
# A port-forward is tied to one pod: when the pod is replaced (the issuer
# redeployed, a restart), it ends. Each one is started again until Ctrl-C.
pids=()
forward() { # service local-port
    while true; do
        "${K[@]}" -n "${TENANT_NS}" port-forward --address 127.0.0.1 "svc/$1" "$2:8080" >/dev/null 2>&1 || true
        echo "port-forward to $1 ended: starting it again" >&2
        sleep 2
    done
}
cleanup() { for p in "${pids[@]}"; do pkill -P "$p" 2>/dev/null || true; kill "$p" 2>/dev/null || true; done; }
trap cleanup EXIT
trap 'exit 130' INT TERM
forward local-issuer 18086 & pids+=($!)
forward status-list-service 18087 & pids+=($!)
sleep 2

export PORT="${port}" PUBLIC_URL="http://localhost:${port}" \
    OIDC_ISSUER="${KC_URL}/realms/${KC_REALM}" OIDC_CLIENT_SECRET_FILE="${CLIENT_SECRET_FILE}" \
    KEYCLOAK_URL="${KC_URL}" KEYCLOAK_REALM="${KC_REALM}" \
    ISSUER_URL="http://127.0.0.1:18086" ISSUER_TOKEN_FILE="${ISSUER_TOKEN_FILE}" ISSUER_ORIGIN="https://${TENANT_HOST}" \
    STATUS_URL="${STATUS_URL_OVERRIDE:-http://127.0.0.1:18087}" STATUS_TENANT="${TENANT}" DATA_FILE="${data}" \
    WEB_WALLETS="${WEB_WALLETS:-${default_wallets}}"
echo "app: http://localhost:${port}   records: ${data}   (Ctrl-C to stop)"
node "${here}/../app/server.js" & pids+=($!)
wait "${pids[-1]}"
