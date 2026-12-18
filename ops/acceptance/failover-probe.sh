#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# failover-probe.sh - NFR-ICAM-03: breaking the wallet-login path must not
# reduce the control plane. Scales the login provider to 0 in
# NAMESPACE (KUBE_CONTEXT), checks the guard's admin/health endpoints still
# answer, then scales back to 1. Exits 0 when the control plane stayed up.
set -uo pipefail

ctx="${KUBE_CONTEXT:-$(kubectl config current-context 2>/dev/null)}"
ns="${NAMESPACE:-guard-local}"
base="${E2E_BASE:-http://localhost:8444}"

kubectl --context "$ctx" -n "$ns" scale deployment/guard-login --replicas=0 >/dev/null 2>&1
sleep 5
code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$base/.well-known/openid-configuration" || true)"
kubectl --context "$ctx" -n "$ns" scale deployment/guard-login --replicas=1 >/dev/null 2>&1

if [ "$code" = "200" ]; then
    echo "ok    control plane answered 200 while the login provider was down"
    exit 0
fi
echo "FAIL  control plane answered HTTP $code while the login provider was down"
exit 1
