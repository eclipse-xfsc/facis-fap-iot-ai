#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 32-issuers.sh: the role-credential issuers of the participants, in namespace ${WSTACK_NAMESPACE}:
# the repository's W-Stack test issuer (infrastructure/wstack/local/issuer/issuer.js,
# stock node image, code from a ConfigMap), once per tenant: ${TENANT} (federation:
# participant credentials), ${ORG_A_TENANT} and ${ORG_B_TENANT} (their role credentials). Each signs with its tenant's key (group = tenant id, 20-wstack.sh) and
# registers its types (one per role, FapIotAiRoleCredential, FacisParticipantCredential)
# with the W-Stack, which serves them under https://<tenant host>/api/schema/.
# Offers are made only with the API token (credential-admin, phase 33): the issuing page
# is closed. In-cluster only: no route of its own.
#
#   32-issuers.sh            show
#   32-issuers.sh --apply    deploy or update both
#   32-issuers.sh status

. "$(dirname "$0")/lib.sh"
load_config
require_context

NS="${WSTACK_NAMESPACE}"
SRC="${FAP_DIR}/infrastructure/wstack/local/issuer"
TPL="${FAP_DIR}/infrastructure/wstack/issuer/issuer.yaml.tpl"
need_file "${SRC}/issuer.js"

if [ "${1:-}" = register ]; then REGISTER_ONLY=1; fi
if [ "${1:-}" = status ]; then
  kubectl -n "${NS}" get deploy,svc -l app.kubernetes.io/part-of=fap-issuers
  for t in "${TENANT}" "${ORG_A_TENANT}" "${ORG_B_TENANT}"; do
    log "${t}: $(kubectl -n "${NS}" exec deploy/issuer-${t} -- wget -q -O- -T 5 http://127.0.0.1:8080/types 2>/dev/null | jq -c '[.[]?.id // .[]?] | length' 2>/dev/null || echo '?') types"
  done
  exit 0
fi

if [ "${REGISTER_ONLY:-0}" = 1 ]; then
  issuer() { :; }
else
# The repository's code as it is: a NATS topic per tenant, and role credentials that disclose
# their claims selectively.
step "code ConfigMap (shared)"
CODE="${SITE}/out/issuer"; install -d -m 700 "${CODE}"
cp "${SRC}/issuer.js" "${CODE}/issuer.js"; node --check "${CODE}/issuer.js"
if [ "${APPLY}" = 1 ]; then
  kubectl -n "${NS}" create configmap fap-issuer-code \
    --from-file=issuer.js="${CODE}/issuer.js" --from-file=offers.js="${SRC}/offers.js" --from-file=qrcode.js="${SRC}/qrcode.js" \
    --from-file=page.html="${SRC}/page.html" --from-file=page.css="${SRC}/page.css" --from-file=page.js="${SRC}/page.js" \
    --from-file=facis-logo.svg="${SRC}/facis-logo.svg" --dry-run=client -o yaml \
    | kubectl apply --server-side --field-manager=facis-deploy -f -
fi

issuer() {
  local t="$1" host="$2" g="${3:-$1}" name="issuer-$1"
  step "${name} (did:web:${host}, key ${NS}/${g}/keys/eckey)"
  local tok; tok="$(secret_file "issuer-api-token-${t}")"
  apply_secret "${NS}" "${name}-api" "API_TOKEN=${tok}"
  if [ "${APPLY}" != 1 ]; then log "would deploy ${name}"; return; fi
  kubectl -n "${NS}" create configmap "${name}-env" \
    --from-literal=TENANT="${t}" --from-literal=GROUP="${g}" --from-literal=ORIGIN="https://${host}" \
    --from-literal=NATS_URL="nats://nats.infrastructure.svc.cluster.local:4222" \
    --from-literal=SIGNER_CREDENTIAL_URL="http://signer.${NS}.svc.cluster.local:8080/v1/credential" \
    --from-literal=WELL_KNOWN_URL="http://well-known-service.${NS}.svc.cluster.local:8080" \
    --from-literal=BRIDGE_URL="http://pre-authorization-bridge-service.${NS}.svc.cluster.local:8080" \
    --from-literal=VERIFIER_URL="http://credential-verification-service.${NS}.svc.cluster.local:8080" \
    --from-literal=SIGNER_SIGN_URL="http://signer.${NS}.svc.cluster.local:8080/v1/sign" \
    --dry-run=client -o yaml | kubectl apply -f -
  # the repository's per-tenant manifest (infrastructure/wstack/issuer/issuer.yaml.tpl)
  ISSUER_NAME="${name}" render "${TPL}" "${SITE}/out/issuer/${name}.yaml"
  kubectl -n "${NS}" apply --server-side --field-manager=facis-deploy -f "${SITE}/out/issuer/${name}.yaml"
  kubectl -n "${NS}" rollout restart "deploy/${name}"
  kubectl -n "${NS}" rollout status "deploy/${name}" --timeout=180s
}

fi
# ${TENANT}: the federation issuer of the participant credentials (group default)
issuer "${TENANT}" "${TENANT_HOST}" default
issuer "${ORG_A_TENANT}" "${ORG_A_HOST}"
issuer "${ORG_B_TENANT}" "${ORG_B_HOST}"

# The W-Stack's dummy content signer serves /api/schema/<vct> (tenant route) only for
# tenants registered with it, and keeps that registration in memory: re-run this phase
# (or `32-issuers.sh register --apply`) after it restarts. As up.sh does locally (lib.sh).
register() {
  step "tenants on the dummy content signer"
  local port=28092 pf t h
  kubectl -n "${NS}" port-forward svc/dummycontentsigner "${port}:8080" >/dev/null 2>&1 & pf=$!
  for _ in $(seq 1 20); do curl -s -o /dev/null "http://127.0.0.1:${port}/" && break; sleep 0.5; done
  for t in "${TENANT}" "${ORG_A_TENANT}" "${ORG_B_TENANT}"; do
    h="https://${t}.${ZONE}"
    if [ "${APPLY}" = 1 ]; then
      jq -n --arg h "${h}" '{credentialIssuer: $h, credentialEndpoint: ($h + "/api/issuance/credential"),
          nonceEndpoint: ($h + "/api/nonce"), statusEndpoint: ($h + "/api/status"),
          schemaEndpoint: ($h + "/api/schema"), authorizationServers: [$h]}' \
        | curl -s --max-time 10 -X PUT "http://127.0.0.1:${port}/internal/tenants/${t}" -H 'Content-Type: application/json' \
               --data @- -o /dev/null -w '%{http_code}' | grep -q '^2' && ok "${t}" || warn "${t}: refused"
    else
      log "would register ${t} (${h})"
    fi
  done
  kill "${pf}" 2>/dev/null || true
}
register
