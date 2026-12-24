#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 24-walt-id.sh: walt.id's web wallet for demonstrations, beside PCM Cloud: https://${WALT_HOST}
# (web application) and https://${WALT_API_HOST} (its wallet API, called by the browser).
# Same images and settings as infrastructure/wstack/local/walt-id. A demo wallet only: anyone
# can register, and wallets are in memory, so a restart empties them.
#
#   24-walt-id.sh [--apply|--delete]

. "$(dirname "$0")/lib.sh"
load_config
require_context
: "${WALT_HOST:?set WALT_HOST in site.env}" "${WALT_API_HOST:?set WALT_API_HOST in site.env}"
NS=walt-id
if [ "${1:-}" = --delete ]; then kubectl delete namespace "${NS}" --ignore-not-found; exit 0; fi
OUT="${SITE}/out/walt-id"; install -d -m 700 "${OUT}"
COMPOSE="${FAP_DIR}/infrastructure/wstack/local/walt-id/compose.yaml"; need_file "${COMPOSE}"
image() { grep -oE "waltid/$1:[^ ]+@sha256:[0-9a-f]{64}" "${COMPOSE}"; }
API_IMAGE="$(image wallet-api2)"; WEB_IMAGE="$(image wallet-demo-compose-web)"

# the key signing the wallet's own sessions, made once
AUTH="${SITE}/secrets/walt-id-auth.conf"
[ -s "${AUTH}" ] || (umask 077; node -e '
  const k = require("crypto").generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" });
  console.log("signingKey = " + JSON.stringify({ type: "jwk", jwk: k }) + "\ntokenExpiry = \"PT24H\"");' > "${AUTH}")

cat > "${OUT}/walt-id.yaml" <<EOF
apiVersion: v1
kind: Namespace
metadata: { name: ${NS} }
---
apiVersion: v1
kind: ConfigMap
metadata: { name: walt-id-config, namespace: ${NS} }
data:
  _features.conf: |
    enabledFeatures = [ auth ]
    disabledFeatures = [ transaction-data-profiles ]
  web.conf: |
    webHost = "0.0.0.0"
    webPort = 7006
  wallet-service.conf: |
    publicBaseUrl = "https://${WALT_API_HOST}"
  network-fetch-guard.conf: |
    allowLoopback = false
    allowPrivateNetworks = false
    trustedHostSuffixes = []
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: wallet-api, namespace: ${NS} }
spec:
  replicas: 1
  strategy: { type: Recreate }
  selector: { matchLabels: { app: wallet-api } }
  template:
    metadata: { labels: { app: wallet-api } }
    spec:
      automountServiceAccountToken: false
      securityContext: { seccompProfile: { type: RuntimeDefault } }
      containers:
        - name: wallet-api
          image: ${API_IMAGE}
          ports: [{ containerPort: 7006 }]
          readinessProbe: { tcpSocket: { port: 7006 }, periodSeconds: 3, failureThreshold: 60 }
          resources: { requests: { cpu: 50m, memory: 384Mi }, limits: { cpu: "1", memory: 1Gi } }
          securityContext: { allowPrivilegeEscalation: false }
          volumeMounts: [{ name: config, mountPath: /waltid-wallet-api2/config, readOnly: true }]
      volumes:
        - name: config
          projected:
            sources:
              - configMap: { name: walt-id-config }
              - secret: { name: walt-id-auth }
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: web, namespace: ${NS} }
spec:
  replicas: 1
  selector: { matchLabels: { app: web } }
  template:
    metadata: { labels: { app: web } }
    spec:
      automountServiceAccountToken: false
      securityContext: { seccompProfile: { type: RuntimeDefault } }
      containers:
        - name: web
          image: ${WEB_IMAGE}
          env: [{ name: WALLET_API2_PUBLIC_URL, value: "https://${WALT_API_HOST}" }]
          ports: [{ containerPort: 8080 }]
          readinessProbe: { tcpSocket: { port: 8080 }, periodSeconds: 3, failureThreshold: 40 }
          resources: { requests: { cpu: 20m, memory: 64Mi }, limits: { cpu: 500m, memory: 512Mi } }
          securityContext: { allowPrivilegeEscalation: false }
---
apiVersion: v1
kind: Service
metadata: { name: wallet-api, namespace: ${NS} }
spec: { selector: { app: wallet-api }, ports: [{ port: 80, targetPort: 7006 }] }
---
apiVersion: v1
kind: Service
metadata: { name: web, namespace: ${NS} }
spec: { selector: { app: web }, ports: [{ port: 80, targetPort: 8080 }] }
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: walt-id
  namespace: ${NS}
  annotations: { cert-manager.io/cluster-issuer: letsencrypt-nginx }
spec:
  ingressClassName: nginx
  tls: [{ hosts: ["${WALT_HOST}", "${WALT_API_HOST}"], secretName: walt-id-tls }]
  rules:
    - host: ${WALT_HOST}
      http: { paths: [{ path: /, pathType: Prefix, backend: { service: { name: web, port: { number: 80 } } } }] }
    - host: ${WALT_API_HOST}
      http: { paths: [{ path: /, pathType: Prefix, backend: { service: { name: wallet-api, port: { number: 80 } } } }] }
EOF
step "walt.id at https://${WALT_HOST}"
if [ "${APPLY}" = 1 ]; then
  kubectl create namespace "${NS}" --dry-run=client -o yaml | kubectl apply --server-side --field-manager=facis-deploy -f -
  apply_secret "${NS}" walt-id-auth "auth.conf=${AUTH}"
  kubectl apply --server-side --force-conflicts --field-manager=facis-deploy -f "${OUT}/walt-id.yaml"
  kubectl -n "${NS}" rollout status deploy/wallet-api --timeout=5m
  kubectl -n "${NS}" rollout status deploy/web --timeout=5m
  kubectl -n "${NS}" wait certificate/walt-id-tls --for=condition=Ready --timeout=5m
else
  log "would apply ${OUT}/walt-id.yaml"
fi
