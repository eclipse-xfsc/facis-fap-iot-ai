#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 58-load.sh: NFR-ICAM-02: 95 % of the presentation verifications in 500 ms or less, 50 at a time (perf/k6/vp-verify.js).
# LOADS the shared verifier for a minute: wallet logins are slower meanwhile; nothing else at the same time.
# k6 runs as a pod next to the verifier, so that the internet link is not measured. Its throw-away key and
# credential come from a temporary Secret; pod, Secret and script are removed and the credential is revoked at the end.
#
#   58-load.sh --apply     PERF_VUS=50 PERF_DURATION=60s by default; result: ${SITE}/out/acceptance/load.{json,log}

. "$(dirname "$0")/lib.sh"
load_config
require_context
# namespaces of the reference installation, unless site.env names others
: "${ORCE_NAMESPACE:=orce}" "${GUARD_NAMESPACE:=guard}" "${LOGS_NAMESPACE:=logging}" "${OPENBAO_NAMESPACE:=security}"
export WSTACK_NAMESPACE WALLET_REALM
[ "${APPLY}" = 1 ] || { log "dry run: rerun with --apply"; exit 0; }
NS="${WSTACK_NAMESPACE}"; N=acceptance-k6; OUT="${SITE}/out/acceptance"; install -d -m 700 "${OUT}"; tmp="$(mktemp -d)"; VUS="${PERF_VUS:-50}"; DUR="${PERF_DURATION:-60s}"
F="${OUT}/load"; { [ "${VUS}" = 50 ] && [ "${DUR}" = 60s ]; } || F="${OUT}/load-other-${VUS}"   # a smaller run never counts as the criterion's
K6=docker.io/grafana/k6:2.4.0@sha256:d41bb79cd8de5a7ad619b53570e3712633e8bff0937010a5c6c57a4747e7a276
kubectl -n "${ORCE_NAMESPACE}" port-forward svc/facis-dsp-connector-orce 18896:1880 >/dev/null 2>&1 & p1=$!
kubectl -n "${NS}" port-forward "svc/issuer-${ORG_A_TENANT}" 18897:8080 >/dev/null 2>&1 & p2=$!
bearer() { printf 'Authorization: Bearer %s\n' "$(tr -d '\r\n' < "$1")"; }
cleanup() {
  local rc=$?; trap - EXIT
  kubectl -n "${NS}" delete pod,secret,configmap -l app=${N} --ignore-not-found --wait=false >/dev/null || warn "delete the objects with label app=${N} in ${NS} by hand"
  if [ -s "${tmp}/w.json" ]; then
    jq -r '.credentials[-1].credential | split("~")[0] | split(".")[1] | gsub("-";"+") | gsub("_";"/") | . + ("=" * ((4 - length % 4) % 4)) | @base64d | fromjson | .status.status_list | {statusListUri: .uri, index: .idx}' "${tmp}/w.json" \
      | curl -sS --max-time 30 -o /dev/null -w '      credential revoked: HTTP %{http_code}\n' -H @<(bearer "${SITE}/secrets/dsp-a-admin-token") -H 'content-type: application/json' --data @- http://127.0.0.1:18896/iam/admin/credentials/revoke || true
    : > "${tmp}/w.json"; : > "${tmp}/key"; : > "${tmp}/cred"
  fi
  kill "${p1}" "${p2}" 2>/dev/null || true; exit "${rc}"
}
trap cleanup EXIT
for p in 18896 18897; do for _ in $(seq 1 40); do curl -s -o /dev/null "http://127.0.0.1:${p}/" && break; sleep 0.25; done; done
offer="$(jq -n --arg o "did:web:${ORG_A_HOST}" '{roles:["data_analyst"],claims:{name:"Acceptance load",email:"load@example.org",org_did:$o,roles:["data_analyst"],purposes:["analytics"]}}' \
  | curl -sS --max-time 60 -H @<(bearer "${SITE}/secrets/issuer-api-token-${ORG_A_TENANT}") -H 'content-type: application/json' --data @- http://127.0.0.1:18897/offers | jq -r '.offer // empty')"
[ -n "${offer}" ] || die "no offer from the issuer"
WALLET_FILE="${tmp}/w.json" node "${FAP_DIR}/services/guard/local/test-wallet.js" receive "${offer}" >/dev/null
(umask 077; jq -c .key "${tmp}/w.json" | tr -d '\n' > "${tmp}/key"; jq -r '.credentials[-1].credential' "${tmp}/w.json" | tr -d '\n' > "${tmp}/cred")
kubectl -n "${NS}" create secret generic ${N} --from-file=PERF_VP_HOLDER_JWK="${tmp}/key" --from-file=PERF_VP_CREDENTIAL="${tmp}/cred" >/dev/null; kubectl -n "${NS}" label secret ${N} app=${N} >/dev/null
# the repository's script, and one line more: why a presentation was refused (the answer holds no token)
awk '{print} /const postOk = /{print "    if (!postOk) console.warn(\"refused-post HTTP \" + post.status + \" \" + String(post.body || post.error).slice(0, 160));"}' "${FAP_DIR}/perf/k6/vp-verify.js" > "${tmp}/vp-verify.js"
grep -q refused-post "${tmp}/vp-verify.js" || die "perf/k6/vp-verify.js has changed: line of postOk not found"
kubectl -n "${NS}" create configmap ${N} --from-file=vp-verify.js="${tmp}/vp-verify.js" >/dev/null; kubectl -n "${NS}" label configmap ${N} app=${N} >/dev/null
# CPU seconds of every pod involved, as the nodes count them
cpu() { local x; for x in $(kubectl get nodes -o name); do kubectl get --raw "/api/v1/nodes/${x#node/}/proxy/metrics/resource" 2>/dev/null | sed -nE 's/^pod_cpu_usage_seconds_total\{namespace="([^"]+)",pod="((credential-verification|signer|sd-jwt|status-list|cassandra|nats|storage)[^"]*)"\} ([0-9.e+-]+).*/\1 \2 \4/p'; done | sort; }
restarts() { kubectl -n "${NS}" get pods -o json | jq '[.items[].status.containerStatuses[]?.restartCount] | add'; }
r0="$(restarts)"
jq -n --arg n ${N} --arg i "${K6}" --arg t "${TENANT}" --arg v "${VUS}" --arg d "${DUR}" '{apiVersion:"v1",kind:"Pod",metadata:{name:$n,labels:{app:$n}},spec:{restartPolicy:"Never",automountServiceAccountToken:false,securityContext:{runAsNonRoot:true,runAsUser:12345,seccompProfile:{type:"RuntimeDefault"}},
  containers:[{name:"k6",image:$i,args:["run","--no-usage-report","--summary-trend-stats","avg,med,p(90),p(95),p(99),max","/t/vp-verify.js"],envFrom:[{secretRef:{name:$n}}],env:([{VERIFIER_BASE_URL:"http://credential-verification-service:8080",VERIFIER_TENANT:$t,VERIFIER_GROUP:"default",PERF_PERMISSION_SET:"facis-login",PERF_VUS:$v,PERF_DURATION:$d}|to_entries[]|{name:.key,value:.value}]),
  securityContext:{allowPrivilegeEscalation:false,capabilities:{drop:["ALL"]}},resources:{requests:{cpu:"500m",memory:"256Mi"},limits:{cpu:"2",memory:"1Gi"}},volumeMounts:[{name:"t",mountPath:"/t"}]}],volumes:[{name:"t",configMap:{name:$n}}]}}' | kubectl -n "${NS}" apply -f - >/dev/null
cpu > "${tmp}/c0"; t0=${SECONDS}; step "${VUS} at a time for ${DUR}"
for _ in $(seq 1 200); do ph="$(kubectl -n "${NS}" get pod ${N} -o jsonpath='{.status.phase}')"; case "${ph}" in Succeeded|Failed) break ;; esac; sleep 3; done
cpu > "${tmp}/c1"; dt=$((SECONDS - t0)); kubectl -n "${NS}" logs ${N} | tee "${F}-k6.log" | grep -vE '^running|^default|^\s*$|refused-post' | tail -60
code="$(kubectl -n "${NS}" get pod ${N} -o jsonpath='{.status.containerStatuses[0].state.terminated.exitCode}')"; r1="$(restarts)"
{ echo "refused presentations:"; { grep -oE 'refused-post HTTP .*' "${F}-k6.log" || echo none; } | cut -c1-200 | sort | uniq -c | sort -rn | head -6; echo "CPU cores used on average over ${dt} s (start and end of the pod included):"
  join -j 1 <(awk '{print $1 "/" $2, $3}' "${tmp}/c0") <(awk '{print $1 "/" $2, $3}' "${tmp}/c1") | awk -v d="${dt}" '{printf "  %6.2f  %s\n", ($3 - $2) / d, $1}' | sort -rn | head -24; } | tee "${F}-cpu.txt"
p95="$(grep -E 'vp_verify_ms' "${F}-k6.log" | grep -oE 'p\(95\)=[^ ]+' | head -1 || true)"
jq -n --argjson c "${code:-99}" --arg p "${p95}" --arg v "${VUS}" --arg d "${DUR}" --argjson r "$((r1 - r0))" '{test:"load",at:(now|todate),passed:($c==0 and $p!=""),results:[{ok:($c==0 and $p!=""),what:"(S) presentation verification: p95 at most 500 ms, over 99 % verified",detail:"\($v) at a time, \($d), \($p), k6 exit \($c), container restarts \($r)"}]}' | tee "${F}.json" | jq -r '.results[] | (if .ok then "ok    " else "FAIL  " end) + .what + "  [" + .detail + "]"' | tee "${F}.log"
jq -e .passed "${F}.json" >/dev/null
