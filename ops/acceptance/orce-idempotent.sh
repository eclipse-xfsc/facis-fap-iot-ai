#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# orce-idempotent.sh - TC-ORC-001 (idempotent re-run): deploys the DSP
# connector flow chart twice on the target cluster (KUBE_CONTEXT, NAMESPACE)
# and compares the HASH of the deployed flows.json before and after the second
# deploy. The probe release is always removed afterwards (trap).
# Destructive: only run via the hub's dedicated destructive-probes action.
set -uo pipefail

ctx="${KUBE_CONTEXT:-}"
ns="${NAMESPACE:-hub-probes}"
chart="services/dsp-connector/helm/facis-dsp-connector"
release="dsp-probe"

if [ -z "$ctx" ]; then
    echo "SKIP: KUBE_CONTEXT not set (destructive probes need an explicit context)"
    exit 0
fi

cleanup() { helm uninstall "$release" --namespace "$ns" --kube-context "$ctx" >/dev/null 2>&1 || true; }
trap cleanup EXIT INT TERM

flows_hash() {
    kubectl --context "$ctx" -n "$ns" get configmap -l app.kubernetes.io/name=facis-dsp-connector \
        -o json 2>/dev/null | python3 -c "
import sys, json, hashlib
d = json.load(sys.stdin)
h = hashlib.sha256()
for i in d.get('items', []):
    h.update(json.dumps(i.get('data', {}), sort_keys=True).encode())
print(h.hexdigest())
" 2>/dev/null || echo "error"
}

helm upgrade --install "$release" "$chart" --namespace "$ns" --kube-context "$ctx" >/dev/null 2>&1 \
    || { echo "FAIL  first helm upgrade"; exit 1; }
c1="$(flows_hash)"
helm upgrade "$release" "$chart" --namespace "$ns" --kube-context "$ctx" >/dev/null 2>&1 \
    || { echo "FAIL  second helm upgrade"; exit 1; }
c2="$(flows_hash)"
if [ -n "$c1" ] && [ "$c1" != "error" ] && [ "$c1" = "$c2" ]; then
    echo "ok    flows.json unchanged across redeploy (sha256 ${c1:0:12}...)"
    exit 0
fi
echo "FAIL  flows.json changed across redeploy ($c1 -> $c2)"
exit 1
