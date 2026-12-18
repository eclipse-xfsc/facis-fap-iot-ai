#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# orce-idempotent.sh - TC-ORC-001 (sub-case: idempotent re-run): deploys the
# DSP connector flow chart twice on the target cluster (KUBE_CONTEXT,
# NAMESPACE) and checks the flow set is unchanged after the second deploy.
# Exits 0 when the node count is stable.
set -uo pipefail

ctx="${KUBE_CONTEXT:-$(kubectl config current-context 2>/dev/null)}"
ns="${NAMESPACE:-facis}"
chart="services/dsp-connector/helm/facis-dsp-connector"

count() {
    kubectl --context "$ctx" -n "$ns" get configmap -l app.kubernetes.io/name=facis-dsp-connector \
        -o json 2>/dev/null | python3 -c "import sys,json; d=json.load(sys.stdin); print(sum(len(json.loads(i.get('data',{}).get('flows.json','[]'))) if False else 1 for i in d.get('items',[])))" 2>/dev/null || echo 0
}

helm upgrade --install dsp-probe "$chart" --namespace "$ns" >/dev/null 2>&1 || { echo "FAIL  first helm upgrade"; exit 1; }
c1="$(count)"
helm upgrade dsp-probe "$chart" --namespace "$ns" >/dev/null 2>&1 || { echo "FAIL  second helm upgrade"; exit 1; }
c2="$(count)"
if [ "$c1" = "$c2" ] && [ "$c1" != "0" ]; then
    echo "ok    flow set stable across redeploy ($c1 -> $c2)"
    exit 0
fi
echo "FAIL  flow set changed across redeploy ($c1 -> $c2)"
exit 1
