# SPDX-License-Identifier: Apache-2.0
# The role-credential issuer of one tenant on a cluster (ops/deploy/32-issuers.sh renders it
# once per tenant, ISSUER_NAME = issuer-<tenant>). Same container as the local test issuer
# (infrastructure/wstack/local/issuer/manifests.yaml): issuer.js from the shared ConfigMap
# fap-issuer-code, settings from <name>-env, API token from the Secret <name>-api.
apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${ISSUER_NAME}
  labels: { app.kubernetes.io/name: ${ISSUER_NAME}, app.kubernetes.io/part-of: fap-issuers }
spec:
  replicas: 1
  strategy: { type: Recreate }
  selector: { matchLabels: { app.kubernetes.io/name: ${ISSUER_NAME} } }
  template:
    metadata:
      labels: { app.kubernetes.io/name: ${ISSUER_NAME}, app.kubernetes.io/part-of: fap-issuers }
    spec:
      automountServiceAccountToken: false
      securityContext: { runAsNonRoot: true, runAsUser: 1000, seccompProfile: { type: RuntimeDefault } }
      containers:
        - name: issuer
          image: node:22.22.0-alpine3.23@sha256:e4bf2a82ad0a4037d28035ae71529873c069b13eb0455466ae0bc13363826e34
          command: ["node", "/app/issuer.js"]
          envFrom: [{ configMapRef: { name: ${ISSUER_NAME}-env } }, { secretRef: { name: ${ISSUER_NAME}-api, optional: true } }]
          ports: [{ name: http, containerPort: 8080 }]
          readinessProbe: { httpGet: { path: /healthz, port: http }, periodSeconds: 3 }
          securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: [ALL] } }
          volumeMounts: [{ name: code, mountPath: /app, readOnly: true }]
          resources: { requests: { cpu: 10m, memory: 48Mi }, limits: { cpu: 200m, memory: 128Mi } }
      volumes:
        - name: code
          configMap: { name: fap-issuer-code }
---
apiVersion: v1
kind: Service
metadata:
  name: ${ISSUER_NAME}
  labels: { app.kubernetes.io/name: ${ISSUER_NAME}, app.kubernetes.io/part-of: fap-issuers }
spec:
  selector: { app.kubernetes.io/name: ${ISSUER_NAME} }
  ports: [{ name: http, port: 8080, targetPort: http }]
