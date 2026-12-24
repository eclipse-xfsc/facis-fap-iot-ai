# SPDX-License-Identifier: Apache-2.0
# Rendered by ops/deploy/20-wstack.sh certmanager. HTTP-01 through the Envoy Gateway's
# plain http listener for the W-Stack hosts, through ingress-nginx for the FAP hosts.
apiVersion: cert-manager.io/v1
kind: ClusterIssuer
metadata:
  name: letsencrypt-staging
spec:
  acme:
    email: ${ACME_EMAIL}
    server: https://acme-staging-v02.api.letsencrypt.org/directory
    privateKeySecretRef: {name: letsencrypt-staging-account-key}
    solvers:
      - http01:
          gatewayHTTPRoute:
            parentRefs:
              - {group: gateway.networking.k8s.io, kind: Gateway, name: envoy-gateway, namespace: infrastructure, sectionName: http}
---
apiVersion: cert-manager.io/v1
kind: ClusterIssuer
metadata:
  name: letsencrypt
spec:
  acme:
    email: ${ACME_EMAIL}
    server: https://acme-v02.api.letsencrypt.org/directory
    privateKeySecretRef: {name: letsencrypt-account-key}
    solvers:
      - http01:
          gatewayHTTPRoute:
            parentRefs:
              - {group: gateway.networking.k8s.io, kind: Gateway, name: envoy-gateway, namespace: infrastructure, sectionName: http}
---
apiVersion: cert-manager.io/v1
kind: ClusterIssuer
metadata:
  name: letsencrypt-nginx
spec:
  acme:
    email: ${ACME_EMAIL}
    server: https://acme-v02.api.letsencrypt.org/directory
    privateKeySecretRef: {name: letsencrypt-nginx-account-key}
    solvers:
      - http01: {ingress: {ingressClassName: nginx}}
