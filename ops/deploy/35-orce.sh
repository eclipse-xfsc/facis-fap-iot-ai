#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 35-orce.sh: the shared ORCE (namespace ${ORCE_NAMESPACE}) that the simulation, SFTP
# ingestion, AI Insight service and AI Insight UI flows run in, from the repository's
# services/simulation/k8s/orce/orce-deployment.yaml with the site's values:
#   - the ORCE image of site.env (by digest), with the init steps of the connector chart's
#     dedicated ORCE (init-data: seed /data; init-settings: functionExternalModules +
#     Admin API bearer token), taken from the chart at run time so they stay identical;
#   - Services orce and facis-orce (the charts use both names);
#   - then the repository's patches, as infrastructure/README.md lists them
#     (init-deps, init-orce-settings, kafka-certs; init-ai-ui comes with the UI phase).
# Kafka: a client certificate from the cluster's Stackable secret class "tls" (the one
# the Kafka cluster's AuthenticationClass kafka-client-tls trusts), 90 days.
#
#   35-orce.sh kafka-certs [--apply]   mint the client certificate, Secret facis-kafka-certs
#   35-orce.sh orce [--apply]          the shared ORCE
#   35-orce.sh simulation [--apply]    the simulation's flows on it
#   35-orce.sh password [--apply]      the editor's admin password (generated)
#   35-orce.sh status

. "$(dirname "$0")/lib.sh"
load_config
require_context

STAGE="${1:-status}"
NS="${ORCE_NAMESPACE:-orce}"
IMAGE="${ORCE_IMAGE:?set ORCE_IMAGE in site.env}"
DSP_CHART="${FAP_DIR}/services/dsp-connector/helm/facis-dsp-connector"
OUT="${SITE}/out/orce"; install -d -m 700 "${OUT}"
KCERTS="${SITE}/secrets/kafka-client"   # ca.crt tls.crt tls.key

ns() { [ "${APPLY}" = 1 ] && kubectl create namespace "$1" --dry-run=client -o yaml | kubectl apply -f - >/dev/null; true; }

stage_kafka_certs() {
  step "Kafka client certificate (Stackable secret class tls, 90 days)"
  [ "${APPLY}" = 1 ] || { log "would mint into ${KCERTS} and create Secret facis-kafka-certs in ${NS}"; return; }
  ns "${NS}"
  kubectl -n "${NS}" delete pod kafka-cert-mint --ignore-not-found --wait=true >/dev/null
  kubectl -n "${NS}" apply -f - <<'EOF'
apiVersion: v1
kind: Pod
metadata:
  name: kafka-cert-mint
  labels: { app.kubernetes.io/part-of: facis-deploy }
spec:
  restartPolicy: Never
  automountServiceAccountToken: false
  securityContext: { runAsNonRoot: true, runAsUser: 1000, seccompProfile: { type: RuntimeDefault } }
  containers:
    - name: hold
      image: busybox:1.37
      command: ["sleep", "300"]
      securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: [ALL] } }
      volumeMounts: [{ name: tls, mountPath: /certs, readOnly: true }]
      resources: { requests: { cpu: 5m, memory: 8Mi }, limits: { memory: 32Mi } }
  volumes:
    - name: tls
      ephemeral:
        volumeClaimTemplate:
          metadata:
            annotations:
              secrets.stackable.tech/class: tls
              secrets.stackable.tech/scope: pod
              secrets.stackable.tech/backend.autotls.cert.lifetime: 90d
          spec:
            storageClassName: secrets.stackable.tech
            accessModes: [ReadWriteOnce]
            resources: { requests: { storage: "1" } }
EOF
  kubectl -n "${NS}" wait --for=condition=Ready pod/kafka-cert-mint --timeout=180s >/dev/null
  install -d -m 700 "${KCERTS}"
  ( umask 077; kubectl -n "${NS}" exec kafka-cert-mint -- tar -C /certs -cf - ca.crt tls.crt tls.key | tar -C "${KCERTS}" -xf - )
  kubectl -n "${NS}" delete pod kafka-cert-mint --wait=false >/dev/null
  chmod 600 "${KCERTS}"/*
  openssl x509 -in "${KCERTS}/tls.crt" -noout -enddate | sed 's/^/   client certificate /'
  kafka_secret "${NS}"
}

# kafka_secret NAMESPACE: Secret facis-kafka-certs from the minted files
kafka_secret() {
  need_file "${KCERTS}/tls.key"
  kubectl -n "$1" create secret generic facis-kafka-certs \
    --from-file=ca.crt="${KCERTS}/ca.crt" --from-file=tls.crt="${KCERTS}/tls.crt" --from-file=tls.key="${KCERTS}/tls.key" \
    --dry-run=client -o yaml | kubectl apply --server-side --force-conflicts --field-manager=facis-deploy -f - >/dev/null
  ok "Secret $1/facis-kafka-certs"
}

stage_orce() {
  step "init steps from the connector chart (init-data, init-settings)"
  helm template x "${DSP_CHART}" --show-only templates/orce-deployment.yaml \
      --set dedicatedOrce.adminToken=x --set dsp.hmacSecret=x --set dsp.pg.password=x \
      --set dsp.serviceIdentity.tokenUrl=x --set dsp.serviceIdentity.openbao.address=x --set dsp.serviceIdentity.openbao.role=x \
      --set dsp.serviceIdentity.openbao.key=x --set dsp.serviceIdentity.credentialSecret=x \
    | kubectl create --dry-run=client -o json -f - \
    | jq --arg img "${IMAGE}" '[.spec.template.spec.initContainers[] | select(.name == "init-data" or .name == "init-settings") | .image = $img]' \
    > "${OUT}/init.json"
  [ "$(jq length "${OUT}/init.json")" = 2 ] || die "init-data/init-settings not found in the connector chart"
  ok "$(jq -r 'map(.name) | join(", ")' "${OUT}/init.json")"

  step "admin token (Secret facis-orce-admin, key token)"
  local tok; tok="$(secret_file orce-admin-token)"
  [ "${APPLY}" = 1 ] && { ns "${NS}"; apply_secret "${NS}" facis-orce-admin "token=${tok}"; }

  step "rdkafka patch ConfigMap"
  [ "${APPLY}" = 1 ] && kubectl -n "${NS}" create configmap facis-orce-rdkafka-patch \
      --from-file=rdkafka-patch.js="${FAP_DIR}/services/simulation/orce/rdkafka-patch.js" --dry-run=client -o yaml \
    | kubectl apply --server-side --force-conflicts --field-manager=facis-deploy -f - >/dev/null

  step "ORCE credential secret (Secret orce-secrets, key credential-secret)"
  # ORCE encrypts its stored credentials with this value: an installation that has one keeps
  # it. A new random value would make every stored credential unreadable.
  if [ ! -s "${SITE}/secrets/orce-credential-secret" ] \
      && kubectl -n "${NS}" get secret orce-secrets -o jsonpath='{.data.credential-secret}' 2>/dev/null | grep -q .; then
    die "Secret ${NS}/orce-secrets has a credential-secret and ${SITE}/secrets/orce-credential-secret is missing. Keep the value:
  ( umask 077; kubectl -n ${NS} get secret orce-secrets -o jsonpath='{.data.credential-secret}' | base64 -d > ${SITE}/secrets/orce-credential-secret )"
  fi
  local cs; cs="$(secret_file orce-credential-secret)"
  [ "${APPLY}" = 1 ] && apply_secret "${NS}" orce-secrets "credential-secret=${cs}"

  # The repository's manifest (services/simulation/k8s/orce/orce-deployment.yaml) with the
  # site's values in the fields it leaves to the site (image, its <...> placeholders, the
  # Trino address, the Service type, sizes). Its placeholder Secret is not applied: the
  # Secret comes from a secret file above. Until the repository carries them (see
  # docs/deployment-overview.md, "Required repository changes"), three additions are made
  # here: the connector chart's init-data and init-settings, ORCE_ADMIN_TOKEN, and the
  # Service facis-orce that the charts name.
  step "Deployment orce from services/simulation/k8s/orce/orce-deployment.yaml"
  local man="${FAP_DIR}/services/simulation/k8s/orce/orce-deployment.yaml"; need_file "${man}"
  kubectl create --dry-run=client -o json -f "${man}" \
    | jq -s --slurpfile init "${OUT}/init.json" --arg img "${IMAGE}" --arg ns "${NS}" \
        --arg login "https://${LOGIN_HOST}/guard/service/token" --arg bao "${OPENBAO_ADDR}" \
        --arg role "${ORG_A_TENANT}-svc-ai-insight" --arg key "${WSTACK_NAMESPACE}/${ORG_A_TENANT}/svc-ai-insight" \
        --arg trino "https://trino-coordinator-default.${TRINO_NAMESPACE}.svc.cluster.local:8443" \
        --arg svctype "${ORCE_SERVICE_TYPE:-ClusterIP}" --arg pvc "${ORCE_PVC_SIZE:-}" \
        --arg mem "${ORCE_MEMORY_LIMIT:-}" --arg tz "${ORCE_TZ:-}" '
      [.[] | if .kind == "List" then .items[] else . end]
      | map(select(.kind != "Secret") | .metadata.namespace = $ns)
      | map(if .kind == "ConfigMap" and .metadata.name == "orce-service-identity" then
              .data += {FACIS_SERVICE_TOKEN_URL: $login, FACIS_SERVICE_BAO_ADDR: $bao,
                        FACIS_SERVICE_BAO_ROLE: $role, FACIS_SERVICE_KEY: $key}
            elif .kind == "PersistentVolumeClaim" and $pvc != "" then .spec.resources.requests.storage = $pvc
            elif .kind == "Service" then .spec.type = $svctype
            elif .kind == "Deployment" then
              .spec.template.spec.initContainers = ($init[0] + (.spec.template.spec.initContainers // []))
              | .spec.template.spec.containers |= map(
                  .image = $img
                  | .env |= map(if .name == "FACIS_TRINO_HOST" then .value = $trino
                                elif .name == "TZ" and $tz != "" then .value = $tz else . end)
                  | .env += [{name: "ORCE_ADMIN_TOKEN", valueFrom: {secretKeyRef: {name: "facis-orce-admin", key: "token"}}}]
                  | if $mem != "" then .resources.limits.memory = $mem else . end)
            else . end)
      | . + [(map(select(.kind == "Service" and .metadata.name == "orce"))[0]
              | .metadata.name = "facis-orce" | .spec.type = "ClusterIP")]
      | {apiVersion: "v1", kind: "List", items: .}' > "${OUT}/orce.json"
  grep -q '<[a-z ]*>' "${OUT}/orce.json" && die "${OUT}/orce.json: a <...> placeholder is left"
  ok "$(jq -r '[.items[] | .kind + "/" + .metadata.name] | join(" ")' "${OUT}/orce.json")"
  if [ "${DIFFING}" = 1 ]; then
    run kubectl apply --server-side --force-conflicts --field-manager=facis-deploy -f "${OUT}/orce.json"; return
  fi
  if [ "${APPLY}" != 1 ]; then log "would apply ${OUT}/orce.json and the patches"; return; fi
  kubectl apply --server-side --force-conflicts --field-manager=facis-deploy -f "${OUT}/orce.json"

  step "the repository's patches (infrastructure/orce)"
  local p
  for p in init-deps-patch.yaml init-orce-settings-patch.yaml kafka-certs-patch.yaml; do
    kubectl -n "${NS}" patch deployment orce --type=strategic --patch-file="${FAP_DIR}/infrastructure/orce/${p}" >/dev/null && ok "${p}"
  done
  # a strategic merge puts the patches' init containers first: init-data must run before
  # them (they skip on an unseeded volume), init-settings right after it
  kubectl -n "${NS}" get deploy orce -o json | jq '
      .spec.template.spec.initContainers |= ([.[] | select(.name == "init-data")] + [.[] | select(.name == "init-settings")]
                                             + [.[] | select(.name != "init-data" and .name != "init-settings")])
      | {spec: {template: {spec: {initContainers: .spec.template.spec.initContainers}}}}' > "${OUT}/init-order.json"
  kubectl -n "${NS}" patch deploy orce --type=merge --patch-file="${OUT}/init-order.json" >/dev/null
  log "init order: $(kubectl -n "${NS}" get deploy orce -o jsonpath='{.spec.template.spec.initContainers[*].name}')"
  kubectl -n "${NS}" rollout status deploy/orce --timeout=20m
}

# the simulation's flows on the shared ORCE: the chart in compatibilityMode orce (its own
# Deployment scaled to 0) whose post-install Job merges the flows through the Admin API
# (Node-RED-Deployment-Type: flows, merge by node id); materializer CronJobs stay off
# (the cluster's own run in stackable).
stage_simulation() {
  step "simulation flows (chart facis-simulation, compatibilityMode orce)"
  (cd "${FAP_DIR}/services/simulation/helm/facis-simulation" && bash sync-flows.sh >/dev/null)
  run helm upgrade --install facis-simulation "${FAP_DIR}/services/simulation/helm/facis-simulation" -n "${NS}" \
    --set compatibilityMode=orce --set silverMaterializer.enabled=false --set goldMaterializer.enabled=false \
    `# the chart's alpine/curl:8.10.1 has a broken layer on Docker Hub (text/html blob): the ORCE image has curl and jq` \
    --set "orceFlowDeploy.jobImage.repository=${ORCE_IMAGE%%:*}" \
    --set "orceFlowDeploy.jobImage.tag=${ORCE_IMAGE#*:}" \
    --wait --wait-for-jobs --timeout 15m
  # the Job deletes itself on success (hook-delete-policy)
  true
}

# The editor's admin user: the image ships a fixed password hash in settings.js. Replace it
# with the bcrypt hash of a generated password (Secret orce-editor-admin, key password;
# file secrets/orce-editor-password), checked at every start. Bearer-token Admin API access
# (ORCE_ADMIN_TOKEN) is unaffected.
stage_password() {
  step "ORCE editor admin password"
  local pw; pw="$(secret_file orce-editor-password)"
  apply_secret "${NS}" orce-editor-admin "password=${pw}"
  [ "${APPLY}" = 1 ] || return 0
  jq -n --arg img "${IMAGE}" '[
    {op: "add", path: "/spec/template/spec/volumes/-", value: {name: "editor-admin", secret: {secretName: "orce-editor-admin", defaultMode: 256}}},
    {op: "add", path: "/spec/template/spec/initContainers/-", value: {
      name: "init-admin-password", image: $img, securityContext: {runAsUser: 0},
      command: ["node", "-e", ($script)],
      volumeMounts: [{name: "orce-data", mountPath: "/mnt/orce-data"}, {name: "editor-admin", mountPath: "/etc/orce-editor-admin", readOnly: true}],
      resources: {requests: {cpu: "10m", memory: "32Mi"}, limits: {cpu: "200m", memory: "128Mi"}}}}]' \
    --arg script '
const fs = require("fs"), bcrypt = require("/usr/local/lib/node_modules/bcryptjs");
const path = "/mnt/orce-data/settings.js";
if (!fs.existsSync(path)) { console.log("[init-admin-password] no settings.js yet; skipping"); process.exit(0); }
const pw = fs.readFileSync("/etc/orce-editor-admin/password", "utf8").trim();
let src = fs.readFileSync(path, "utf8");
// the users array of adminAuth, replaced by slicing (no String.replace: a bcrypt hash
// holds "$" sequences that replace() would read as group references)
const i = src.indexOf("adminAuth: {"); if (i < 0) { console.error("[init-admin-password] FAIL: no adminAuth"); process.exit(1); }
const u = src.indexOf("users:", i), e = src.indexOf("}]", u);
if (u < 0 || e < 0) { console.error("[init-admin-password] FAIL: users array not found"); process.exit(1); }
const cur = (src.slice(u, e).match(/password:\s*"([^"]*)"/) || [])[1] || "";
let ok = false; try { ok = cur.startsWith("$2") && bcrypt.compareSync(pw, cur); } catch (x) {}
if (ok) { console.log("[init-admin-password] already set"); process.exit(0); }
const block = "users: [{\n            username: \"admin\",\n            password: \"" + bcrypt.hashSync(pw, 10) + "\",\n            permissions: \"*\"\n        ";
src = src.slice(0, u) + block + src.slice(e);
fs.writeFileSync(path + ".new", src); fs.renameSync(path + ".new", path);
fs.chownSync(path, 1000, 1000); console.log("[init-admin-password] set");' > "${OUT}/password-patch.json"
  # already there: drop it (and its volume) first, then add the current version
  local idx vidx
  idx="$(kubectl -n "${NS}" get deploy orce -o json | jq '[.spec.template.spec.initContainers[].name] | index("init-admin-password")')"
  vidx="$(kubectl -n "${NS}" get deploy orce -o json | jq '[.spec.template.spec.volumes[].name] | index("editor-admin")')"
  if [ "${idx}" != null ]; then
    kubectl -n "${NS}" patch deploy orce --type=json -p "[{\"op\":\"remove\",\"path\":\"/spec/template/spec/initContainers/${idx}\"},{\"op\":\"remove\",\"path\":\"/spec/template/spec/volumes/${vidx}\"}]" >/dev/null
  fi
  kubectl -n "${NS}" patch deploy orce --type=json --patch-file="${OUT}/password-patch.json"
  kubectl -n "${NS}" rollout status deploy/orce --timeout=15m
}

stage_status() {
  kubectl -n "${NS}" get deploy,pods,svc,pvc 2>/dev/null
  [ -f "${KCERTS}/tls.crt" ] && openssl x509 -in "${KCERTS}/tls.crt" -noout -enddate | sed 's/^/Kafka client certificate /'
}

case "${STAGE}" in
  kafka-certs) stage_kafka_certs ;;
  orce|simulation|password|status) "stage_${STAGE}" ;;
  secret) kafka_secret "${2:?namespace}" ;;
  *) die "usage: 35-orce.sh kafka-certs|orce|status [--apply]" ;;
esac
