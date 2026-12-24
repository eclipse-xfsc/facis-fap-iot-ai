#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 48-trino-proxy.sh: NiFi and Superset reach Trino without a password (FR-IAM-008). Neither
# can fetch a short-lived token itself, so each pod gets a sidecar on its loopback address
# (services/service-identity/trino-login-proxy.js) that logs in with the service's own
# FapServiceCredential. They then connect to http://localhost:8081 without any login.
#   48-trino-proxy.sh sidecar nifi|superset [--apply]   adds it; restarts that service
#   48-trino-proxy.sh check                             each sidecar answers a Trino query
# After 45-service-identities.sh (keys, issue), 30-guard.sh and 46-trino-login.sh. Then
# point the clients at it: 49-trino-clients.sh.
. "$(dirname "$0")/lib.sh"
load_config
require_context
NS="${TRINO_NAMESPACE}"; OUT="${SITE}/out/trino-proxy"; install -d -m 700 "${OUT}"
IMAGE="${ORCE_IMAGE:?set ORCE_IMAGE in site.env: the ORCE image, by digest}"
SRC="${FAP_DIR}/services/service-identity"

sidecar() {
  local w="$1" kind="$1cluster" name="$1"
  [ "${w}" = nifi ] || [ "${w}" = superset ] || die "usage: 48-trino-proxy.sh sidecar nifi|superset [--apply]"
  step "${w}: sidecar trino-login"
  kubectl -n "${NS}" get "${kind}" "${name}" -o json | tee "${SITE}/backup/${kind}-$(stamp).json" | jq \
    --arg image "${IMAGE}" --arg s "facis-service-${w}-${ORG_A_TENANT}" --arg url "https://${LOGIN_HOST}/guard/service/token" \
    --arg role "${ORG_A_TENANT}-svc-${w}" --arg key "${WSTACK_NAMESPACE}/${ORG_A_TENANT}/svc-${w}" \
    --arg trino "https://trino-coordinator-default-headless.${TRINO_NAMESPACE}.svc.cluster.local:8443" --arg bao "${OPENBAO_ADDR}" '
    def mine: ["service-code", "service-credential", "service-identity", "service-ca"];
    .spec.nodes.roleGroups.default.podOverrides as $p
    | {spec: {nodes: {roleGroups: {default: {podOverrides: ($p
      | .spec.containers = ([.spec.containers[]? | select(.name != "trino-login")] + [{
          name: "trino-login", image: $image, command: ["node", "/opt/facis/trino-login-proxy.js"],
          env: ({TRINO_URL: $trino, TRINO_CA_FILE: "/etc/facis-service-ca/ca.crt",
                 FACIS_SERVICE_TOKEN_URL: $url, FACIS_SERVICE_BAO_ADDR: $bao, FACIS_SERVICE_BAO_ROLE: $role, FACIS_SERVICE_KEY: $key,
                 FACIS_SERVICE_CREDENTIAL_FILE: "/etc/facis-service/credential", FACIS_SERVICE_K8S_TOKEN_FILE: "/var/run/facis-service/token"} | to_entries | map({name: .key, value: .value})),
          securityContext: {runAsNonRoot: true, runAsUser: 1000, allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: {drop: ["ALL"]}},
          readinessProbe: {exec: {command: ["node", "-e", "fetch(\"http://127.0.0.1:8081/healthz\").then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]}, periodSeconds: 20, timeoutSeconds: 5},
          resources: {requests: {cpu: "20m", memory: "64Mi"}, limits: {memory: "256Mi"}},
          volumeMounts: [{name: "service-code", mountPath: "/opt/facis", readOnly: true}, {name: "service-credential", mountPath: "/etc/facis-service", readOnly: true},
                         {name: "service-identity", mountPath: "/var/run/facis-service", readOnly: true}, {name: "service-ca", mountPath: "/etc/facis-service-ca", readOnly: true}]}])
      | .spec.volumes = ([.spec.volumes[]? | select(.name as $n | mine | index($n) | not)] + [
          {name: "service-code", configMap: {name: "facis-service-identity-code"}},
          {name: "service-credential", secret: {secretName: $s}},
          {name: "service-ca", configMap: {name: "facis-trino-ca"}},
          {name: "service-identity", projected: {defaultMode: 288, sources: [{serviceAccountToken: {path: "token", audience: "openbao", expirationSeconds: 600}}]}}]))}}}}}' > "${OUT}/${w}.json"
  log "containers: $(jq -c '[.spec.nodes.roleGroups.default.podOverrides.spec.containers[].name]' "${OUT}/${w}.json"), init: $(jq -c '[.spec.nodes.roleGroups.default.podOverrides.spec.initContainers[]?.name]' "${OUT}/${w}.json")"
  [ "${APPLY}" = 1 ] || { log "nothing changed (add --apply)"; return 0; }
  kubectl -n "${NS}" create configmap facis-service-identity-code --from-file="${SRC}/trino-login-proxy.js" --from-file="${SRC}/service-token.js" --dry-run=client -o yaml \
    | kubectl apply --server-side --force-conflicts --field-manager=facis-deploy -f -
  kubectl -n "${NS}" patch "${kind}" "${name}" --type=merge --patch-file="${OUT}/${w}.json"
}

check() {
  local w; for w in nifi superset; do
    step "${w}"
    kubectl -n "${NS}" exec "${w}-node-default-0" -c trino-login -- node -e '
      (async () => { let j = await (await fetch("http://localhost:8081/v1/statement", {method: "POST", body: "select current_user"})).json(); const rows = [];
        while (j.nextUri) { j = await (await fetch(j.nextUri)).json(); rows.push(...(j.data || [])); }
        console.log(j.error ? "ERROR " + j.error.message : "ok    Trino sees " + rows[0]); process.exit(j.error ? 1 : 0); })()' || warn "${w}: no answer"
  done
}

case "${1:-check}" in
  sidecar) sidecar "${2:-}" ;;
  check) check ;;
  *) die "usage: 48-trino-proxy.sh sidecar nifi|superset [--apply] | check" ;;
esac
