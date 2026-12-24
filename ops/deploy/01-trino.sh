#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 01-trino.sh: phase 1. Reduces Trino's memory so the rest fits, then checks
# that Trino still answers queries.
#
#   01-trino.sh                 show the change (live values vs target)
#   01-trino.sh --apply         back up the TrinoCluster, patch it, wait, check
#   01-trino.sh check           only the check (read-only)
#
#   01-trino.sh restore --apply put the original sizing back
#
# The sizing is a merge patch of the TrinoCluster: TRINO_SIZING_PATCH, default
# manifests/trino-sizing-small.json (coordinator 6 GiB, query memory 3 GB; two workers of
# 8 GiB, 3 GB per node), restore TRINO_SIZING_RESTORE (manifests/trino-sizing-original.json:
# 12 GiB + 2 x 20 GiB). Keep two workers: with one, the dashboard times out during the hourly
# gold job. Trino restarts: a few minutes without queries.
#
# The coordinator and the worker keep their init containers and volumes (the
# CA import): the patch only replaces the `containers` list of podOverrides,
# whose only entry is the trino container's resources.
. "$(dirname "$0")/lib.sh"
load_config
require_context

mode="change"
case "${1:-}" in check|restore) mode="$1" ;; esac
cr=(-n "${TRINO_NAMESPACE}" trinocluster "${TRINO_CLUSTER}")

show() {
  kubectl get "${cr[@]}" -o json | jq -r '
    "coordinator: queryMaxMemory=\(.spec.coordinators.config.queryMaxMemory) heap-limit=\(.spec.coordinators.config.resources.memory.limit) pod=\(.spec.coordinators.roleGroups.default.podOverrides.spec.containers // [] | map(select(.name=="trino"))[0].resources // {} | tojson)",
    "workers:     replicas=\(.spec.workers.roleGroups.default.replicas) queryMaxMemoryPerNode=\(.spec.workers.config.queryMaxMemoryPerNode) heap-limit=\(.spec.workers.config.resources.memory.limit) pod=\(.spec.workers.roleGroups.default.podOverrides.spec.containers // [] | map(select(.name=="trino"))[0].resources // {} | tojson)"'
}

# check: pods ready, then queries through the coordinator's REST API.
check() {
  step "Trino check"
  kubectl -n "${TRINO_NAMESPACE}" get pods -l app.kubernetes.io/name=trino \
    -o custom-columns=POD:.metadata.name,READY:.status.containerStatuses[*].ready,MEM:.spec.containers[0].resources.limits.memory --no-headers
  # while Trino still accepts passwords (46-trino-login.sh); a user with read access only
  need_file "${SITE}/secrets/trino-password"
  local pf_log port=18443 netrc pid
  pf_log="$(mktemp)"; netrc="$(mktemp)"; chmod 600 "${netrc}"
  printf 'machine localhost login %s password %s\n' "${TRINO_USER}" "$(cat "${SITE}/secrets/trino-password")" > "${netrc}"
  kubectl -n "${TRINO_NAMESPACE}" port-forward "svc/${TRINO_CLUSTER}-coordinator" "${port}:8443" > "${pf_log}" 2>&1 &
  pid=$!
  for _ in $(seq 1 20); do grep -q Forwarding "${pf_log}" && break; sleep 1; done
  # The coordinator's certificate is issued by the Stackable secret operator's
  # own CA, so it is not checked here (-k): this is a local port-forward.
  local base="https://localhost:${port}" rc=0
  log "info: $(curl -ksS "${base}/v1/info" | jq -c '{nodeVersion: .nodeVersion.version, starting}')"
  trino_query "${base}" "${netrc}" "SELECT count(*) AS active_nodes FROM system.runtime.nodes WHERE state = 'active'" || rc=1
  trino_query "${base}" "${netrc}" "${TRINO_CHECK_QUERY}" || rc=1
  kill "${pid}" 2>/dev/null || true
  rm -f "${netrc}" "${pf_log}"
  [ "${rc}" = 0 ] || die "Trino does not answer the check query: restore with '01-trino.sh restore --apply'"
}

# trino_query BASE NETRC SQL: runs SQL, follows nextUri, prints rows or the error.
trino_query() {
  local base="$1" netrc="$2" sql="$3" resp next rows="[]"
  resp="$(curl -ksS --netrc-file "${netrc}" -H "X-Trino-User: ${TRINO_USER}" -X POST --data "${sql}" "${base}/v1/statement")"
  while :; do
    rows="$(jq -c --argjson acc "${rows}" '$acc + (.data // [])' <<<"${resp}")"
    if jq -e '.error' <<<"${resp}" >/dev/null; then
      warn "query failed: ${sql}: $(jq -r '.error.message' <<<"${resp}")"; return 1
    fi
    next="$(jq -r '.nextUri // empty' <<<"${resp}")"
    [ -n "${next}" ] || break
    next="${next#*://}"; next="${base}/${next#*/}"   # same path, through the port-forward
    resp="$(curl -ksS --netrc-file "${netrc}" -H "X-Trino-User: ${TRINO_USER}" "${next}")"
  done
  ok "query: ${sql}"
  jq -r '.[] | map(tostring) | join(" | ")' <<<"${rows}" | head -20
}

case "${mode}" in
  check)
    check
    exit 0 ;;
  restore)
    patch="${TRINO_SIZING_RESTORE:-${KIT_DIR}/manifests/trino-sizing-original.json}" ;;
  change)
    patch="${TRINO_SIZING_PATCH:-${KIT_DIR}/manifests/trino-sizing-small.json}" ;;
esac

step "live values"
show
step "patch ${patch##*/}"
jq -c . "${patch}"

if [ "${APPLY}" != "1" ]; then
  log; log "nothing changed (add --apply)"
  exit 0
fi

backup="${SITE}/backup/trinocluster-$(stamp).yaml"
kubectl get "${cr[@]}" -o yaml > "${backup}"
ok "backup ${backup}"
run kubectl patch "${cr[@]}" --type=merge --patch-file="${patch}"
# With a single worker each writer sees every partition, and the gold
# materializer needs up to ~160 (Iceberg's default limit is 100). Raised on the catalog
# for both shapes; Trino only reads catalogs at start, hence the restart below.
for c in $(kubectl -n "${TRINO_NAMESPACE}" get trinocatalog -o json | jq -r '.items[] | select(.spec.connector.iceberg) | .metadata.name'); do
  kubectl -n "${TRINO_NAMESPACE}" get trinocatalog "${c}" -o yaml > "${SITE}/backup/trinocatalog-${c}-$(stamp).yaml"
  run kubectl -n "${TRINO_NAMESPACE}" patch trinocatalog "${c}" --type=merge \
    -p '{"spec":{"configOverrides":{"iceberg.max-partitions-per-writer":"500"}}}'
done
run kubectl -n "${TRINO_NAMESPACE}" rollout restart sts -l "app.kubernetes.io/instance=${TRINO_CLUSTER}"
step "values after the patch"
show

step "rollout"
# The operator rolls the StatefulSets; give it time to see the change.
sleep 20
for sts in $(kubectl -n "${TRINO_NAMESPACE}" get sts -l "app.kubernetes.io/instance=${TRINO_CLUSTER}" -o name); do
  kubectl -n "${TRINO_NAMESPACE}" rollout status "${sts}" --timeout=15m
done
check
