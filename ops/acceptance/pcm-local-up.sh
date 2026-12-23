#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# pcm-local-up.sh - deploy PCM Cloud (delivered by eclipse-xfsc/deployment#19)
# on the local kind cluster, so the hub's TC-PCM-001 probe has a real target.
# Idempotent. Requires: kubectl, helm, jq, curl and a local context (kind-*).
#
# What it does:
#   1. namespace pcm-local + a dedicated Keycloak (realm <TENANT> + wallet-web
#      client, like pcm-cloud-init.sh creates on a real cluster)
#   2. the four PCM Cloud charts from the deployment repo (Account Service,
#      Api Proxy, Configuration Service, Web UI), plus the local secrets they
#      expect and the account DB in the cluster's postgres
#   3. a NetworkPolicy exception so pcm-local can reach the W-Stack NATS
#   4. port-forwards: Keycloak on 8281, wallet web UI on 8099
#
# Env: KUBE_CONTEXT (default current), TENANT (default facis), DOMAIN (local.test),
#      DEPLOYMENT_REPO (clone of eclipse-xfsc/deployment, default ../../../deployment),
#      PR19=1 to use the PCM Cloud charts from PR #19 of that repo.
# Then run the hub with:
#   PCM_NAMESPACE=pcm-local TENANT=facis KEYCLOAK_URL=http://localhost:8281 \
#   WALLET_URL=http://localhost:8099 ./services/dsp-connector/local/run-demo.sh
set -euo pipefail

ctx="${KUBE_CONTEXT:-$(kubectl config current-context)}"
tenant="${TENANT:-facis}"
domain="${DOMAIN:-local.test}"
ns="pcm-local"
kc_port=8281
wallet_port=8099
here="$(cd "$(dirname "$0")" && pwd)"
repo_root="$(cd "$here/../../.." && pwd)"
dep_repo="${DEPLOYMENT_REPO:-$repo_root/../deployment}"

case "$ctx" in
    kind-*|k3d-*|minikube) ;;
    *) echo "refusing context $ctx: not a local cluster" >&2; exit 2 ;;
esac
k() { kubectl --context "$ctx" "$@"; }

# local passwords are generated on first run and kept OUTSIDE the repository
state_dir="${XDG_STATE_HOME:-$HOME/.local/state}/facis-pcm-local"
mkdir -p "$state_dir" && chmod 700 "$state_dir"
gen_pw() { # gen_pw <name> -> prints the password, creating the file if missing
    local f="$state_dir/$1"
    if [ ! -f "$f" ]; then openssl rand -hex 24 > "$f" && chmod 600 "$f"; fi
    cat "$f"
}
kc_admin_pw="$(gen_pw keycloak-admin)"
db_pw="$(gen_pw accountservice-db)"
printf '%s' "$kc_admin_pw" > "$state_dir/keycloak-admin.new" && mv "$state_dir/keycloak-admin.new" "$state_dir/keycloak-admin" 2>/dev/null || true
chmod 600 "$state_dir/keycloak-admin" "$state_dir/accountservice-db"

echo "== namespace $ns"
k create ns "$ns" --dry-run=client -o yaml | k apply -f -

echo "== keycloak"
printf '%s' "$kc_admin_pw" > "$state_dir/kc-admin-pw"
k -n "$ns" create secret generic pcm-keycloak-admin --from-file=password="$state_dir/kc-admin-pw" --dry-run=client -o yaml | k apply -f -
k -n "$ns" apply -f - <<EOF
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: pcm-keycloak, namespace: $ns, labels: { app: pcm-keycloak } }
spec:
  replicas: 1
  selector: { matchLabels: { app: pcm-keycloak } }
  template:
    metadata: { labels: { app: pcm-keycloak } }
    spec:
      containers:
        - name: keycloak
          image: quay.io/keycloak/keycloak:26.8.1@sha256:3f3c5f8e03c614774b4bd9173b88391fefa4153bfc010d8012d59ad825377332
          args: ["start-dev", "--http-port=8080", "--hostname=http://localhost:$kc_port", "--hostname-backchannel-dynamic=true", "--health-enabled=true"]
          env:
            - { name: KC_BOOTSTRAP_ADMIN_USERNAME, value: admin }
            - name: KC_BOOTSTRAP_ADMIN_PASSWORD
              valueFrom: { secretKeyRef: { name: pcm-keycloak-admin, key: password } }
          ports: [{ name: http, containerPort: 8080 }, { name: management, containerPort: 9000 }]
          readinessProbe: { httpGet: { path: /health/ready, port: management }, periodSeconds: 5, failureThreshold: 60 }
---
apiVersion: v1
kind: Service
metadata: { name: pcm-keycloak, namespace: $ns }
spec:
  selector: { app: pcm-keycloak }
  ports: [{ name: http, port: 8080, targetPort: http }]
EOF
k -n "$ns" rollout status deploy/pcm-keycloak --timeout=240s

pkill -f "port-forward svc/pcm-keycloak $kc_port" 2>/dev/null || true
nohup kubectl --context "$ctx" -n "$ns" port-forward svc/pcm-keycloak "$kc_port:8080" >/tmp/pcm-kc-pf.log 2>&1 </dev/null &
sleep 3
kc="http://localhost:$kc_port"
token="$(curl -s -X POST "$kc/realms/master/protocol/openid-connect/token" -d 'grant_type=password&client_id=admin-cli&username=admin' --data-urlencode "password@$state_dir/kc-admin-pw" | jq -r .access_token)"
curl -s -X POST "$kc/admin/realms" -H "Authorization: Bearer $token" -H 'Content-Type: application/json' \
  -d "{\"realm\":\"$tenant\",\"enabled\":true,\"registrationAllowed\":true}" -o /dev/null
curl -s -X POST "$kc/admin/realms/$tenant/clients" -H "Authorization: Bearer $token" -H 'Content-Type: application/json' \
  -d "{\"clientId\":\"wallet-web\",\"name\":\"Wallet\",\"protocol\":\"openid-connect\",\"publicClient\":true,\"redirectUris\":[\"http://wallet.$tenant.$domain/*\",\"http://localhost:$wallet_port/*\"],\"webOrigins\":[\"*\"]}" -o /dev/null
echo "== realm $tenant + wallet-web client created"

echo "== PCM charts from $dep_repo"
charts_dir="$dep_repo/PCM Cloud"
if [ "${PR19:-0}" = "1" ] && [ -d "$dep_repo/.git" ]; then
    tmp="$(mktemp -d)"
    git -C "$dep_repo" fetch -q origin pull/19/head:pr19-pcm
    git -C "$dep_repo" archive pr19-pcm "PCM Cloud" | tar -x -C "$tmp"
    charts_dir="$tmp/PCM Cloud"
fi
for c in "Account Service" "Api Proxy" "Configuration Service" "Web UI"; do
    n="$(echo "$c" | tr 'A-Z ' 'a-z-')"
    (cd "$charts_dir/$c" && helm dependency build . >/dev/null 2>&1 || true)
    helm upgrade --install "pcm-cloud-$n" "$charts_dir/$c" -n "$ns" \
        --set-string global.domain="$domain" --set-string global.tenantId="$tenant" \
        --set-string domain="$domain" --set-string tenantId="$tenant" \
        --set-string keycloak.authUrl="$kc" --set-string keycloak.realm="$tenant" 2>/dev/null \
        || helm upgrade --install "pcm-cloud-$n" "$charts_dir/$c" -n "$ns" \
            --set-string global.domain="$domain" --set-string global.tenantId="$tenant" \
            --set-string domain="$domain" --set-string tenantId="$tenant"
done

echo "== local secrets + DB"
printf 'accountservice' > "$state_dir/db-user"; printf '%s' "$db_pw" > "$state_dir/db-pw"
k -n "$ns" create secret generic pcm-cloud-account-service-postgres-credentials \
    --from-file=username="$state_dir/db-user" --from-file=password="$state_dir/db-pw" --dry-run=client -o yaml | k apply -f -
k -n "$ns" create secret generic openbao-connection \
    --from-literal=VAULT_ADDR=http://openbao.security.svc.cluster.local:8200 --from-literal=VAULT_TOKEN=local \
    --dry-run=client -o yaml | k apply -f -
k -n infrastructure get secret postgres-postgres-superuser -o jsonpath='{.data.password}' | base64 -d > "$state_dir/pg-superuser-pw"
chmod 600 "$state_dir/pg-superuser-pw"
psql_stdin() { # psql_stdin <sql-file>: superuser password and SQL on stdin only
    { cat "$state_dir/pg-superuser-pw"; echo; cat "$1"; } | k -n infrastructure exec -i postgres-1 -- psql -U postgres -v ON_ERROR_STOP=0
}
printf "CREATE USER accountservice WITH PASSWORD '%s';\nALTER USER accountservice WITH PASSWORD '%s';\n" "$(cat "$state_dir/db-pw")" "$(cat "$state_dir/db-pw")" > "$state_dir/user.sql"
psql_stdin "$state_dir/user.sql" >/dev/null 2>&1 || true
printf "CREATE DATABASE pcm_cloud_account_service OWNER accountservice;\n" > "$state_dir/db.sql"
psql_stdin "$state_dir/db.sql" >/dev/null 2>&1 || true

echo "== NATS network policy exception (local only)"
k -n infrastructure apply -f - <<EOF
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: nats-allow-pcm-local, namespace: infrastructure }
spec:
  podSelector:
    matchLabels: { app.kubernetes.io/component: nats, app.kubernetes.io/name: nats }
  policyTypes: [Ingress]
  ingress:
    - from: [{ namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: $ns } } }]
      ports: [{ port: 4222, protocol: TCP }]
EOF

k -n "$ns" rollout status deploy/pcm-cloud-account-service --timeout=240s || true
k -n "$ns" get deploy

pkill -f "port-forward svc/pcm-cloud-web-ui" 2>/dev/null || true
nohup kubectl --context "$ctx" -n "$ns" port-forward svc/pcm-cloud-web-ui-web-ui-service "$wallet_port:3000" >/tmp/pcm-wallet-pf.log 2>&1 </dev/null &
sleep 3

echo "== done. Run the hub with:"
echo "   PCM_NAMESPACE=$ns TENANT=$tenant KEYCLOAK_URL=$kc WALLET_URL=http://localhost:$wallet_port ./services/dsp-connector/local/run-demo.sh"
