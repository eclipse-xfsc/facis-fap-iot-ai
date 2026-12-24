#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 37-apisix.sh: the REST data gateway of CR Flow D (infrastructure/apisix/apisix.yaml) in
# namespace orce, with the deploy-time values of its README checklist:
#   - trusted issuer: Keycloak (realm facis-wallet), discovery and JWKS over its public
#     https host (egress 443 in the manifest's NetworkPolicy); bearer_only + use_jwks, so
#     the token is checked locally: audience facis-lakehouse-api, which Keycloak puts in
#     the AI Insight client's tokens (31-facis-wallet.sh). The client secret is never used in
#     that mode; Secret facis-apisix-oidc holds a random value the plugin requires;
#   - policy engine: the guard's (guard-facis-guard-policy.guard:8181), package facis.apisix;
#   - upstream: connector A (facis-dsp-connector-orce:1880, /api/data/*).
# Left as in the manifest: the http-logger target facis-log-intake (a placeholder, no log
# stack on this cluster: the plugin logs its failed batches), the image by tag.
# The Ingress /lakehouse is 38-ingress.sh.
#
#   37-apisix.sh [--apply]

. "$(dirname "$0")/lib.sh"
load_config
require_context

NS="${ORCE_NAMESPACE:-orce}"
OUT="${SITE}/out/apisix"; install -d -m 700 "${OUT}"
ISS="${KC_URL}/realms/${WALLET_REALM}"
POLICY="${POLICY_ENGINE_URL}"

step "manifest with the deploy-time values"
# Only the values the manifest marks as set at deploy time: REPLACE-AT-DEPLOY, and the
# local guard's address and namespace that its comments mark "deploy-time".
sed -e "s#\"REPLACE-AT-DEPLOY: <trusted-issuer>/.well-known/openid-configuration\"#\"${ISS}/.well-known/openid-configuration\"#" \
    -e "s#\"REPLACE-AT-DEPLOY: <trusted-issuer>\"#\"${ISS}\"#" \
    -e "s#http://guard-policy.guard-local.svc.cluster.local:8181#${POLICY}#" \
    -e "s#\"REPLACE-AT-DEPLOY: \(http://\)\{0,1\}<guard-release>-policy.<guard-namespace>.svc.cluster.local:8181\"#\"${POLICY}\"#" \
    -e "s#kubernetes.io/metadata.name: guard-local#kubernetes.io/metadata.name: ${GUARD_NAMESPACE:-guard}#" \
    "${FAP_DIR}/infrastructure/apisix/apisix.yaml" > "${OUT}/apisix.yaml"
if grep -vE '^[[:space:]]*#' "${OUT}/apisix.yaml" | grep -n 'REPLACE-AT-DEPLOY\|guard-local'; then die "unreplaced deploy-time value"; fi
grep -nE 'discovery|valid_issuers|host: "http' "${OUT}/apisix.yaml" | sed 's/^/   /'

step "Secret facis-apisix-oidc (unused by bearer_only + use_jwks, required by the plugin)"
CS="$(secret_file apisix-oidc-client-secret)"
apply_secret "${NS}" facis-apisix-oidc "client-secret=${CS}"

step "Secret facis-apisix-decision-hmac (signs the decision headers, shared with connector A)"
SIG="$(secret_file facis-decision-hmac)"
apply_secret "${NS}" facis-apisix-decision-hmac "hmac-secret=${SIG}"

step "apply"
if [ "${APPLY}" = 1 ]; then
  kubectl apply --server-side --force-conflicts --field-manager=facis-deploy -f "${OUT}/apisix.yaml"
  kubectl -n "${NS}" rollout restart deploy/facis-apisix
  kubectl -n "${NS}" rollout status deploy/facis-apisix --timeout=5m
else
  log "would apply ${OUT}/apisix.yaml"
fi
