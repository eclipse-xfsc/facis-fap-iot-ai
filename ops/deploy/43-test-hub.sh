#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 43-test-hub.sh: the test hub (contract demo, CR01 test run) at https://${DEMO_HOST}, behind
# the login of Keycloak realm ${STAFF_REALM} (every account of the realm). Namespace ${TEST_HUB_NAMESPACE}, one pod:
#   - login: oauth2-proxy, the only port reachable from outside the pod (NetworkPolicy);
#   - hub: services/dsp-connector/local/test-hub.js of commit ${HUB_REF} (default: this
#     checkout's), downloaded from GitHub and prepared by an init container (no custom image);
#   - opa: a policy engine of its own. The contract demo writes to it, so it must never be the
#     platform's. Contracts created in the demo are lost when the pod restarts.
# Its third page shows the last report of the live suite, published by 44-live-suite.sh.
# No cluster rights: no service account token, and the login e2e run stays off.
#
#   43-test-hub.sh [--apply]        HUB_REF=<commit> for another version

. "$(dirname "$0")/lib.sh"
load_config
require_context

NS="${TEST_HUB_NAMESPACE:-test-hub}"; CLIENT=test-hub; HOST="${DEMO_HOST:?set DEMO_HOST in site.env}"
# the hub's code comes with #65: refuse a checkout without it; by default the commit of this
# checkout, which must be on GitHub (the init container downloads that commit's archive)
need_file "${FAP_DIR}/services/dsp-connector/local/test-hub.js"
HUB_REF="${HUB_REF:-$(git -C "${FAP_DIR}" rev-parse HEAD)}"
NODE_IMAGE="${ORCE_IMAGE:?set ORCE_IMAGE in site.env}"
OPA_IMAGE="openpolicyagent/opa:1.22.0-static@sha256:906bfc9904b2693733e7959d71773dd073e6c135cf06f26d955abe94603e82b3"
LOGIN_IMAGE="quay.io/oauth2-proxy/oauth2-proxy:v7.15.6@sha256:c3415e8660af553f5e18f5d90db050614c02493c0ac6260ac59442f6d9b12048"
OUT="${SITE}/out/test-hub"; install -d -m 700 "${OUT}"
PW="${SITE}/secrets/kc-admin-password"; need_file "${PW}"
[[ "${HUB_REF}" =~ ^[0-9a-f]{40}$ ]] || die "HUB_REF must be a full commit id"

CS="$(secret_file test-hub-client-secret)"
CK="${SITE}/secrets/test-hub-cookie-secret"                          # oauth2-proxy wants 32 characters
[ -s "${CK}" ] || ( umask 077; openssl rand -hex 16 | tr -d '\n' > "${CK}" )

step "realm facis: client ${CLIENT}"
T="$(curl -fsS -d grant_type=password -d client_id=admin-cli --data-urlencode "username=${KC_ADMIN_USER}" \
  --data-urlencode "password@${PW}" "${KC_URL}/realms/master/protocol/openid-connect/token" | jq -r .access_token)"
[ -n "${T}" ] && [ "${T}" != null ] || die "no admin token from ${KC_URL}"
kc() { curl -fsS -H @<(printf 'Authorization: Bearer %s\n' "${T}") -H 'Content-Type: application/json' "$@"; }
CLIENTS="${KC_URL}/admin/realms/${STAFF_REALM:-facis}/clients"
ID="$(kc "${CLIENTS}?clientId=${CLIENT}" | jq -r '.[0].id // empty')"
body() { jq -n --rawfile s "${CS}" --arg c "${CLIENT}" --arg u "https://${HOST}" '{clientId: $c, name: "Test hub", protocol: "openid-connect",
  enabled: true, publicClient: false, secret: ($s | rtrimstr("\n")), standardFlowEnabled: true, directAccessGrantsEnabled: false,
  serviceAccountsEnabled: false, fullScopeAllowed: false, redirectUris: [$u + "/oauth2/callback"], webOrigins: [],
  attributes: {"pkce.code.challenge.method": "S256", "post.logout.redirect.uris": ($u + "/*")},
  protocolMappers: [{name: "audience", protocol: "openid-connect", protocolMapper: "oidc-audience-mapper",
    config: {"included.client.audience": $c, "access.token.claim": "true", "id.token.claim": "false"}}]}'; }
if [ "${APPLY}" != 1 ]; then log "would $([ -n "${ID}" ] && echo update || echo create) it"
elif [ -n "${ID}" ]; then body | jq 'del(.protocolMappers)' | kc -X PUT "${CLIENTS}/${ID}" --data-binary @- && ok "updated"
else body | kc -X POST "${CLIENTS}" --data-binary @- && ok "created"; fi

step "manifests"
cat > "${OUT}/hub.yaml" <<EOF
apiVersion: apps/v1
kind: Deployment
metadata: { name: test-hub, namespace: ${NS}, labels: { app.kubernetes.io/name: test-hub } }
spec:
  replicas: 1
  strategy: { type: Recreate }
  selector: { matchLabels: { app.kubernetes.io/name: test-hub } }
  template:
    metadata: { labels: { app.kubernetes.io/name: test-hub } }
    spec:
      automountServiceAccountToken: false
      enableServiceLinks: false
      securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000, seccompProfile: { type: RuntimeDefault } }
      initContainers:
        - name: source
          image: ${NODE_IMAGE}
          securityContext: &locked { allowPrivilegeEscalation: false, capabilities: { drop: [ALL] } }
          env: [{ name: HOME, value: /work/home }]
          resources: { requests: { cpu: 200m, memory: 512Mi }, limits: { cpu: "2", memory: 1536Mi } }
          command: [/bin/bash, -ec]
          args:
            - |
              mkdir -p /work/home /work/repo /work/py; cd /work/repo
              curl -fsSL --retry 5 https://codeload.github.com/eclipse-xfsc/facis-fap-iot-ai/tar.gz/${HUB_REF} | tar xz --strip-components=1
              python3 -m venv /work/venv
              /work/venv/bin/pip -q install --no-cache-dir --target /work/py pyyaml==6.0.2
              node /hub-page/live-page.js services/dsp-connector/local/test-hub.js
              for d in services/{dsp-connector,simulation,sftp-ingestion-service,guard,ai-insight-ui}/orce/tests services/ai-insight-service/orce; do
                ( cd "\$d"; if [ -f package-lock.json ]; then npm ci --ignore-scripts --no-audit --no-fund; else npm install --include=dev --ignore-scripts --no-audit --no-fund; fi )
              done
          volumeMounts: [{ name: work, mountPath: /work }, { name: page, mountPath: /hub-page, readOnly: true }]
      containers:
        - name: hub
          image: ${NODE_IMAGE}
          securityContext: *locked
          workingDir: /work/repo
          command: [node, services/dsp-connector/local/test-hub.js]
          env:
            - { name: HOME, value: /work/home }
            - { name: PORT, value: "8091" }
            - { name: OPA_URL, value: "http://127.0.0.1:8181" }
            - { name: PYTHONPATH, value: /work/py }
            - { name: E2E_REPORT, value: /live-report/report.json }   # 44-live-suite.sh publish
          readinessProbe: { exec: { command: [curl, -fs, -o, /dev/null, "http://127.0.0.1:8091/demo/health"] }, timeoutSeconds: 10, failureThreshold: 6 }
          resources: { requests: { cpu: 100m, memory: 256Mi }, limits: { cpu: "3", memory: 2Gi } }
          volumeMounts: [{ name: work, mountPath: /work }, { name: live-report, mountPath: /live-report, readOnly: true }]
        - name: opa
          image: ${OPA_IMAGE}
          securityContext: *locked
          args: [run, --server, "--addr=127.0.0.1:8181", --disable-telemetry, /work/repo/infrastructure/opa/bundle]
          resources: { requests: { cpu: 20m, memory: 64Mi }, limits: { cpu: 500m, memory: 256Mi } }
          volumeMounts: [{ name: work, mountPath: /work, readOnly: true }]
        - name: login
          image: ${LOGIN_IMAGE}
          securityContext: *locked
          args:
            - --http-address=0.0.0.0:4180
            - --reverse-proxy=true
            - --provider=oidc
            - --provider-display-name=your FACIS account
            - --oidc-issuer-url=${KC_URL}/realms/${STAFF_REALM:-facis}
            - --client-id=${CLIENT}
            - --code-challenge-method=S256
            - --scope=openid profile email
            - --oidc-email-claim=preferred_username
            - --email-domain=*
            - --redirect-url=https://${HOST}/oauth2/callback
            - --upstream=http://127.0.0.1:8091
            - --upstream-timeout=600s
            - --skip-provider-button=true
            - --api-route=^/(api|demo)/
            - --cookie-name=__Host-test_hub
            - --cookie-secure=true
            - --cookie-samesite=lax
            - --cookie-expire=8h
            - --whitelist-domain=${KC_URL#https://}
          env:
            - { name: OAUTH2_PROXY_CLIENT_SECRET, valueFrom: { secretKeyRef: { name: test-hub, key: client-secret } } }
            - { name: OAUTH2_PROXY_COOKIE_SECRET, valueFrom: { secretKeyRef: { name: test-hub, key: cookie-secret } } }
          ports: [{ name: http, containerPort: 4180 }]
          readinessProbe: { httpGet: { path: /ready, port: http } }
          resources: { requests: { cpu: 10m, memory: 32Mi }, limits: { cpu: 200m, memory: 128Mi } }
      volumes:
        - { name: work, emptyDir: { sizeLimit: 3Gi } }
        - { name: page, configMap: { name: test-hub-page } }
        - { name: live-report, configMap: { name: test-hub-live-report, optional: true } }
---
apiVersion: v1
kind: Service
metadata: { name: test-hub, namespace: ${NS} }
spec: { selector: { app.kubernetes.io/name: test-hub }, ports: [{ name: http, port: 80, targetPort: http }] }
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: test-hub, namespace: ${NS} }
spec:
  podSelector: { matchLabels: { app.kubernetes.io/name: test-hub } }
  policyTypes: [Ingress]
  ingress:
    - from: [{ namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: ingress-nginx } } }]
      ports: [{ protocol: TCP, port: 4180 }]
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: test-hub
  namespace: ${NS}
  annotations:
    cert-manager.io/cluster-issuer: ${CERT_ISSUER:?set CERT_ISSUER in site.env}
    nginx.ingress.kubernetes.io/proxy-read-timeout: "600"
    nginx.ingress.kubernetes.io/proxy-buffer-size: 16k
spec:
  ingressClassName: nginx
  tls: [{ hosts: [${HOST}], secretName: test-hub-tls }]
  rules:
    - host: ${HOST}
      http: { paths: [{ path: /, pathType: Prefix, backend: { service: { name: test-hub, port: { name: http } } } }] }
EOF
ok "${OUT}/hub.yaml"

step "namespace, secret, hub ${HUB_REF:0:8}"
if [ "${APPLY}" = 1 ]; then kubectl create namespace "${NS}" --dry-run=client -o yaml | kubectl apply -f - >/dev/null; fi
apply_secret "${NS}" test-hub "client-secret=${CS}" "cookie-secret=${CK}"
if [ "${APPLY}" = 1 ]; then
  kubectl -n "${NS}" create configmap test-hub-page --from-file=live-page.js="${KIT_DIR}/43-test-hub-live-page.js" --dry-run=client -o yaml | kubectl apply -f -
fi
run kubectl apply -f "${OUT}/hub.yaml"
run kubectl -n "${NS}" rollout status deployment/test-hub --timeout=10m
