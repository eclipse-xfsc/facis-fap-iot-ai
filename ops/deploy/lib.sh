#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# lib.sh: shared helpers of the deployment steps (ops/deploy). Sourced, not run.
#
# Every step:
#   - loads ${FACIS_SITE}/site.env: the site's configuration (hosts, namespaces, versions,
#     names of secret files), kept outside this repository (example: site.env.example);
#   - deploys the artefacts of the checkout it belongs to (REPO), never another tree;
#   - refuses to run unless kubectl's current context is ${KUBE_CONTEXT};
#   - only prints what it would change, unless called with --apply;
#   - never puts a secret value on a command line: secrets are files under
#     ${FACIS_SITE}/secrets (mode 600), passed with --from-file.

set -euo pipefail

KIT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "${KIT_DIR}/../.." && pwd)"
FAP_DIR="${REPO}"
SITE="${FACIS_SITE:?set FACIS_SITE to the directory of the site configuration (site.env, secrets/)}"
APPLY=0
for arg in "$@"; do
  case "${arg}" in
    --apply) APPLY=1 ;;
  esac
done
# DIFF=1 with --apply compares only: run() shows what its helm or kubectl apply would change,
# and every other change of the step (Secrets, OpenBao, patches) is skipped, as without --apply
DIFFING=0
if [ "${APPLY}" = 1 ] && [ "${DIFF:-0}" = 1 ]; then DIFFING=1; APPLY=0; fi

log()  { printf '%s\n' "$*"; }
step() { printf '\n== %s\n' "$*"; }
ok()   { printf 'ok    %s\n' "$*"; }
warn() { printf 'WARN  %s\n' "$*" >&2; }
die()  { printf 'ERROR %s\n' "$*" >&2; exit 1; }

load_config() {
  [ -f "${SITE}/site.env" ] || die "no ${SITE}/site.env: copy ${KIT_DIR}/site.env.example there and fill it in"
  # exported: render (envsubst) and the steps' helper programs read them from the environment
  set -a
  # shellcheck disable=SC1091
  . "${SITE}/site.env"
  set +a
  # defaults of the reference installation (docs/deployment/overview.md)
  WALLET_REALM="${WALLET_REALM:-facis-wallet}"
  POLICY_ENGINE_URL="${POLICY_ENGINE_URL:-http://guard-facis-guard-policy.guard.svc.cluster.local:8181}"
  WSTACK_NAMESPACE="${WSTACK_NAMESPACE:-ocm-wstack}"
  ORCE_NAMESPACE="${ORCE_NAMESPACE:-orce}"
  GUARD_NAMESPACE="${GUARD_NAMESPACE:-guard}"
  LOGS_NAMESPACE="${LOGS_NAMESPACE:-logging}"
  OPENBAO_NAMESPACE="${OPENBAO_NAMESPACE:-security}"
  export WSTACK_NAMESPACE WALLET_REALM ORCE_NAMESPACE GUARD_NAMESPACE LOGS_NAMESPACE OPENBAO_NAMESPACE
  # namespaces with their own OpenBao store (62-openbao.sh zones)
  STORE_NAMESPACES="${STORE_NAMESPACES:-${GUARD_NAMESPACE} ${ORCE_NAMESPACE} ${CREDENTIAL_ADMIN_NAMESPACE:-credential-admin} ${WSTACK_NAMESPACE}}"
  : "${KUBECONFIG:?set KUBECONFIG in config.env}" "${KUBE_CONTEXT:?set KUBE_CONTEXT in config.env}"
  export KUBECONFIG
  install -d -m 700 "${SITE}" "${SITE}/secrets" "${SITE}/backup" "${SITE}/out"
}

# The current context must be the target. Guards against running a phase on
# the local kind cluster, or on another cluster of the same kubeconfig.
require_context() {
  local current
  current="$(kubectl config current-context 2>/dev/null || true)"
  [ "${current}" = "${KUBE_CONTEXT}" ] \
    || die "current kubectl context is '${current:-none}', expected '${KUBE_CONTEXT}' (KUBECONFIG=${KUBECONFIG})"
  kubectl get --raw /version >/dev/null 2>&1 || die "the API server of ${KUBE_CONTEXT} does not answer"
  ok "context ${KUBE_CONTEXT}"
}

# run CMD...: prints the command; runs it only with --apply.
# DIFF=1 with --apply: a `helm upgrade --install` is not run but compared with the cluster
# (helm template | kubectl diff, server side): what a run would change, object by object.
# Secrets: names only. Other commands are skipped.
# diff_filter: kubectl diff output reduced to the changed fields; Secret values never shown
diff_filter() {
  awk 'function flush() { if (n != "" && m != "") printf "  changed: %s\n%s", n, m; m = "" }
               /^diff -u/ { flush(); n = $NF; sub(/.*\//, "", n); sec = (n ~ /^v1\.Secret\./); next }
               /^(\+\+\+|---) / || /^ / || /^[+-] *(annotations|labels): *(\{\})?$/ { next }
               /generation:|resourceVersion:|managedFields|Timestamp:|time:|uid:|meta\.helm\.sh\/release-|managed-by: Helm/ { next }
               /^[+-]/ { m = m (sec ? "    (value or key of a Secret)\n" : "    " substr($0, 1, 160) "\n") }
               END { flush() }' | awk '!(/Secret\)/ && seen[$0]++)' | head -80
}

run() {
  if [ "${DIFFING}" = 1 ]; then
    if [ "$1 $2 $3" = "helm upgrade --install" ]; then
      local a=() x skip=0 ns=""
      for x in "${@:4}"; do
        if [ "${skip}" = 1 ]; then skip=0; continue; fi
        case "${x}" in
          --wait|--wait=*|--atomic|--create-namespace|--take-ownership|--install|--force|--reset-then-reuse-values) ;;
          --timeout) skip=1 ;;
          --timeout=*) ;;
          *) a+=("${x}") ;;
        esac
      done
      for ((x = 0; x < ${#a[@]}; x++)); do [ "${a[x]}" = -n ] && ns="${a[x+1]}"; done
      printf '~ diff %s (%s)\n' "${a[0]}" "${ns}"
      # without hooks (Jobs Helm deletes once done), with lookup against the cluster (--dry-run=server:
      # charts that create an object only when it is missing); the release's own annotations and labels,
      # which Helm adds when it installs, are not differences
      { helm template "${a[@]}" --is-upgrade --skip-tests --no-hooks --dry-run=server 2>&1 >&3 | sed 's/^/  helm: /' >&2; } 3>&1 \
        | { kubectl diff --server-side --force-conflicts --field-manager=helm -n "${ns}" -f - 2>&1 || true; } \
        | diff_filter || true
    elif [ "$1" = kubectl ] && [[ " $* " == *" apply "* ]]; then
      # kubectl apply ... becomes kubectl diff ... (server side), objects read from the same input
      local a=() x
      for x in "${@:2}"; do
        case "${x}" in
          apply) a+=(diff) ;;
          --field-manager=*|--force-conflicts|--server-side) ;;
          *) a+=("${x}") ;;
        esac
      done
      printf '~ diff %s\n' "$*"
      { kubectl "${a[@]}" --server-side --force-conflicts --field-manager=facis-deploy 2>&1 || true; } | diff_filter || true
    else
      printf 'skipped (DIFF): %s\n' "$*"
    fi
  elif [ "${APPLY}" = "1" ]; then
    printf '+ %s\n' "$*"
    "$@"
  else
    printf 'would run: %s\n' "$*"
  fi
}

# secret_file NAME: path of a secret file, created with 32 random bytes (hex)
# when missing. Its value is never printed.
secret_file() {
  local f="${SITE}/secrets/$1"
  if [ ! -s "${f}" ]; then
    ( umask 077; openssl rand -hex 32 | tr -d "\n" > "${f}" )   # no newline: --set-file would keep it
    log "created ${f}" >&2
  fi
  printf '%s' "${f}"
}

# need_file PATH: the file must exist and not be empty.
need_file() { [ -s "$1" ] || die "missing $1"; }

# --- secrets from OpenBao (NFR-ICAM-01) ---------------------------------------
# Namespaces with their own OpenBao store (62-openbao.sh zones): mount <ns>/system,
# SecretStore "openbao", writer ServiceAccount <ns>-resource-provisioner. In them,
# apply_secret writes the values to OpenBao and the External Secrets Operator makes
# the Secret; elsewhere it makes a plain Secret.
OPENBAO_ADDR="${OPENBAO_ADDR:-http://openbao.security.svc.cluster.local:8200}"
OPENBAO_IMAGE="${OPENBAO_IMAGE:-quay.io/openbao/openbao:2.5.4}"
has_store() {
  [[ " ${STORE_NAMESPACES} " == *" $1 "* ]] && kubectl -n "$1" get secretstore openbao >/dev/null 2>&1
}

# chart_store NS: a chart in NS takes its Secrets from the store. Also true in a compare
# (DIFF=1), so that it is rendered as installed; store_put then writes nothing.
chart_store() {
  { [ "${APPLY}" = 1 ] || [ "${DIFFING}" = 1 ]; } && has_store "$1"
}

# store_put NS NAME: writes the JSON object read on stdin (string values) to OpenBao,
# key NAME of mount <ns>/system, from a short-lived pod that logs in with the namespace's
# provisioner identity. The values only cross pipes, never a command line or a log.
store_put() {
  local ns="$1" name="$2" pod="bao-writer-$(date +%s)-$$"
  if [ "${DIFFING}" = 1 ]; then
    cat >/dev/null
    log "skipped (DIFF): OpenBao ${ns}/system/${name}"
    return 0
  fi
  local ov; ov="$(jq -cn --arg sa "${ns}-resource-provisioner" \
    '{spec: {serviceAccountName: $sa, automountServiceAccountToken: true,
      securityContext: {runAsNonRoot: true, runAsUser: 100, seccompProfile: {type: "RuntimeDefault"}}}}')"
  kubectl -n "${ns}" run "${pod}" -i --rm --quiet --restart=Never --image="${OPENBAO_IMAGE}" \
    --labels=app.kubernetes.io/name=openbao-writer --overrides="${ov}" \
    --env="BAO_ADDR=${OPENBAO_ADDR}" --env="ROLE=xfsc-${ns}-resource-provisioner" \
    --env="MOUNT=${ns}/system" --env="KEY=${name}" --command -- sh -ec '
      BAO_TOKEN="$(bao write -field=token auth/kubernetes/login role="${ROLE}" \
        jwt=@/var/run/secrets/kubernetes.io/serviceaccount/token)"; export BAO_TOKEN
      bao kv put -mount="${MOUNT}" "${KEY}" - >/dev/null
      echo "stored ${MOUNT}/${KEY}"'
}

# external_secret NS NAME: Secret NAME made by the operator from <ns>/system/NAME (every
# property), owned by the ExternalSecret. A Secret of the same name made before is replaced.
external_secret() {
  local ns="$1" name="$2"
  if kubectl -n "${ns}" get secret "${name}" -o json 2>/dev/null \
      | jq -e 'any(.metadata.ownerReferences[]?; .kind == "ExternalSecret") | not' >/dev/null; then
    kubectl -n "${ns}" delete secret "${name}" --wait=true >/dev/null   # the pods keep the values they read
  fi
  kubectl apply --server-side --field-manager=facis-deploy -f - >/dev/null <<EOF
apiVersion: external-secrets.io/v1
kind: ExternalSecret
metadata:
  name: ${name}
  namespace: ${ns}
  labels: { app.kubernetes.io/managed-by: facis-deploy }
spec:
  refreshInterval: 1h
  secretStoreRef: { kind: SecretStore, name: openbao }
  target: { name: ${name}, creationPolicy: Owner }
  dataFrom: [ { extract: { key: ${name} } } ]
EOF
  kubectl -n "${ns}" annotate externalsecret "${name}" force-sync="$(date +%s)" --overwrite >/dev/null
  kubectl -n "${ns}" wait --for=condition=Ready "externalsecret/${name}" --timeout=60s >/dev/null \
    || die "ExternalSecret ${ns}/${name} is not ready"
  log "Secret ${ns}/${name} from OpenBao ${ns}/system/${name}"
}

# store_rendered NS NAME [DROP_KEYS_JSON]: writes the data of Secret NAME, taken from the
# chart output read on stdin (JSON of `kubectl create --dry-run=client -o json`), to OpenBao.
# DROP_KEYS_JSON lists keys left out (settings the chart then puts in a ConfigMap).
store_rendered() {
  local ns="$1" name="$2" drop="${3:-[]}" json
  json="$(jq -s -c --arg n "$2" --argjson drop "${drop}" '[.[] | if .kind == "List" then .items[] else . end
    | select(.kind == "Secret" and .metadata.name == $n)][0]
    | ((.data // {}) | map_values(@base64d)) + (.stringData // {}) | with_entries(select(.key as $k | $drop | index($k) | not))')"
  [ "${json}" != null ] && [ "${json}" != '{}' ] || die "the chart renders no Secret ${name}"
  store_put "${ns}" "${name}" <<<"${json}"
}

# apply_secret NS NAME KEY=FILE...: creates or updates a Secret from files, without
# the values ever reaching the command line; in a namespace with a store, through OpenBao.
apply_secret() {
  local ns="$1" name="$2"; shift 2
  local args=() kv
  for kv in "$@"; do need_file "${kv#*=}"; args+=(--from-file="${kv}"); done
  if [ "${APPLY}" = "1" ] && has_store "${ns}"; then
    local json='{}' k
    for kv in "$@"; do k="${kv%%=*}"; json="$(jq -c --arg k "$k" --rawfile v "${kv#*=}" '. + {($k): $v}' <<<"${json}")"; done
    store_put "${ns}" "${name}" <<<"${json}"
    external_secret "${ns}" "${name}"
  elif [ "${APPLY}" = "1" ]; then
    # server-side: a client-side apply would copy the values into the last-applied annotation
    kubectl -n "${ns}" create secret generic "${name}" "${args[@]}" --dry-run=client -o yaml \
      | kubectl apply --server-side --force-conflicts --field-manager=facis-deploy -f -
    kubectl -n "${ns}" annotate secret "${name}" kubectl.kubernetes.io/last-applied-configuration- >/dev/null 2>&1 || true
  else
    log "would apply Secret ${ns}/${name} with keys: ${*%%=*}"
  fi
}

# render TEMPLATE OUT: substitutes ${VARS} of config.env in a template.
# Only the variables named in the template are replaced; others stay as is.
render() {
  local tpl="$1" out="$2" vars
  vars="$(grep -oE '\$\{[A-Z_][A-Z0-9_]*\}' "${tpl}" | sort -u | tr '\n' ' ')"
  local v n
  for v in ${vars}; do n="${v:2:-1}"; [ -n "${!n:-}" ] || die "${tpl}: ${n} is not set (site.env)"; export "${n?}"; done
  install -d "$(dirname "${out}")"
  envsubst "${vars}" < "${tpl}" > "${out}"
  if grep -qE '\$\{[A-Z_][A-Z0-9_]*\}' "${out}"; then
    die "${out}: unset variables: $(grep -oE '\$\{[A-Z_][A-Z0-9_]*\}' "${out}" | sort -u | tr '\n' ' ')"
  fi
}

stamp() { date -u +%Y%m%dT%H%M%SZ; }
