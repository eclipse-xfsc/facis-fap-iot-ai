#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# failover-probe.sh - NFR-ICAM-03: breaking the wallet-login path must not
# reduce the control plane. Scales the login provider deployment to 0, fails
# if the scale fails or if no pod was found beforehand, waits until no
# login-provider pod is left (chart labels), checks the guard's discovery
# endpoint still answers, then restores the ORIGINAL replica count - also on
# interruption (trap).
# Settings: KUBE_CONTEXT (required), GUARD_NAMESPACE (default guard-local),
# GUARD_DEPLOYMENT (default: the deployment carrying the chart label
# app.kubernetes.io/component=login-provider in that namespace).
# Destructive: only run via the hub's dedicated destructive-probes action.
set -uo pipefail

ctx="${KUBE_CONTEXT:-}"
ns="${GUARD_NAMESPACE:-${NAMESPACE:-guard-local}}"
base="${E2E_BASE:-http://localhost:8444}"

if [ -z "$ctx" ]; then
    echo "SKIP: KUBE_CONTEXT not set (destructive probes need an explicit context)"
    exit 0
fi

k() { kubectl --context "$ctx" -n "$ns" "$@"; }

deploy="${GUARD_DEPLOYMENT:-}"
if [ -z "$deploy" ]; then
    deploy="$(k get deploy -l app.kubernetes.io/component=login-provider \
        -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)"
fi
if [ -z "$deploy" ]; then
    echo "FAIL  no login-provider deployment found in $ns (context $ctx)"
    exit 1
fi

pods_before="$(k get pods -l app.kubernetes.io/component=login-provider --no-headers 2>/dev/null | wc -l)"
if [ "$pods_before" -lt 1 ]; then
    echo "FAIL  no login-provider pods found in $ns (context $ctx)"
    exit 1
fi

orig="$(k get deployment/"$deploy" -o jsonpath='{.spec.replicas}' 2>/dev/null || echo '')"
if [ -z "$orig" ]; then
    echo "FAIL  cannot read replica count of $deploy"
    exit 1
fi

restore() {
    k scale deployment/"$deploy" --replicas="$orig" >/dev/null 2>&1 || \
        echo "WARN  could not restore $deploy to $orig replicas" >&2
}
trap 'restore; exit 130' INT
trap 'restore; exit 143' TERM
trap restore EXIT

if ! k scale deployment/"$deploy" --replicas=0 >/dev/null 2>&1; then
    echo "FAIL  could not scale $deploy to 0"
    exit 1
fi

# wait until no login-provider pod is left (max 60s)
gone=0
for _ in $(seq 1 12); do
    if ! n="$(k get pods -l app.kubernetes.io/component=login-provider --no-headers 2>/dev/null | wc -l)"; then
        echo "FAIL  kubectl error while waiting for login-provider pods"
        exit 1
    fi
    [ "$n" -eq 0 ] && { gone=1; break; }
    sleep 5
done
if [ "$gone" -ne 1 ]; then
    echo "FAIL  login-provider pods still present after scaling $deploy to 0"
    exit 1
fi

code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$base/.well-known/openid-configuration" || true)"
if [ "$code" = "200" ]; then
    echo "ok    control plane answered 200 while the login provider was down"
    exit 0
fi
echo "FAIL  control plane answered HTTP $code while the login provider was down"
exit 1
