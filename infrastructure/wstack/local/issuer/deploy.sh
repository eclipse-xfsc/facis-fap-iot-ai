#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Deploys the local W-Stack's test issuer (issuer.js): one credential type per
# role and one for participants, with their own titles. up.sh runs it; it can
# also be run alone on a local W-Stack that is already up. Idempotent.
# Usage: infrastructure/wstack/local/issuer/deploy.sh
# Settings: as up.sh (settings.example.env), or WSTACK_CONTEXT and WSTACK_HOST.
# ISSUER_API_TOKEN_FILE: a file holding the API token (32+ characters, no
# whitespace) the organisation credential administration app sends; with it,
# offers are made only through that app. `off` removes the token and opens the
# issuing page again. Unset: the issuer keeps what it has, so that re-running
# up.sh doesn't open it silently (set it in settings.env to make it stick).
set -Eeuo pipefail
# shellcheck source=../lib.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/lib.sh"
require_local_context
host="${WSTACK_HOST:-${TENANT_HOST}}"
case "${host}" in ""|*.) echo "FAIL: set WSTACK_HOST to the tenant host (or WSTACK_ZONE)" >&2; exit 2 ;; esac
here="${LOCAL_DIR}/issuer"
k() { "${K[@]}" -n "${TENANT_NS}" "$@"; }
k create configmap local-issuer-code --from-file=issuer.js="${here}/issuer.js" --from-file=offers.js="${here}/offers.js" --from-file=qrcode.js="${here}/qrcode.js" \
    --from-file=page.html="${here}/page.html" --from-file=page.css="${here}/page.css" --from-file=page.js="${here}/page.js" \
    --from-file=facis-logo.svg="${here}/facis-logo.svg" --dry-run=client -o yaml | k apply -f - >/dev/null
k create configmap local-issuer-env --from-literal=TENANT="${TENANT}" --from-literal=GROUP="${TENANT_GROUP}" \
    --from-literal=ORIGIN="https://${host}" --from-literal=NATS_URL="nats://nats.${NS_INFRA}.svc.cluster.local:4222" \
    --from-literal=SIGNER_CREDENTIAL_URL="http://signer.${TENANT_NS}.svc.cluster.local:8080/v1/credential" \
    --from-literal=WELL_KNOWN_URL="http://well-known-service.${TENANT_NS}.svc.cluster.local:8080" \
    --from-literal=BRIDGE_URL="http://pre-authorization-bridge-service.${TENANT_NS}.svc.cluster.local:8080" \
    --from-literal=VERIFIER_URL="http://credential-verification-service.${TENANT_NS}.svc.cluster.local:8080" \
    --from-literal=SIGNER_SIGN_URL="http://signer.${TENANT_NS}.svc.cluster.local:8080/v1/sign" \
    --dry-run=client -o yaml | k apply -f - >/dev/null
case "${ISSUER_API_TOKEN_FILE:-}" in
    "") if k get secret local-issuer-api >/dev/null 2>&1; then
            echo "   the issuer keeps its API token (ISSUER_API_TOKEN_FILE=off removes it)"
        fi ;;
    off) k delete secret local-issuer-api --ignore-not-found >/dev/null
        echo "   no API token: the issuing page makes offers" ;;
    *)  [[ -r "${ISSUER_API_TOKEN_FILE}" ]] || { echo "FAIL: ISSUER_API_TOKEN_FILE is not readable" >&2; exit 2; }
        # the issuer refuses to start on a blank, short or spaced token: say why here
        # rather than waiting for the rollout to time out
        tok="$(<"${ISSUER_API_TOKEN_FILE}")"
        tok="${tok#"${tok%%[![:space:]]*}"}"; tok="${tok%"${tok##*[![:space:]]}"}"
        if (( ${#tok} < 32 )) || [[ "${tok}" =~ [[:space:]] ]]; then
            unset tok
            echo "FAIL: the token in ISSUER_API_TOKEN_FILE must have 32 characters or more, without whitespace inside" >&2; exit 2
        fi
        unset tok
        # server-side apply: a client-side apply would copy the token into the
        # last-applied annotation, which `kubectl describe` shows
        k create secret generic local-issuer-api --from-file=API_TOKEN="${ISSUER_API_TOKEN_FILE}" --dry-run=client -o yaml \
            | k apply --server-side --force-conflicts --field-manager=wstack-local -f - >/dev/null
        k annotate secret local-issuer-api kubectl.kubernetes.io/last-applied-configuration- >/dev/null 2>&1 || true
        echo "   API token set: offers only through the credential administration app" ;;
esac
k apply -f "${here}/manifests.yaml" >/dev/null
k rollout restart deploy/local-issuer >/dev/null
k rollout status deploy/local-issuer --timeout="${WSTACK_TIMEOUT}s" >/dev/null
did "test issuer deployed (${TENANT_NS}/local-issuer)"
