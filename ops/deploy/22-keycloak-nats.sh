#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 22-keycloak-nats.sh: gives the existing Keycloak (KC_URL) the
# XFSC NATS event listener, so that a self-registration in realm ${TENANT} creates
# the PCM Cloud wallet account (option A). The jar comes from 05-sources.sh.
#
# Reconfigures the running Keycloak, never reinstalls it: one ConfigMap with
# the provider jar, plus one volume, one mount and one env var on the
# StatefulSet, then a rolling restart. Runs after phase 20 (NATS must exist in
# namespace infrastructure).
#
#   22-keycloak-nats.sh                show the current Keycloak and what would change
#   22-keycloak-nats.sh --apply        back up the StatefulSet, patch it, wait, check
#   22-keycloak-nats.sh check          check the listener is loaded and connected
#   22-keycloak-nats.sh restore --apply  put the backed-up StatefulSet back
#
# The patch is outside Helm: a later `helm upgrade` of the keycloak release
# drops it. Put the same three items in the release values then
# (extraVolumes, extraVolumeMounts, extraEnvVars of the Bitnami chart).

. "$(dirname "$0")/lib.sh"
load_config
require_context

MODE=show
for a in "$@"; do case "$a" in check|restore) MODE="$a" ;; esac; done

NS="${KC_NAMESPACE:-keycloak}"
STS="${KC_STATEFULSET:-keycloak}"
JAR="${SITE}/out/wstack/xfsc-keycloak-nats-listener.jar"   # 05-sources.sh
JAR_SHA=5a8de1af4c7979247a5171bed2834b6d7cae6f61fe914becdb42b8e387fdce2b
CM=xfsc-nats-listener
NATS_URL="${KC_NATS_URL:-nats://nats.infrastructure.svc.cluster.local:4222}"

container_name() {
  kubectl -n "$NS" get sts "$STS" -o jsonpath='{.spec.template.spec.containers[0].name}'
}

# Bitnami images keep Keycloak under /opt/bitnami/keycloak, upstream ones under /opt/keycloak.
providers_dir() {
  if [ -n "${KC_PROVIDERS_DIR:-}" ]; then printf '%s' "$KC_PROVIDERS_DIR"; return; fi
  local img; img="$(kubectl -n "$NS" get sts "$STS" -o jsonpath='{.spec.template.spec.containers[0].image}')"
  case "$img" in *bitnami*) printf '/opt/bitnami/keycloak/providers' ;; *) printf '/opt/keycloak/providers' ;; esac
}

pod_cmdline() {
  kubectl -n "$NS" exec "${STS}-0" -c "$(container_name)" -- sh -c \
    'for p in /proc/[0-9]*; do tr "\0" " " < $p/cmdline 2>/dev/null; echo; done' 2>/dev/null \
    | grep -E 'kc\.sh|quarkus|keycloak' | grep -v -E '^sh -c' | head -3 || true
}

check() {
  step "listener check"
  # the whole log since the pod started: the connection is logged once, at start
  local logs; logs="$(kubectl -n "$NS" logs "${STS}-0" -c "$(container_name)" --tail=-1 2>/dev/null \
    | grep -iE 'xfsc-nats|XfscNats|connected to NATS' || true)"
  if grep -qi 'xfsc-nats\|XfscNats' <<<"$logs"; then ok "provider xfsc-nats appears in the log"; else warn "provider xfsc-nats not seen in the log"; fi
  if grep -qE 'Successfully connected to NATS|NATS event published' <<<"$logs"; then ok "connected to NATS"; else die "no 'Successfully connected to NATS' in the log: see kubectl -n $NS logs ${STS}-0"; fi
  if grep -qiE 'ProviderLoad|NoSuchMethodError|ClassNotFound' <<<"$logs"; then warn "class loading errors in the log: the 26.4 jar may not fit this Keycloak"; fi
  log "next: self-register a user on the wallet, then look for 'Publishing NATS event' here and 'identity committed tenant=\"${TENANT:-wstack}\"' in the account service log"
}

case "$MODE" in
  check) check; exit 0 ;;
  restore)
    b="$(ls -1t "${SITE}"/backup/keycloak-sts-*.yaml 2>/dev/null | head -1 || true)"
    [ -n "$b" ] || die "no backup in ${SITE}/backup"
    step "restore ${NS}/${STS} from $b"
    run kubectl -n "$NS" replace -f "$b"
    run kubectl -n "$NS" rollout status sts/"$STS" --timeout=10m
    run kubectl -n "$NS" delete configmap "$CM" --ignore-not-found
    exit 0 ;;
esac

step "current Keycloak"
need_file "$JAR"
echo "${JAR_SHA}  ${JAR}" | sha256sum -c --quiet - || die "$JAR: checksum differs from 05-sources.sh"
ok "jar checksum"
kubectl -n "$NS" get sts "$STS" -o jsonpath='image {.spec.template.spec.containers[0].image}{"\n"}command {.spec.template.spec.containers[0].command}{"\n"}args {.spec.template.spec.containers[0].args}{"\n"}'
log "running process:"; pod_cmdline | sed 's/^/  /'
if pod_cmdline | grep -q -- '--optimized'; then
  die "Keycloak runs with --optimized: a new provider needs a kc.sh build first. Stop here and decide (custom build step) before patching."
fi
ok "no --optimized: Keycloak rebuilds with the new provider at start"
kubectl -n "$NS" get sts "$STS" -o json | jq -e --arg cm "$CM" '[.spec.template.spec.volumes[]?|select(.configMap.name==$cm)]|length>0' >/dev/null \
  && { ok "already patched"; check; exit 0; }
if kubectl get networkpolicy -n "$NS" -o name 2>/dev/null | grep -q .; then
  warn "network policies in $NS: allow egress to infrastructure port 4222"
fi
kubectl -n infrastructure get svc nats >/dev/null 2>&1 || warn "no Service infrastructure/nats yet: run phase 20 first"

DIR="$(providers_dir)"
C="$(container_name)"
PATCH="$(jq -nc --arg c "$C" --arg cm "$CM" --arg dir "$DIR" --arg url "$NATS_URL" '
  {spec:{template:{spec:{
    volumes:[{name:$cm, configMap:{name:$cm}}],
    containers:[{name:$c,
      volumeMounts:[{name:$cm, mountPath:($dir+"/xfsc-keycloak-nats-listener.jar"), subPath:"xfsc-keycloak-nats-listener.jar", readOnly:true}],
      env:[{name:"NATS_URL", value:$url}]}]}}}}')"
log "providers dir ${DIR}, NATS_URL ${NATS_URL}"
log "patch: ${PATCH}"

if [ "$APPLY" != 1 ]; then log "dry run: rerun with --apply"; exit 0; fi

step "apply"
b="${SITE}/backup/keycloak-sts-$(stamp).yaml"
kubectl -n "$NS" get sts "$STS" -o json \
  | jq 'del(.metadata.resourceVersion,.metadata.uid,.metadata.creationTimestamp,.metadata.generation,.metadata.managedFields,.status)' > "$b"
chmod 600 "$b"; ok "backup $b"
# server-side: a client-side apply would copy the jar into an annotation (> 256 KiB limit)
kubectl -n "$NS" create configmap "$CM" --from-file="$JAR" --dry-run=client -o yaml | kubectl apply --server-side --field-manager=facis-deploy -f -
run kubectl -n "$NS" patch sts "$STS" --type=strategic -p "$PATCH"
kubectl -n "$NS" rollout status sts/"$STS" --timeout=10m \
  || die "rollout failed: 22-keycloak-nats.sh restore --apply"
sleep 15
check
