#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# failover-probe.sh - NFR-ICAM-03: breaking the wallet-login path must not
# reduce the control plane. Scales the login provider to 0 in NAMESPACE
# (KUBE_CONTEXT), fails if the scale command fails, waits until no pod is
# left, checks the guard's discovery endpoint still answers, then restores
# the ORIGINAL replica count - also on interruption (trap).
# Destructive: only run via the hub's dedicated destructive-probes action
# (DESTRUCTIVE_PROBES=1, explicit PROBE_KUBE_CONTEXT, PROBE_NAMESPACE).
set -uo pipefail

ctx="${KUBE_CONTEXT:-}"
ns="${NAMESPACE:-hub-probes}"
base="${E2E_BASE:-http://localhost:8444}"

if [ -z "$ctx" ]; then
    echo "SKIP: KUBE_CONTEXT not set (destructive probes need an explicit context)"
    exit 0
fi

k() { kubectl --context "$ctx" -n "$ns" "$@"; }

orig="$(k get deployment/guard-login -o jsonpath='{.spec.replicas}' 2>/dev/null || echo '')"
if [ -z "$orig" ]; then
    echo "FAIL  deployment guard-login not found in $ns (context $ctx)"
    exit 1
fi

restore() {
    k scale deployment/guard-login --replicas="$orig" >/dev/null 2>&1 || \
        echo "WARN  could not restore guard-login to $orig replicas" >&2
}
trap restore EXIT INT TERM

if ! k scale deployment/guard-login --replicas=0 >/dev/null 2>&1; then
    echo "FAIL  could not scale guard-login to 0"
    exit 1
fi

# wait until no pod is left (max 60s)
gone=0
for _ in $(seq 1 12); do
    n="$(k get pods -l app=guard-login --no-headers 2>/dev/null | wc -l)"
    [ "$n" -eq 0 ] && { gone=1; break; }
    sleep 5
done
if [ "$gone" -ne 1 ]; then
    echo "FAIL  guard-login pods still present after scaling to 0"
    exit 1
fi

code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$base/.well-known/openid-configuration" || true)"
if [ "$code" = "200" ]; then
    echo "ok    control plane answered 200 while the login provider was down"
    exit 0
fi
echo "FAIL  control plane answered HTTP $code while the login provider was down"
exit 1
