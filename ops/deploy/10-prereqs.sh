#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 10-prereqs.sh: cluster-wide prerequisites of the W-Stack.
#   - the Prometheus Operator CRDs only (OpenBao renders a PrometheusRule and a ServiceMonitor);
#   - External Secrets Operator (ESO_VERSION, default 2.14.0).
# The Gateway API CRDs come with the Envoy chart (phase 20), cert-manager after it.
#
#   10-prereqs.sh            show what would be installed
#   10-prereqs.sh --apply    install

. "$(dirname "$0")/lib.sh"
load_config
require_context

PROM_VERSION="${PROM_OPERATOR_VERSION:-v0.86.2}"
PROM=https://raw.githubusercontent.com/prometheus-operator/prometheus-operator/${PROM_VERSION}/example/prometheus-operator-crd
ESO_VERSION="${ESO_VERSION:-2.14.0}"

step "Prometheus Operator CRDs (no Prometheus)"
run kubectl apply --server-side \
  -f "${PROM}/monitoring.coreos.com_prometheusrules.yaml" \
  -f "${PROM}/monitoring.coreos.com_servicemonitors.yaml" \
  -f "${PROM}/monitoring.coreos.com_podmonitors.yaml"

step "External Secrets Operator ${ESO_VERSION}"
run helm repo add external-secrets https://charts.external-secrets.io --force-update
run helm upgrade --install external-secrets external-secrets/external-secrets --version "${ESO_VERSION}" \
  -n external-secrets --create-namespace --wait --timeout 10m

if [ "${APPLY}" = 1 ]; then
  step "check"
  kubectl get crd prometheusrules.monitoring.coreos.com servicemonitors.monitoring.coreos.com externalsecrets.external-secrets.io -o name
  kubectl -n external-secrets get deploy
fi
