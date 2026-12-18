#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# pcm-onboarding.sh - TC-PCM-001: PCM Cloud onboarding + wallet sync.
# PCM Cloud is delivered by eclipse-xfsc/deployment#19 (pcm-cloud-init.sh:
# helm charts for Account Service, Api Proxy, Configuration Service, Web UI,
# plus the tenant Keycloak realm and the wallet OIDC client).
# This probe runs on the machine/cluster where the hub runs and checks, against
# the endpoints of that cluster:
#   1. the PCM Cloud components are deployed and ready in the tenant namespace
#      (KUBE_CONTEXT, PCM_NAMESPACE; PCM_COMPONENTS to override the name list)
#   2. the tenant realm exists on the issuer (onboarding evidence: the realm
#      and wallet client created by pcm-cloud-init.sh) - OIDC discovery answers
#   3. the wallet endpoint answers (wallet sync entry point)
# Env: KUBE_CONTEXT, PCM_NAMESPACE (default: TENANT or "facis"),
#      PCM_COMPONENTS (default: account-service api-proxy configuration-service web-ui),
#      WALLET_URL (default: https://wallet.${TENANT}.${DOMAIN}),
#      KEYCLOAK_URL (default: https://auth.${DOMAIN}), TENANT, DOMAIN.
# Exits 0 when all checks pass, 1 otherwise.
set -uo pipefail

ctx="${KUBE_CONTEXT:-$(kubectl config current-context 2>/dev/null)}"
tenant="${TENANT:-facis}"
ns="${PCM_NAMESPACE:-$tenant}"
components="${PCM_COMPONENTS:-account-service api-proxy configuration-service web-ui}"
domain="${DOMAIN:-}"
wallet_url="${WALLET_URL:-https://wallet.${tenant}.${domain}}"
keycloak_url="${KEYCLOAK_URL:-https://auth.${domain}}"

fail=0

# 1. PCM Cloud components deployed and ready in the tenant namespace
if [ -n "$ctx" ]; then
    deploys="$(kubectl --context "$ctx" -n "$ns" get deploy -o json 2>/dev/null)" || deploys='{"items":[]}'
    for comp in $components; do
        ready="$(printf '%s' "$deploys" | python3 -c "
import sys, json
comp = sys.argv[1]
d = json.load(sys.stdin)
hits = [i for i in d.get('items', []) if comp in i['metadata']['name']]
print(sum(1 for i in hits if i.get('status', {}).get('readyReplicas', 0) >= 1 and i.get('spec', {}).get('replicas', 1) >= 1))
" "$comp" 2>/dev/null || echo 0)"
        if [ "$ready" -ge 1 ]; then
            echo "ok    PCM component $comp ready in namespace $ns"
        else
            echo "FAIL  PCM component $comp not ready in namespace $ns (context $ctx)"
            fail=1
        fi
    done
else
    echo "FAIL  no kubectl context available (KUBE_CONTEXT)"
    fail=1
fi

# 2. tenant realm onboarded on the issuer (OIDC discovery of the realm)
discovery="${keycloak_url}/realms/${tenant}/.well-known/openid-configuration"
code="$(curl -s -o /tmp/pcm-discovery.json -w '%{http_code}' --max-time 15 "$discovery" || true)"
if [ "$code" = "200" ] && grep -q "\"issuer\"" /tmp/pcm-discovery.json 2>/dev/null; then
    echo "ok    tenant realm $tenant onboarded (OIDC discovery 200 at $discovery)"
else
    echo "FAIL  tenant realm $tenant discovery answered HTTP $code ($discovery)"
    fail=1
fi

# 3. wallet endpoint answers (wallet sync entry point)
wcode="$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 -L "$wallet_url" || true)"
case "$wcode" in
    2*|3*) echo "ok    wallet endpoint answers HTTP $wcode ($wallet_url)" ;;
    *) echo "FAIL  wallet endpoint answered HTTP $wcode ($wallet_url)"; fail=1 ;;
esac

exit "$fail"
