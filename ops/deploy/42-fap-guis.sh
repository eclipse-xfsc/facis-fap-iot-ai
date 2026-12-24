#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 42-fap-guis.sh: wallet login for the existing NiFi and Superset (TC-SSO-001).
# Run 31-facis-wallet.sh --apply first: it registers the clients facis-nifi and facis-superset.
#
#   42-fap-guis.sh nifi [--apply]       NiFi logs in at Keycloak, wallet only (administrators of organisation A), and gets
#                                       https://${NIFI_HOST}. NiFi takes one login service: this
#                                       replaces its Keycloak login. Restarts NiFi.
#   42-fap-guis.sh superset-roles [--apply]   the operator's role in Superset: its gold tables without row rule
#   42-fap-guis.sh superset [--apply]   wallet login only, for the five roles. Restarts Superset.
#   42-fap-guis.sh test [--apply]       logs in to both with the scripted wallet, one per role
#   42-fap-guis.sh rollback-nifi | rollback-superset [--apply]
#
# The settings before the change are copied to ${SITE}/backup/fap-guis-*.

. "$(dirname "$0")/lib.sh"
load_config
require_context
STAGE="${1:-}"; NS=stackable
OUT="${SITE}/out/fap-guis"; install -d -m 700 "${OUT}"
FOOTER=EXPERIMENTAL_FILE_FOOTER   # superset-operator 25.11; FILE_FOOTER since 26.7

backup() { local f="${SITE}/backup/fap-guis-$1-$(stamp).yaml"; (umask 077; kubectl -n "${NS}" get "$1" "$2" -o yaml > "${f}"); ok "backup ${f}"; }
patch() {   # KIND NAME FILE
  if [ "${APPLY}" = 1 ]; then kubectl -n "${NS}" patch "$1" "$2" --type merge --patch-file "$3"
  else kubectl -n "${NS}" patch "$1" "$2" --type merge --patch-file "$3" --dry-run=server -o name; jq . "$3"; fi
}
# the operator first rewrites the StatefulSet, then its pod restarts
rolled() {  # STATEFULSET OLD-GENERATION
  [ "${APPLY}" = 1 ] || return 0
  for _ in $(seq 1 60); do [ "$(kubectl -n "${NS}" get sts "$1" -o jsonpath='{.metadata.generation}')" != "$2" ] && break; sleep 2; done
  kubectl -n "${NS}" rollout status "sts/$1" --timeout=15m
}
generation() { kubectl -n "${NS}" get sts "$1" -o jsonpath='{.metadata.generation}'; }
credentials() {  # CLIENT SECRET-NAME
  printf '%s' "$1" > "${OUT}/client-id-$1"
  apply_secret "${NS}" "$2" "clientId=${OUT}/client-id-$1" "clientSecret=$(secret_file "guard-client-$1")"
}

stage_nifi() {
  backup nificluster nifi
  step "credentials, login service, address"
  credentials facis-nifi facis-guard-client-nifi
  cat > "${OUT}/nifi.yaml" <<YAML
apiVersion: authentication.stackable.tech/v1alpha1
kind: AuthenticationClass
metadata: { name: facis-guard-nifi }
spec:
  provider:
    oidc:
      hostname: ${KC_URL#https://}
      port: 443
      rootPath: /realms/${WALLET_REALM}
      scopes: [openid, email]
      principalClaim: holder_did   # the wallet's identifier
      tls: { verification: { server: { caCert: { webPki: {} } } } }
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: facis-nifi
  namespace: ${NS}
  annotations:
    cert-manager.io/cluster-issuer: ${CERT_ISSUER:?set CERT_ISSUER in site.env}
    nginx.ingress.kubernetes.io/backend-protocol: HTTPS   # NiFi serves HTTPS only
    nginx.ingress.kubernetes.io/affinity: cookie
    nginx.ingress.kubernetes.io/proxy-body-size: 100m
spec:
  ingressClassName: nginx
  tls: [{ hosts: ["${NIFI_HOST}"], secretName: facis-nifi-tls }]
  rules:
    - host: ${NIFI_HOST}
      http: { paths: [{ path: /, pathType: Prefix, backend: { service: { name: nifi-node, port: { number: 8443 } } } }] }
YAML
  if [ "${APPLY}" = 1 ]; then kubectl apply -f "${OUT}/nifi.yaml"; else kubectl apply --dry-run=server -f "${OUT}/nifi.yaml"; fi
  step "NiFi"
  jq -n '{spec: {clusterConfig: {authentication: [{authenticationClass: "facis-guard-nifi", oidc: {clientCredentialsSecret: "facis-guard-client-nifi", extraScopes: []}}]}}}' > "${OUT}/nifi-patch.json"
  local g; g="$(generation nifi-node-default)"
  patch nificluster nifi "${OUT}/nifi-patch.json"; rolled nifi-node-default "$g"
}

stage_superset() {
  backup supersetcluster superset
  step "credentials"
  credentials facis-superset facis-guard-client-superset
  step "Superset"
  export KC_URL WALLET_REALM   # render reads the environment
  render "${KIT_DIR}/manifests/fap-guis/superset-footer.py" "${OUT}/superset-footer.py"
  kubectl -n "${NS}" get supersetcluster superset -o json | jq --rawfile f "${OUT}/superset-footer.py" --arg k "${FOOTER}" '
    def e(n; k): {name: n, valueFrom: {secretKeyRef: {name: "facis-guard-client-superset", key: k}}};
    .spec.nodes.roleGroups.default as $d
    | {spec: {nodes: {roleGroups: {default: {
        configOverrides: {"superset_config.py": {($k): $f}},
        podOverrides: {spec: {containers: [$d.podOverrides.spec.containers[]
          | if .name == "superset" then .env = ([.env[]? | select(.name | startswith("FACIS_GUARD_") | not)]
              + [e("FACIS_GUARD_CLIENT_ID"; "clientId"), e("FACIS_GUARD_CLIENT_SECRET"; "clientSecret")]) else . end]}}}}}}}' > "${OUT}/superset-patch.json"
  local g; g="$(generation superset-node-default)"
  patch supersetcluster superset "${OUT}/superset-patch.json"; rolled superset-node-default "$g"
}

# Superset cannot apply a person's row rules, so the operator gets the datasets of its role
# (vocabulary: gold.operator_tables) that have none, and nothing else of the lakehouse.
stage_superset-roles() {
  [ "${APPLY}" = 1 ] || { log "dry run: rerun with --apply"; return 0; }
  local tables
  tables="$(jq -r '.lakehouse.row_filters as $f | .catalogue.layers.gold.operator_tables[] | select($f["gold." + .] | not)' "${FAP_DIR}/infrastructure/opa/bundle/facis/vocabulary/data.json" | tr '\n' ' ')"
  # shellcheck disable=SC2086
  kubectl -n "${NS}" exec -i superset-node-default-0 -c superset -- sh -c 'cat > /tmp/facis-deploy-roles.py; cd /stackable; python /tmp/facis-deploy-roles.py "$@" 2>/dev/null | grep -E "^(ok|FAIL)"' _ ${tables} <<'PY'
import sys
from superset.app import create_app
with create_app().app_context():
    from superset import db, security_manager as sm
    from superset.connectors.sqla.models import SqlaTable
    from superset.models.core import Database
    trino = [d for d in db.session.query(Database).all() if d.backend == "trino"]
    if len(trino) != 1: print("FAIL  expected one Trino connection, found", len(trino)); sys.exit(1)
    role, gamma = sm.add_role("FACIS Operator"), sm.find_role("Gamma")
    perms = [p for p in gamma.permissions if p.permission.name not in ("datasource_access", "schema_access", "database_access", "catalog_access", "all_datasource_access", "all_database_access")]
    for name in sys.argv[1:]:
        t = db.session.query(SqlaTable).filter_by(database_id=trino[0].id, schema="gold", table_name=name).first()
        if not t:
            t = SqlaTable(database_id=trino[0].id, schema="gold", table_name=name); db.session.add(t); db.session.flush()
            t.fetch_metadata(); db.session.commit()
        sm.add_permission_view_menu("datasource_access", t.perm)
        perms.append(sm.find_permission_view_menu("datasource_access", t.perm))
        print("ok    dataset gold." + name)
    role.permissions = perms; db.session.commit()
    print("ok    role FACIS Operator:", len(perms), "permissions, datasets", " ".join(sys.argv[1:]))
PY
}

stage_rollback-nifi() {
  echo '{"spec":{"clusterConfig":{"authentication":[{"authenticationClass":"oidc-nifi","oidc":{"clientCredentialsSecret":"oidc-credentials","extraScopes":[]}}]}}}' > "${OUT}/nifi-rollback.json"
  local g; g="$(generation nifi-node-default)"
  patch nificluster nifi "${OUT}/nifi-rollback.json"; rolled nifi-node-default "$g"
}
stage_rollback-superset() {
  jq -n --arg k "${FOOTER}" '{spec: {nodes: {roleGroups: {default: {configOverrides: {"superset_config.py": {($k): null}}}}}}}' > "${OUT}/superset-rollback.json"
  local g; g="$(generation superset-node-default)"
  patch supersetcluster superset "${OUT}/superset-rollback.json"; rolled superset-node-default "$g"
}

stage_test() {
  [ "${APPLY}" = 1 ] || { log "dry run: rerun with --apply"; return 0; }
  local port=18196 pf r rc=0 pids=() names
  kubectl -n "${WSTACK_NAMESPACE}" port-forward "svc/issuer-${ORG_A_TENANT}" "${port}:8080" >/dev/null 2>&1 & pf=$!
  # shellcheck disable=SC2064
  trap "kill ${pf} 2>/dev/null || true; rm -f '${OUT}'/wallet-*.json" EXIT   # valid credentials: never kept
  for _ in $(seq 1 80); do curl -fs -o /dev/null "http://127.0.0.1:${port}/healthz" && break; sleep 0.25; done
  export OFFERS="http://127.0.0.1:${port}/offers" TOKEN_FILE="${SITE}/secrets/issuer-api-token-${ORG_A_TENANT}" OUT
  export WALLET="${FAP_DIR}/services/guard/local/test-wallet.js" LOGIN="https://${LOGIN_HOST}" ORG_DID="did:web:${ORG_A_HOST}"
  export NIFI="https://${NIFI_HOST}" SUPERSET="https://${SUPERSET_HOST}"
  # after a restart NiFi answers 409 until its nodes agreed on the flow (about a minute)
  for _ in $(seq 1 90); do [ "$(curl -s -o /dev/null -w '%{http_code}' "${NIFI}/nifi-api/authentication/configuration")" = 200 ] && break; sleep 2; done
  for _ in $(seq 1 90); do [ "$(curl -s -o /dev/null -w '%{http_code}' "${SUPERSET}/login/")" = 200 ] && break; sleep 2; done
  for r in administrator data_engineer data_scientist data_analyst operator; do node "${KIT_DIR}/42-fap-guis.js" "$r" > "${OUT}/test-$r.log" 2>&1 & pids+=($!); done
  for r in "${pids[@]}"; do wait "$r" || rc=1; done
  cat "${OUT}"/test-*.log
  # the accounts Superset created for these throw-away wallets, by their exact names
  names="$(grep -ohE 'wallet-[0-9a-f]{40}' "${OUT}"/test-*.log | sort -u | tr '\n' ' ' || true)"
  # shellcheck disable=SC2086
  [ -z "${names}" ] || kubectl -n "${NS}" exec -i superset-node-default-0 -c superset -- sh -c 'cat > /tmp/facis-deploy-clean.py; cd /stackable; python /tmp/facis-deploy-clean.py "$@" 2>/dev/null | grep "^ok"' _ ${names} <<'PY' || warn "test accounts left in Superset: ${names}"
import sys
from superset.app import create_app
with create_app().app_context():
    from superset import db, security_manager as sm
    for name in sys.argv[1:]:
        user = sm.find_user(username=name)
        if user and len(name) == 47 and name.startswith("wallet-"):
            db.session.delete(user); db.session.commit(); print("ok    removed test account", name)
PY
  return "${rc}"
}

case "${STAGE}" in
  nifi|superset|superset-roles|test|rollback-nifi|rollback-superset) "stage_${STAGE}" ;;
  *) die "usage: 42-fap-guis.sh nifi|superset|superset-roles|test|rollback-nifi|rollback-superset [--apply]" ;;
esac
