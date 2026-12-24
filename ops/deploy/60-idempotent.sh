#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 60-idempotent.sh: the installation equals this repository, and running it again changes nothing
# (TC-ORC-001; docs/deployment-overview.md, "Proving an installation equals the repository").
#
#   60-idempotent.sh repo --apply      reads only: the checkout is clean, at a named commit; then every install
#                                      step with DIFF=1 --apply, which compares each Helm release with the
#                                      cluster (lib.sh run) and changes nothing. Passes when no step reports
#                                      a change. Result: ${SITE}/out/acceptance/idempotent-repo.{json,log}
#   60-idempotent.sh --apply           connector A installed twice (34-connectors.sh a), no keyboard: the second
#                                      run changes no object, flow, pod or volume. About 5 minutes; connector A
#                                      restarts only if the first run finds something to change.
#   60-idempotent.sh wstack --apply    the same for the W-Stack (20-wstack.sh ocm, tenants) and PCM Cloud (23-pcm.sh),
#                                      about 30 minutes. Compared: every object of their Helm releases (Secrets
#                                      by digest), every pod of the W-Stack and ${TENANT} namespaces.
# DIFF mode compares what Helm installs; objects a step applies with kubectl are covered by the two-run modes.

. "$(dirname "$0")/lib.sh"
load_config
require_context
# namespaces of the reference installation, unless site.env names others
: "${ORCE_NAMESPACE:=orce}" "${GUARD_NAMESPACE:=guard}" "${LOGS_NAMESPACE:=logging}" "${OPENBAO_NAMESPACE:=security}"
export WSTACK_NAMESPACE WALLET_REALM
[ "${APPLY}" = 1 ] || { log "dry run: rerun with --apply"; exit 0; }
OUT="${SITE}/out/acceptance"; install -d -m 700 "${OUT}"; tmp="$(mktemp -d)"; : > "${tmp}/r"; REL=facis-dsp-connector; D="${REL}-orce"
TARGET=connector; for a in "$@"; do case "$a" in wstack|repo) TARGET="$a" ;; esac; done
rec() { local o=false; if [ "$1" = 1 ]; then o=true; ok "$2  [$3]"; else log "FAIL  $2  [$3]"; fi; jq -cn --argjson o "${o}" --arg w "$2" --arg d "$3" '{ok:$o,what:$w,detail:$d}' >> "${tmp}/r"; }
snap() {   # the objects of the release without what every write changes; the flows that run; the pod; no secret value, only digests
  { kubectl -n "${ORCE_NAMESPACE}" get deploy,sts,svc,cm,secret,ingress,networkpolicy,serviceaccount,pvc -o json | jq -cS --arg r "${REL}" '.items[] | select(.metadata.annotations["meta.helm.sh/release-name"] == $r) | [.kind, .metadata.name, .metadata.generation, (.spec // null), (.data // null), (.binaryData // null)]' \
      | while read -r l; do printf '%s %s\n' "$(jq -r '.[0] + "/" + .[1] + " gen=" + (.[2] | tostring)' <<<"$l")" "$(sha256sum <<<"$l" | cut -c1-16)"; done
    echo "flows $(kubectl -n "${ORCE_NAMESPACE}" exec "deploy/${D}" -c orce -- cat /data/flows.json | jq -cS 'sort_by(.id)' | sha256sum | cut -c1-16)"
    echo "pod $(kubectl -n "${ORCE_NAMESPACE}" get pods -l app.kubernetes.io/instance=${REL},app.kubernetes.io/component=dsp-orce -o json | jq -r '[.items[] | select(.status.phase == "Running") | .metadata.uid + " restarts=" + ([.status.containerStatuses[].restartCount] | add | tostring)] | join(" ")')"
    kubectl -n "${ORCE_NAMESPACE}" get pvc -o json | jq -r --arg r "${REL}" '.items[] | select(.metadata.name | startswith($r)) | "volume " + .metadata.name + " " + .metadata.uid'; } | sort > "$1"
}
if [ "${TARGET}" = repo ]; then
  RES="${OUT}/idempotent-repo"; : > "${RES}-diff.log"
  dirty="$(git -C "${REPO}" status --porcelain --untracked-files=normal | grep -vE '^\?\? ops/deploy/(site|services)\.env$' | head -5 | tr '\n' ';' || true)"
  rec "$([ -z "${dirty}" ] && echo 1 || echo 0)" "the checkout is clean" "${dirty:-commit $(git -C "${REPO}" rev-parse --short=12 HEAD)}"
  # the install steps whose Helm releases are compared, in the order of the overview
  INSTALL=("10-prereqs.sh" "62-openbao.sh zones" "20-wstack.sh security" "20-wstack.sh infra" "20-wstack.sh envoy" "20-wstack.sh certmanager"
    "20-wstack.sh ocm" "20-wstack.sh tenants" "23-pcm.sh" "30-guard.sh install" "33-credential-admin.sh" "34-connectors.sh both"
    "35-orce.sh orce" "41-logs.sh")
  for s in "${INSTALL[@]}"; do read -r f arg <<<"$s"
    if [ ! -x "${KIT_DIR}/${f}" ]; then rec 0 "${s}: no change" "not in ops/deploy yet"; continue; fi
    rc=0; out="$(DIFF=1 "${KIT_DIR}/${f}" ${arg} --apply </dev/null 2>&1)" || rc=$?
    { echo "== ${s} (exit ${rc})"; grep -E '^~ diff|^  (changed|helm):|^    ' <<<"${out}" || true; } >> "${RES}-diff.log"
    n="$(grep -c '^  changed: ' <<<"${out}" || true)"; c="$(grep -c '^~ diff ' <<<"${out}" || true)"
    rec "$([ "${rc}" = 0 ] && [ "${n}" = 0 ] && [ "${c}" -gt 0 ] && echo 1 || echo 0)" "${s}: no change" "${c} releases compared, ${n} objects changed, exit ${rc}"
  done
  jq -s '{test:"idempotent-repo",at:(now|todate),passed:all(.[];.ok),results:.}' "${tmp}/r" > "${RES}.json"
  jq -r '.results[] | (if .ok then "ok    " else "FAIL  " end) + .what + "  [" + .detail + "]"' "${RES}.json" > "${RES}.log"; cat "${RES}.log"
  log "objects that differ: ${RES}-diff.log (Secrets by name only)"; jq -e .passed "${RES}.json" >/dev/null
  exit
fi
if [ "${TARGET}" = wstack ]; then
  NSS="${WSTACK_NAMESPACE} ${TENANT}"; RES="${OUT}/idempotent-wstack"
  wsnap() {   # every object of a Helm release in the two namespaces, without what every write changes; the pods
    { local ns; for ns in ${NSS}; do
        kubectl -n "${ns}" get deploy,sts,svc,cm,secret,ingress,networkpolicy,serviceaccount,pvc,cronjob,role,rolebinding,externalsecret,secretstore -o json \
          | jq -cS '.items[] | select(.metadata.annotations["meta.helm.sh/release-name"] != null) | [.kind, .metadata.namespace, .metadata.name, .metadata.generation, (.spec // null), (.data // null)]' \
          | while read -r l; do printf '%s %s\n' "$(jq -r '.[0] + "/" + .[1] + "/" + .[2] + " gen=" + (.[3] | tostring)' <<<"$l")" "$(sha256sum <<<"$l" | cut -c1-16)"; done
        kubectl -n "${ns}" get pods -o json | jq -r '.items[] | select(.status.phase == "Running") | "pod " + .metadata.namespace + "/" + .metadata.name + " " + .metadata.uid + " restarts=" + ([.status.containerStatuses[].restartCount] | add | tostring)'
      done; } | sort > "$1"
  }
  for i in 1 2; do step "run ${i}"; t0=${SECONDS}; rc=0
    { "${KIT_DIR}/20-wstack.sh" ocm --apply && "${KIT_DIR}/20-wstack.sh" tenants --apply && "${KIT_DIR}/23-pcm.sh" --apply; } </dev/null > "${RES}-run${i}.log" 2>&1 || rc=$?
    rec "$([ "${rc}" = 0 ] && echo 1 || echo 0)" "run ${i} ends well, without a question" "$((SECONDS - t0)) s, exit ${rc}"; wsnap "${tmp}/s${i}"; done
  n="$(grep -vc '^pod ' "${tmp}/s1")"; p="$(grep -c '^pod ' "${tmp}/s1")"; df="$(diff "${tmp}/s1" "${tmp}/s2" | grep '^[<>]' | cut -c1-140 | tr '\n' ';' || true)"
  rec "$([ "$n" -ge 20 ] && [ -z "${df}" ] && echo 1 || echo 0)" "the second run changes nothing: objects, pods" "${n} objects, ${p} pods compared${df:+; changed: ${df}}"
  for u in "https://${TENANT_HOST}/.well-known/did.json" "https://${WALLET_HOST}/"; do
    code="$(curl -sS --max-time 20 -o /dev/null -w '%{http_code}' "$u" || true)"; rec "$([[ "${code}" =~ ^(200|30[278])$ ]] && echo 1 || echo 0)" "answers afterwards: ${u}" "HTTP ${code}"; done
  jq -s '{test:"idempotent-wstack",at:(now|todate),passed:all(.[];.ok),results:.}' "${tmp}/r" > "${RES}.json"
  jq -r '.results[] | (if .ok then "ok    " else "FAIL  " end) + .what + "  [" + .detail + "]"' "${RES}.json" > "${RES}.log"; cat "${RES}.log"; jq -e .passed "${RES}.json" >/dev/null
  exit
fi
for i in 1 2; do step "run ${i}"; t0=${SECONDS}; rc=0; "${KIT_DIR}/34-connectors.sh" a --apply </dev/null > "${OUT}/idempotent-run${i}.log" 2>&1 || rc=$?
  kubectl -n "${ORCE_NAMESPACE}" rollout status "deploy/${D}" --timeout=300s >/dev/null || rc=1; rec "$([ "${rc}" = 0 ] && echo 1 || echo 0)" "run ${i} ends well, without a question" "$((SECONDS - t0)) s, exit ${rc}"; snap "${tmp}/s${i}"; done
n="$(grep -vcE '^(flows|pod|volume) ' "${tmp}/s1")"; df="$(diff "${tmp}/s1" "${tmp}/s2" | grep '^[<>]' | cut -c1-120 | tr '\n' ';' || true)"
rec "$([ "$n" -ge 5 ] && grep -q '^flows [0-9a-f]' "${tmp}/s1" && [ -z "${df}" ] && echo 1 || echo 0)" "the second run changes nothing: objects, running flows, pod, volumes" "${n} objects compared${df:+; changed: ${df}}"
code="$(curl -sS --max-time 20 -o /dev/null -w '%{http_code}' "https://${FAP_HOST}/api/v1/dsp/health" || true)"; rec "$([ "${code}" = 200 ] && echo 1 || echo 0)" "the connector answers afterwards" "HTTP ${code}"
jq -s '{test:"idempotent",at:(now|todate),passed:all(.[];.ok),results:.}' "${tmp}/r" > "${OUT}/idempotent.json"; jq -r '.results[] | (if .ok then "ok    " else "FAIL  " end) + .what + "  [" + .detail + "]"' "${OUT}/idempotent.json" > "${OUT}/idempotent.log"; jq -e .passed "${OUT}/idempotent.json" >/dev/null
