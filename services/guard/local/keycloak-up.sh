#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Keycloak as token issuer, locally (docs/keycloak-broker.md): runs a Keycloak in
# the guard's namespace, at http://localhost:8181 (port-forward), and sets up its
# realm "facis-wallet" (wallet logins only) with the guard as identity provider (../keycloak/setup-broker.sh)
# and the AI Insight UI's client (redirect http://localhost:3000/orce/aiInsight/).
#
# Run after up.sh with the Keycloak values:
#   EXTRA_VALUES=services/guard/local/values-keycloak.yaml services/guard/local/up.sh
#   services/guard/local/keycloak-up.sh
# Then keycloak-e2e.sh, or the UI (docs/keycloak-broker.md, "Manual test").
# Usage: services/guard/local/keycloak-up.sh [down]
# Env:   KUBE_CONTEXT, NAMESPACE (as up.sh)
# The admin password is in the Secret guard-keycloak-admin:
#   kubectl -n guard-local get secret guard-keycloak-admin -o jsonpath='{.data.password}' | base64 -d
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
ns="${NAMESPACE:-guard-local}"
ctx="${KUBE_CONTEXT:-$(kubectl config current-context)}"
k() { kubectl --context "${ctx}" -n "${ns}" "$@"; }
for t in kubectl curl jq openssl base64; do command -v "$t" >/dev/null || { echo "missing: $t" >&2; exit 2; }; done
case "${ctx}" in
    kind-*|k3d-*|minikube|docker-desktop|rancher-desktop|orbstack) ;;
    *) [ "${ALLOW_ANY_CONTEXT:-}" = 1 ] || { echo "refusing context ${ctx}: not a local cluster (ALLOW_ANY_CONTEXT=1 to override)" >&2; exit 2; } ;;
esac

if [ "${1:-}" = down ]; then
    pkill -f "port-forward -n ${ns} svc/guard-keycloak" 2>/dev/null || true
    k delete -f "${here}/keycloak.yaml" --ignore-not-found >/dev/null
    k delete secret guard-keycloak-admin --ignore-not-found >/dev/null
    echo "local Keycloak removed. The guard keeps its broker client until up.sh runs without EXTRA_VALUES."
    exit 0
fi

k get secret guard-clients-local >/dev/null 2>&1 || { echo "no guard-clients-local Secret: run up.sh first" >&2; exit 2; }
k get configmaps -o json | jq -e '[.items[].data.GUARD_FIRST_PARTY_CLIENTS // empty][0] // "" | split(",") | index("facis-keycloak-broker")' >/dev/null \
    || { echo "the guard has no facis-keycloak-broker client: EXTRA_VALUES=${here}/values-keycloak.yaml ${here}/up.sh" >&2; exit 2; }

work="$(mktemp -d)"; chmod 700 "${work}"; trap 'rm -rf "${work}"' EXIT
if ! k get secret guard-keycloak-admin >/dev/null 2>&1; then
    openssl rand -hex 16 | tr -d '\n' > "${work}/pw"
    k create secret generic guard-keycloak-admin --from-file=password="${work}/pw" >/dev/null
    echo "== admin secret created (guard-keycloak-admin)"
fi

echo "== Keycloak (start-dev) in ${ns}"
k apply -f "${here}/keycloak.yaml" >/dev/null
k rollout status deployment/guard-keycloak --timeout 300s >/dev/null

echo "== port-forward http://localhost:8181 -> guard-keycloak"
pkill -f "port-forward -n ${ns} svc/guard-keycloak" 2>/dev/null || true
nohup kubectl --context "${ctx}" port-forward -n "${ns}" svc/guard-keycloak 8181:8080 > "${TMPDIR:-/tmp}/guard-keycloak-port-forward.log" 2>&1 &
for _ in $(seq 1 30); do curl -sf -o /dev/null http://localhost:8181/realms/master && break; sleep 1; done
curl -sf -o /dev/null http://localhost:8181/realms/master || { echo "Keycloak does not answer on http://localhost:8181" >&2; exit 1; }

k get secret guard-keycloak-admin -o jsonpath='{.data.password}' | base64 -d > "${work}/pw"
k get secret guard-clients-local -o jsonpath='{.data.facis-keycloak-broker}' | base64 -d > "${work}/broker"

echo "== realm facis-wallet: the guard as identity provider"
KC_URL=http://localhost:8181 KC_REALM=facis-wallet CREATE_REALM=1 KC_ADMIN_USER=admin KC_ADMIN_PASSWORD_FILE="${work}/pw" \
GUARD_ISSUER=http://localhost:8444/ GUARD_BACKCHANNEL_URL=http://guard-edge:8080/ \
GUARD_CLIENT_ID=facis-keycloak-broker GUARD_CLIENT_SECRET_FILE="${work}/broker" \
APP_CLIENT_ID=facis-ai-insight-ui APP_REDIRECT_URIS='http://localhost:3000/orce/aiInsight/*' \
    "${here}/../keycloak/setup-broker.sh"
echo
echo "Keycloak up: http://localhost:8181 (console /admin, user admin). Next: ${here}/keycloak-e2e.sh"
