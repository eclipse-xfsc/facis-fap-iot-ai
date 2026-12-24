#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# orce-idempotent.sh - TC-ORC-001 (idempotent re-run): deploys the DSP
# connector flow chart twice on the target cluster (KUBE_CONTEXT, NAMESPACE)
# and compares the hash of the flow set the ORCE API serves (GET $ORCE_URL/flows)
# before and after the second deploy. The probe release is always removed
# afterwards (trap).
# Destructive: only run via the hub's dedicated destructive-probes action.
set -uo pipefail

ctx="${KUBE_CONTEXT:-}"
ns="${NAMESPACE:-hub-probes}"
chart="services/dsp-connector/helm/facis-dsp-connector"
release="dsp-probe"
orce="${ORCE_URL:-http://localhost:8080}"

if [ -z "$ctx" ]; then
    echo "SKIP: KUBE_CONTEXT not set (destructive probes need an explicit context)"
    exit 0
fi

cleanup() { helm uninstall "$release" --namespace "$ns" --kube-context "$ctx" >/dev/null 2>&1 || true; }
trap cleanup EXIT INT TERM

flows_hash() {
    curl -s --max-time 15 "$orce/flows" | python3 -c "import sys,json,hashlib; print(hashlib.sha256(json.dumps(json.load(sys.stdin), sort_keys=True).encode()).hexdigest())" 2>/dev/null || echo "error"
}

helm upgrade --install "$release" "$chart" --namespace "$ns" --create-namespace --kube-context "$ctx" \
    || { echo "FAIL  first helm upgrade (see stderr above)"; exit 1; }
sleep 5
c1="$(flows_hash)"
helm upgrade "$release" "$chart" --namespace "$ns" --kube-context "$ctx" \
    || { echo "FAIL  second helm upgrade (see stderr above)"; exit 1; }
sleep 5
c2="$(flows_hash)"
if [ -n "$c1" ] && [ "$c1" != "error" ] && [ "$c1" = "$c2" ]; then
    echo "ok    served flow set unchanged across redeploy (sha256 ${c1:0:12}...)"
    exit 0
fi
echo "FAIL  served flow set changed across redeploy ($c1 -> $c2)"
exit 1
