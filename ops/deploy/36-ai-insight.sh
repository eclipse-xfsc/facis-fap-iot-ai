#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 36-ai-insight.sh: the AI Insight service and UI on the shared ORCE (35-orce.sh), as
# services/ai-insight-ui/docs/deployment/orce-native-runbook.md and
# services/ai-insight-service/README.md describe them:
#   env     Secret facis-ai-insight-secrets (LLM keys, files in ${SITE}/secrets/ai-insight);
#           the lakehouse is reached with the service's own identity, no password;
#           ConfigMap facis-ai-insight-config (the rest); both as envFrom of ORCE.
#           Login: Keycloak, realm facis-wallet (31), client facis-ai-insight-ui,
#           audience facis-ai-insight, roles claim "roles", policy from the guard's engine.
#   bundle  the UI bundle (vite build, auth-config.json pointing at Keycloak) as
#           ConfigMap ai-insight-ui-bundle + the repository's init-ai-ui patch
#   flows   merge of the service's flows (without tab_ai_insight_bootstrap) and
#           subflows, the UI's tabs and backend flows into the ORCE's current flow set,
#           one full deploy (the runbook's way: other tabs are kept). Left out:
#           tab_aiui_admin (needs a master-realm Keycloak admin in the ORCE) and
#           tab_aiui_deploy (bundle upload endpoint; the bundle comes from the ConfigMap).
#
#   36-ai-insight.sh env|bundle|flows|all [--apply]

. "$(dirname "$0")/lib.sh"
load_config
require_context

STAGE="${1:-all}"
NS="${ORCE_NAMESPACE:-orce}"
SVC="${FAP_DIR}/services/ai-insight-service"
UI="${FAP_DIR}/services/ai-insight-ui"
OUT="${SITE}/out/ai-insight"; install -d -m 700 "${OUT}"
SKIP_TABS="tab_ai_insight_bootstrap tab_aiui_admin tab_aiui_deploy"

stage_env() {
  step "Secret facis-ai-insight-secrets (one file per variable in ${SITE}/secrets/ai-insight)"
  # AI_INSIGHT_LLM__API_KEY, AI_INSIGHT_LLM__CHAT_COMPLETIONS_URL and one FACIS_<PROVIDER>_KEY
  # per language-model provider (services/ai-insight-service/README.md). The file name is
  # the variable. In a namespace with an OpenBao zone the values go to OpenBao.
  local dir="${SITE}/secrets/ai-insight" kv=() f
  [ -d "${dir}" ] || die "missing ${dir}: one file per variable (AI_INSIGHT_LLM__API_KEY, ...)"
  for f in "${dir}"/*; do [[ "$(basename "${f}")" =~ ^[A-Z0-9_]+$ ]] && kv+=("$(basename "${f}")=${f}"); done
  [ "${#kv[@]}" -gt 0 ] || die "${dir} holds no variable file"
  apply_secret "${NS}" facis-ai-insight-secrets "${kv[@]}"

  step "ConfigMap facis-ai-insight-config"
  # optional per-provider model names (FACIS_<PROVIDER>_MODEL=...), one per line, kept with
  # the ops config: ${SITE}/ai-insight-llm-models.env
  local LLM_MODELS=() l
  if [ -f "${SITE}/ai-insight-llm-models.env" ]; then
    while IFS= read -r l; do [[ "${l}" =~ ^[A-Z0-9_]+=.+ ]] && LLM_MODELS+=(--from-literal="${l}"); done < "${SITE}/ai-insight-llm-models.env"
  fi
  # the reports use the address and key of the Secret (OpenAI's): the model must be the same provider's
  local llm_model; llm_model="$(sed -n 's/^FACIS_OPENAI_MODEL=//p' "${SITE}/ai-insight-llm-models.env" 2>/dev/null)"; llm_model="${llm_model:-gpt-4.1-mini}"
  kubectl -n "${NS}" create configmap facis-ai-insight-config --dry-run=client -o yaml \
    --from-literal=FACIS_ENV=acceptance \
    --from-literal=AI_INSIGHT_SERVICE__ENVIRONMENT=acceptance \
    --from-literal=AI_INSIGHT_BASE_URL=http://127.0.0.1:1880 \
    --from-literal=AI_INSIGHT_AUTH__MODE=verified \
    --from-literal=AI_INSIGHT_AUTH__ISSUER="${KC_URL}/realms/${WALLET_REALM}" \
    --from-literal=AI_INSIGHT_AUTH__JWKS_URL="${KC_URL}/realms/${WALLET_REALM}/protocol/openid-connect/certs" \
    --from-literal=AI_INSIGHT_AUTH__AUDIENCE=facis-ai-insight \
    --from-literal=AI_INSIGHT_AUTH__ROLES_CLAIM=roles \
    --from-literal=AI_INSIGHT_POLICY__ENABLED=true \
    --from-literal=AI_INSIGHT_POLICY__OPA_ENABLED=true \
    --from-literal=AI_INSIGHT_POLICY__OPA_URL="${POLICY_ENGINE_URL}" \
    --from-literal=AI_INSIGHT_POLICY__REQUIRED_ROLES=administrator,data_scientist,data_analyst \
    --from-literal=AI_INSIGHT_POLICY__ALLOWED_AGREEMENT_IDS=agreement-ui \
    --from-literal=AI_INSIGHT_POLICY__ALLOWED_ASSET_IDS=asset-ui \
    --from-literal=AI_INSIGHT_RATE_LIMIT__ENABLED=true \
    --from-literal=AI_INSIGHT_RATE_LIMIT__REQUESTS_PER_MINUTE=10 \
    --from-literal=AI_INSIGHT_LLM__MODEL="${llm_model}" \
    --from-literal=AI_INSIGHT_LLM__REQUIRE_HTTPS=true \
    "${LLM_MODELS[@]}" \
    ${CUSTOM_LLM_URL:+--from-literal=FACIS_CUSTOM_LLM_URL="${CUSTOM_LLM_URL}"} \
    ${CUSTOM_LLM_MODEL:+--from-literal=FACIS_CUSTOM_LLM_MODEL="${CUSTOM_LLM_MODEL}"} \
    --from-literal=AI_INSIGHT_TRINO__HOST="trino-coordinator-default-headless.${TRINO_NAMESPACE}.svc.cluster.local" \
    --from-literal=AI_INSIGHT_TRINO__PORT=8443 \
    --from-literal=AI_INSIGHT_TRINO__HTTP_SCHEME=https \
    --from-literal=AI_INSIGHT_TRINO__VERIFY=true \
    --from-literal=AI_INSIGHT_TRINO__CATALOG="${TRINO_CATALOG:?set TRINO_CATALOG in site.env}" \
    --from-literal=AI_INSIGHT_TRINO__TARGET_SCHEMA=gold \
    --from-literal=FACIS_TRINO_HOST="trino-coordinator-default-headless.${TRINO_NAMESPACE}.svc.cluster.local" \
    --from-literal=FACIS_TRINO_PORT=8443 \
    --from-literal=FACIS_SERVICE_TOKEN_URL="https://${LOGIN_HOST}/guard/service/token" \
    --from-literal=FACIS_SERVICE_BAO_ADDR="${OPENBAO_ADDR}" \
    --from-literal=FACIS_SERVICE_BAO_ROLE="${ORG_A_TENANT}-svc-ai-insight" \
    --from-literal=FACIS_SERVICE_KEY="${WSTACK_NAMESPACE}/${ORG_A_TENANT}/svc-ai-insight" \
    --from-literal=FACIS_SERVICE_CREDENTIAL_FILE=/etc/facis-service/credential \
    --from-literal=FACIS_SERVICE_K8S_TOKEN_FILE=/var/run/facis-service/token \
    --from-literal=NODE_EXTRA_CA_CERTS=/etc/facis-service-ca/ca.crt \
    --from-literal=DSP_KAFKA_BOOTSTRAP="${KAFKA_BOOTSTRAP:?set KAFKA_BOOTSTRAP in site.env}" \
    --from-literal=FACIS_KAFKA_BROKERS="${KAFKA_BOOTSTRAP:?set KAFKA_BOOTSTRAP in site.env}" \
    > "${OUT}/config.yaml"
  ok "${OUT}/config.yaml"
  [ "${APPLY}" = 1 ] || return 0
  kubectl apply -n "${NS}" -f "${OUT}/config.yaml"
  kubectl -n "${NS}" get deploy orce -o json | jq -e '.spec.template.spec.containers[0].envFrom // [] | map(.configMapRef.name // .secretRef.name) | index("facis-ai-insight-config")' >/dev/null \
    || kubectl -n "${NS}" patch deploy orce --type=json -p '[{"op":"add","path":"/spec/template/spec/containers/0/envFrom","value":[
         {"configMapRef":{"name":"facis-ai-insight-config"}},{"secretRef":{"name":"facis-ai-insight-secrets"}}]}]'
  # its identity for the lakehouse (45-service-identities.sh): no password
  jq -n --arg s "facis-service-ai-insight-${ORG_A_TENANT}" '{spec: {template: {spec: {
      serviceAccountName: "facis-ai-insight", automountServiceAccountToken: false,
      containers: [{name: "orce", volumeMounts: [
        {name: "service-credential", mountPath: "/etc/facis-service", readOnly: true},
        {name: "service-identity", mountPath: "/var/run/facis-service", readOnly: true},
        {name: "service-ca", mountPath: "/etc/facis-service-ca", readOnly: true}]}],
      volumes: [
        {name: "service-credential", secret: {secretName: $s}},
        {name: "service-ca", secret: {secretName: "facis-kafka-certs", items: [{key: "ca.crt", path: "ca.crt"}]}},
        {name: "service-identity", projected: {defaultMode: 288, sources: [{serviceAccountToken: {path: "token", audience: "openbao", expirationSeconds: 600}}]}}]}}}}' \
    > "${OUT}/identity-patch.json"
  kubectl -n "${NS}" patch deploy orce --type=strategic --patch-file="${OUT}/identity-patch.json"
}

stage_bundle() {
  step "UI bundle (vite build) with auth-config.json for Keycloak"
  (cd "${UI}/ui/app" && { [ -d node_modules ] || npm ci --no-audit --no-fund >/dev/null; } && npm run build >/dev/null)
  jq -n --arg i "${KC_URL}/realms/${WALLET_REALM}" '{issuer: $i, clientId: "facis-ai-insight-ui", audience: "facis-ai-insight", scope: "openid"}' \
    > "${UI}/ui/app/dist/auth-config.json"
  tar --owner=0 --group=0 --numeric-owner --mtime='2026-01-01' --sort=name -C "${UI}/ui/app/dist" -czf "${OUT}/bundle.tar.gz" .
  ok "bundle $(du -h "${OUT}/bundle.tar.gz" | cut -f1), sha256 $(sha256sum "${OUT}/bundle.tar.gz" | cut -c1-12)"
  [ "${APPLY}" = 1 ] || return 0
  kubectl -n "${NS}" create configmap ai-insight-ui-bundle --from-file=bundle.tar.gz="${OUT}/bundle.tar.gz" --dry-run=client -o yaml \
    | kubectl apply --server-side --force-conflicts --field-manager=facis-deploy -f -
  kubectl -n "${NS}" get deploy orce -o jsonpath='{.spec.template.spec.initContainers[*].name}' | grep -qw init-ai-ui \
    || kubectl -n "${NS}" patch deploy orce --type=strategic --patch-file="${FAP_DIR}/infrastructure/orce/init-ai-ui-patch.yaml"
  # init-ai-ui creates /data/uibuilder/aiInsight as root and chowns only its src/: uibuilder
  # (running as uid 1000) then refuses the instance ("Local custom folder ERROR"). Last
  # init step: hand the uibuilder tree to the ORCE user.
  kubectl -n "${NS}" get deploy orce -o jsonpath='{.spec.template.spec.initContainers[*].name}' | grep -qw init-uibuilder-owner \
    || kubectl -n "${NS}" patch deploy orce --type=json -p '[{"op":"add","path":"/spec/template/spec/initContainers/-","value":
         {"name":"init-uibuilder-owner","image":"'"${ORCE_IMAGE}"'","securityContext":{"runAsUser":0},
          "command":["sh","-c","mkdir -p /mnt/orce-data/uibuilder && chown -R 1000:1000 /mnt/orce-data/uibuilder && echo done"],
          "volumeMounts":[{"name":"orce-data","mountPath":"/mnt/orce-data"}],
          "resources":{"requests":{"cpu":"10m","memory":"16Mi"},"limits":{"cpu":"100m","memory":"64Mi"}}}}]'
  # keep init-data and init-settings first (35-orce.sh)
  kubectl -n "${NS}" get deploy orce -o json | jq '
      .spec.template.spec.initContainers |= ([.[] | select(.name == "init-data")] + [.[] | select(.name == "init-settings")]
                                             + [.[] | select(.name != "init-data" and .name != "init-settings")])
      | {spec: {template: {spec: {initContainers: .spec.template.spec.initContainers}}}}' > "${OUT}/init-order.json"
  kubectl -n "${NS}" patch deploy orce --type=merge --patch-file="${OUT}/init-order.json" >/dev/null
  kubectl -n "${NS}" rollout restart deploy/orce
  kubectl -n "${NS}" rollout status deploy/orce --timeout=20m
}

stage_flows() {
  step "merge the AI Insight flows into the shared ORCE (one full deploy, other tabs kept)"
  local port=21880 pf hdr="${OUT}/auth-header"
  ( umask 077; printf 'Authorization: Bearer %s\n' "$(cat "${SITE}/secrets/orce-admin-token")" > "${hdr}" )
  kubectl -n "${NS}" port-forward svc/orce "${port}:1880" >/dev/null 2>&1 & pf=$!
  trap 'kill ${pf} 2>/dev/null || true; rm -f "${hdr}"' RETURN
  for _ in $(seq 1 30); do curl -s -o /dev/null "http://127.0.0.1:${port}/" && break; sleep 1; done
  curl -sf -H @"${hdr}" "http://127.0.0.1:${port}/flows" > "${OUT}/current.json" || die "cannot read the current flows"
  python3 -I - "${OUT}/current.json" "${OUT}/new.json" "${SKIP_TABS}" \
      "${SVC}"/orce/flows/*.json "${SVC}"/orce/subflows/*.json "${UI}"/flows/tabs/*.json "${UI}"/orce/flows/*.json <<'PY'
import json, sys
cur_path, out_path, skip = sys.argv[1], sys.argv[2], set(sys.argv[3].split())
cur = json.load(open(cur_path)); cur = cur if isinstance(cur, list) else cur.get('flows', [])
new = []
for f in sys.argv[4:]:
    d = json.load(open(f)); new += d if isinstance(d, list) else d.get('flows', [])
new = [n for n in new if n.get('id') not in skip and n.get('z') not in skip]
ids = {n['id'] for n in new}
tabs = {n['id'] for n in new if n.get('type') in ('tab', 'subflow')}
kept = [n for n in cur if n.get('id') not in ids and n.get('z') not in tabs]
seen, merged = set(), []
for n in kept + new:
    if n['id'] in seen: continue
    seen.add(n['id']); merged.append(n)
json.dump(merged, open(out_path, 'w'))
print(f"   current {len(cur)} nodes, kept {len(kept)}, AI Insight {len(new)}, total {len(merged)}; tabs: " +
      " ".join(sorted(n['id'] for n in merged if n.get('type') == 'tab')))
PY
  [ "${APPLY}" = 1 ] || { log "would POST ${OUT}/new.json"; return; }
  local code
  code="$(curl -s -o "${OUT}/deploy-answer.json" -w '%{http_code}' -X POST -H @"${hdr}" -H 'Content-Type: application/json' \
          -H 'Node-RED-Deployment-Type: full' --data @"${OUT}/new.json" "http://127.0.0.1:${port}/flows")"
  [ "${code}" = 204 ] || [ "${code}" = 200 ] || die "deploy answered ${code}: $(head -c 300 "${OUT}/deploy-answer.json")"
  ok "deployed (${code})"
}

case "${STAGE}" in
  env|bundle|flows) "stage_${STAGE}" ;;
  all) stage_env; stage_bundle; stage_flows ;;
  *) die "usage: 36-ai-insight.sh env|bundle|flows|all [--apply]" ;;
esac
