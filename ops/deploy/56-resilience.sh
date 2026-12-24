#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 56-resilience.sh: what happens when a dependency is missing. DISRUPTIVE, on the test cluster only, one stage at a time.
#   tampered  TC-DCP-001 d (seconds, nothing is disturbed): a presentation whose claims were changed on the way
#   status    TC-DCP-001 g (about 1 min): connector A cannot reach the federation's status list; organisation B
#             negotiates, asks for the catalogue and for a transfer: refused, with the reason in the
#             audit event; reachable again: accepted. One temporary egress
#             NetworkPolicy on connector A's pod.
#   login     NFR-ICAM-03 (about 4 min): connectors negotiate every 2 s, both ways, while the wallet login path (login
#             page and authorization server of the guard, the W-Stack's verifier, PCM Cloud) is scaled to 0 for
#             90 s. Meanwhile the break-glass administrators log in (docs/icam/break-glass.md).
#             Nobody can log in with a wallet and no service gets a new lakehouse token in that time.
#   restart   (about 4 min) the same negotiations while the policy engine's pods restart one by one, then connector A
#             (one replica: deviations D-2, D-6): the gap is measured, the agreement made before must be there after.
#   watch     WATCH=300: only the negotiations, for whoever restarts or fails over Keycloak meanwhile (never done here)
#   restore   puts back whatever an interrupted run left (also done by every stage, whatever happens)
# DISRUPTIVE: status, login, restart and watch refuse to run unless DISRUPTIVE=yes is set as well as
# --apply (tampered and restore disturb nothing). Never on a cluster other people use.
# Keycloak, databases, OpenBao, the W-Stack's signer, storage and status list are never touched.
# Each negotiation leaves an agreement in the connectors' records (about 200 per stage).
#
#   56-resilience.sh tampered|status|login|restart|watch|restore --apply

. "$(dirname "$0")/lib.sh"
load_config
require_context
# namespaces of the reference installation, unless site.env names others
: "${ORCE_NAMESPACE:=orce}" "${GUARD_NAMESPACE:=guard}" "${LOGS_NAMESPACE:=logging}" "${OPENBAO_NAMESPACE:=security}"
export WSTACK_NAMESPACE WALLET_REALM
STAGE="${1:-}"; case "${STAGE}" in tampered|status|login|restart|watch|restore) ;; *) die "usage: 56-resilience.sh tampered|status|login|restart|watch|restore --apply" ;; esac
[ "${APPLY}" = 1 ] || { log "dry run: rerun with --apply"; exit 0; }
case "${STAGE}" in tampered|restore) ;; *) [ "${DISRUPTIVE:-}" = yes ] || die "${STAGE} disturbs the cluster: rerun with DISRUPTIVE=yes and --apply, on a test cluster only" ;; esac
OUT="${SITE}/out/acceptance"; install -d -m 700 "${OUT}"; SAVED="${OUT}/resilience-replicas"; NP=acceptance-status-list-unreachable
A=facis-dsp-connector-orce; tmp="$(mktemp -d)"; pids=(); probe=
LOGIN_PATH="${GUARD_NAMESPACE}/guard-facis-guard-login ${GUARD_NAMESPACE}/guard-facis-guard-hydra ${WSTACK_NAMESPACE}/credential-verification-service ${TENANT}/account-service ${TENANT}/api-proxy ${TENANT}/web-ui-web-ui-deployment-v2"

restore() {
  kubectl -n "${ORCE_NAMESPACE}" delete networkpolicy "${NP}" --ignore-not-found >/dev/null || warn "delete networkpolicy orce/${NP} by hand"
  [ -s "${SAVED}" ] || return 0
  local d n bad=0
  while read -r d n; do kubectl -n "${d%/*}" scale "deploy/${d#*/}" --replicas="${n}" </dev/null >/dev/null || { warn "scale ${d} back to ${n} by hand"; bad=1; }; done < "${SAVED}"
  while read -r d n; do kubectl -n "${d%/*}" rollout status "deploy/${d#*/}" --timeout=180s </dev/null >/dev/null || { warn "${d} is not ready"; bad=1; }; done < "${SAVED}"
  [ "${bad}" = 1 ] || { : > "${SAVED}"; ok "restored: every deployment has its replicas again"; }
}
finish() { local rc=$?; trap - EXIT; : > "${tmp}/stop"; [ -z "${probe}" ] || wait "${probe}" || true; restore || true; for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done; exit "${rc}"; }
trap finish EXIT; trap 'exit 130' INT TERM
restore   # of an interrupted run
[ "${STAGE}" != restore ] || exit 0

fwd() { kubectl -n "$1" port-forward "svc/$2" "$3:$4" >/dev/null 2>&1 & pids+=($!)
  for _ in $(seq 1 40); do curl -s -o /dev/null "http://127.0.0.1:$3/" && return 0; sleep 0.25; done; die "no port-forward to $2"; }
fwd "${WSTACK_NAMESPACE}" signer 18180 8080; fwd "${WSTACK_NAMESPACE}" storage-service 18181 8080
base() { export FAP_DIR CFG; CFG="$(jq -cn --arg t "$1" --arg d "${tmp}" --arg r "${OUT}/$1.json" --arg vct "https://${TENANT_HOST}/api/schema/FacisParticipantCredential" --argjson more "$2" \
  --arg ah "${ORG_A_HOST}" --arg at "${ORG_A_TENANT}" --arg au "https://${FAP_HOST}" --arg bh "${ORG_B_HOST}" --arg bt "${ORG_B_TENANT}" --arg bu "https://${CONN_B_HOST}" \
  --arg l "https://${LOGIN_HOST}" --arg p "https://${WALLET_HOST}" --arg k "${KC_URL}/realms/${WALLET_REALM}" \
  '{test:$t,vct:$vct,log:($d+"/probe"),marks:($d+"/marks"),stop:($d+"/stop"),result:$r,login:$l,pcm:$p,kc:$k,participants:{a:{did:("did:web:"+$ah),tenant:$at,url:$au},b:{did:("did:web:"+$bh),tenant:$bt,url:$bu}}} + $more')"; }
js() { node "${KIT_DIR}/56-resilience.js" "$@"; }
mark() { echo "$(date +%s%3N) $1" >> "${tmp}/marks"; log "$(date +%T)  $1"; }
begin() { mark before; js probe > "${tmp}/probe.out" 2>&1 & probe=$!; }
end() { : > "${tmp}/stop"; wait "${probe}" || true; probe=; cat "${tmp}/probe.out"; js report | tee -a "${OUT}/${STAGE}.log"; return "${PIPESTATUS[0]}"; }

rec() { if [ "$1" = 1 ]; then ok "$2  [$3]"; else log "FAIL  $2  [$3]"; fi; jq -cn --argjson o "$1" --arg w "$2" --arg d "$3" '{ok: ($o == 1), what: $w, detail: $d}' >> "${tmp}/results"; }
yes() { jq -e "$1" >/dev/null <<<"$2" && echo 1 || echo 0; }
event() { local e=; for _ in $(seq 1 10); do e="$(kubectl -n "${ORCE_NAMESPACE}" logs "deploy/${A}" -c orce --since=3m | grep -F "$1" | grep -oE '\{"event":"iam.verify".*\}' | tail -1 || true)"; [ -z "${e}" ] || break; sleep 1; done; echo "${e:-null}"; }
result() { jq -s --arg t "$1" '{test: $t, at: (now | todate), passed: all(.[]; .ok), results: .}' "${tmp}/results" > "${OUT}/$1.json"; jq -e .passed "${OUT}/$1.json" >/dev/null; }
stage_tampered() {
  base tampered '{}'; : > "${tmp}/results"; local x ev
  while read -r x; do
    if [[ "$(jq -r .what <<<"$x")" == unchanged* ]]; then rec "$(yes '.status == 200 and .agreement' "$x")" "the same presentation unchanged: accepted (control)" "HTTP $(jq -r .status <<<"$x")"; continue; fi
    if [ "$(yes .skipped "$x")" = 1 ]; then log "      no disclosure in this credential: $(jq -r .what <<<"$x") not tried"; continue; fi
    rec "$(yes '.status == 401 and (.agreement | not)' "$x")" "$(jq -r .what <<<"$x"): refused, no agreement" "$(jq -r '"HTTP \(.status) \(.code)"' <<<"$x")"
    ev="$(event "$(jq -r .cid <<<"$x")")"; rec "$(yes '.result == "rejected" and .code != null' "${ev}")" "$(jq -r .what <<<"$x"): audit event with this ID" "$(jq -c '{code, correlationId}' <<<"${ev}")"
  done < <(js tampered | jq -c '.[]')
  [ -s "${tmp}/results" ] || die "nothing was tested"; result tampered
}

stage_status() {
  base status '{}'; local R="${tmp}/results"; : > "${R}"
  rec() { if [ "$1" = 1 ]; then ok "$2  [$3]"; else log "FAIL  $2  [$3]"; fi; jq -cn --argjson o "$1" --arg w "$2" --arg d "$3" '{ok: ($o == 1), what: $w, detail: $d}' >> "${R}"; }
  yes() { jq -e "$1" >/dev/null <<<"$2" && echo 1 || echo 0; }
  short() { jq -r '"HTTP \(.status) \(.code) agreement: \(.agreement // "none") cid=\(.cid)"' <<<"$1"; }
  local url r cid pod gw ip seen ev x agr
  url="$(js statuslist b | cut -d' ' -f1)"; [[ "${url}" == https://* ]] || die "no status list address in the credential of organisation B"
  r="$(js one)"; agr="$(jq -r '.agreement // empty' <<<"$r")"; rec "$(yes .ok "$r")" "before: organisation B's presentation is accepted" "$(short "$r")"; [ -n "${agr}" ] || die "no agreement to start with"
  three() { r="$(js three "${agr}")"; }
  each() { jq -c '.[]' <<<"$r"; }
  three; while read -r x; do rec "$(yes .given "$x")" "before: $(jq -r .what <<<"$x") answered" "$(jq -r '"HTTP \(.status) \(.code) \(.ms) ms"' <<<"$x")"; done < <(each)
  gw="$(kubectl -n infrastructure get pods -l gateway.envoyproxy.io/owning-gateway-name=envoy-gateway -o json | jq -c '[.items[].status.podIP + "/32"]')"
  ip="$(getent ahostsv4 "${TENANT_HOST}" | awk '{print $1; exit}')"; [ -n "${ip}" ] && [ "${gw}" != "[]" ] || die "address of ${TENANT_HOST} or its gateway not found"
  step "connector A cannot reach ${url}"
  jq -n --arg n "${NP}" --arg ip "${ip}/32" --argjson gw "${gw}" '{apiVersion:"networking.k8s.io/v1",kind:"NetworkPolicy",metadata:{name:$n,namespace:"orce",labels:{"negative-test":"outage"}},
    spec:{podSelector:{matchLabels:{"app.kubernetes.io/instance":"facis-dsp-connector","app.kubernetes.io/component":"dsp-orce"}},policyTypes:["Egress"],egress:[
      {to:[{namespaceSelector:{matchExpressions:[{key:"kubernetes.io/metadata.name",operator:"NotIn",values:["infrastructure"]}]}}]},
      {to:[{ipBlock:{cidr:"0.0.0.0/0",except:($gw+[$ip])}}]}]}}' | kubectl apply -f - >/dev/null
  pod="$(kubectl -n "${ORCE_NAMESPACE}" get pods -l app.kubernetes.io/instance=facis-dsp-connector,app.kubernetes.io/component=dsp-orce -o name | head -1)"
  reach() { kubectl -n "${ORCE_NAMESPACE}" exec "${pod}" -c orce -- node -e 'fetch(process.argv[1],{signal:AbortSignal.timeout(4000)}).then((r)=>console.log(r.status),()=>console.log("none"))' "$1" 2>/dev/null || true; }
  for _ in $(seq 1 15); do seen="$(reach "${url}")"; [ "${seen}" != none ] || break; sleep 1; done
  rec "$([ "${seen}" = none ] && echo 1 || echo 0)" "the status list is out of reach for connector A" "answer: ${seen}"
  seen="$(reach "https://${CONN_B_HOST}/api/v1/dsp/health")"; rec "$([ "${seen}" = 200 ] && echo 1 || echo 0)" "and only that: it still reaches connector B" "HTTP ${seen}"
  three; while read -r x; do rec "$(yes '.status >= 400 and .status < 600 and (.given | not) and (.data | not)' "$x")" "status list out of reach: $(jq -r .what <<<"$x") refused, nothing given" "$(jq -r '"HTTP \(.status) \(.code) after \(.ms) ms, cid \(.cid)"' <<<"$x")"
    cid="$(jq -r .cid <<<"$x")"; ev=; for _ in $(seq 1 10); do ev="$(kubectl -n "${ORCE_NAMESPACE}" logs "${pod}" -c orce --since=3m | grep -F "${cid}" | grep -oE '\{"event":"iam.verify".*\}' | tail -1 || true)"; [ -z "${ev}" ] || break; sleep 1; done
    rec "$(yes '.result == "rejected" and .code == "status_unavailable"' "${ev:-null}")" "$(jq -r .what <<<"$x"): the audit event gives the reason and this ID" "$(jq -c '{result, code, correlationId}' <<<"${ev:-null}")"
  done < <(each)
  kubectl -n "${ORCE_NAMESPACE}" delete networkpolicy "${NP}" >/dev/null
  for _ in $(seq 1 15); do r="$(js one)"; [ "$(yes .ok "$r")" = 0 ] || break; sleep 2; done
  rec "$(yes .ok "$r")" "reachable again: accepted" "$(short "$r")"
  three; while read -r x; do rec "$(yes .given "$x")" "reachable again: $(jq -r .what <<<"$x") answered" "HTTP $(jq -r .status <<<"$x")"; done < <(each)
  jq -s '{test: "status", at: (now | todate), passed: all(.[]; .ok), results: .}' "${R}" > "${OUT}/status.json"; jq -e .passed "${OUT}/status.json" >/dev/null
}

# administrators who need no wallet (docs/icam/break-glass.md); passwords from files, tokens never shown
bg() { printf '%s %s  [%s]\n' "$([ "$1" = true ] && echo 'ok   ' || echo 'FAIL ')" "$2" "$3"; jq -cn --argjson o "$1" --arg w "(S) $2" --arg d "$3" '{ok: $o, what: $w, detail: $d}' >> "${tmp}/bg"; }
breakglass() {
  local t code
  t="$(curl -sS --max-time 20 -d grant_type=password -d client_id=admin-cli --data-urlencode "username=${KC_ADMIN_USER}" --data-urlencode "password@${SITE}/secrets/kc-admin-password" "${KC_URL}/realms/master/protocol/openid-connect/token" | jq -r '.access_token // empty' || true)"
  code="$(curl -sS --max-time 20 -o /dev/null -w '%{http_code}' -H @<(printf 'Authorization: Bearer %s\n' "${t}") "${KC_URL}/admin/realms/${WALLET_REALM}" || true)"
  bg "$([ "${code}" = 200 ] && echo true || echo false)" "Keycloak: the administrator of realm master logs in and can manage realm ${WALLET_REALM}" "HTTP ${code}"
  fwd "${ORCE_NAMESPACE}" orce 18885 1880; t=
  for u in /auth/token /orce/auth/token; do [ -n "${t}" ] || t="$(curl -sS --max-time 20 -d client_id=node-red-admin -d grant_type=password -d scope='*' -d username=admin --data-urlencode "password@${SITE}/secrets/orce-editor-password" "http://127.0.0.1:18885${u}" | jq -r '.access_token // empty' 2>/dev/null || true)"; done
  bg "$([ -n "${t}" ] && echo true || echo false)" "ORCE: the administrator logs in to the editor" "$([ -n "${t}" ] && echo 'token given' || echo 'no token')"
}

stage_login() {
  base login '{"up":["before","wallet login path down","path back"],"down":[["wallet login path down","wallet login"],["wallet login path down","PCM Cloud"]]}'
  local d s=(); : > "${OUT}/login.log"; : > "${tmp}/bg"
  for d in ${LOGIN_PATH}; do echo "${d} $(kubectl -n "${d%/*}" get deploy "${d#*/}" -o jsonpath='{.spec.replicas}')"; done > "${tmp}/saved"
  ! grep -qvE ' [1-9][0-9]*$' "${tmp}/saved" || { cat "${tmp}/saved"; die "a deployment of the login path has no replica to start with: nothing changed"; }
  cp "${tmp}/saved" "${SAVED}"
  begin; sleep 40
  mark "going down"; for d in ${LOGIN_PATH}; do kubectl -n "${d%/*}" scale "deploy/${d#*/}" --replicas=0 >/dev/null & s+=($!); done; for d in "${s[@]}"; do wait "$d"; done
  for d in ${LOGIN_PATH}; do for _ in $(seq 1 60); do [ -n "$(kubectl -n "${d%/*}" get deploy "${d#*/}" -o jsonpath='{.status.replicas}')" ] || break; sleep 1; done; done; sleep 3
  mark "wallet login path down"; local t0=${SECONDS} left; breakglass; left=$(( 90 - (SECONDS - t0) )); [ "${left}" -le 0 ] || sleep "${left}"
  mark "coming back"; restore; sleep 5
  mark "path back"; sleep 30
  local rc=0; end || rc=1
  jq --slurpfile b "${tmp}/bg" '.results += $b | .passed = (.results | map(select(has("ok"))) | all(.[]; .ok))' "${OUT}/login.json" > "${tmp}/j" && cat "${tmp}/j" > "${OUT}/login.json"
  jq -e .passed "${OUT}/login.json" >/dev/null || rc=1
  log "then: 53-acceptance.sh acc --apply (a wallet login works again)"; return "${rc}"
}

stage_restart() {
  base restart '{"up":["before","policy engine restarts","after"],"gap":["connector A restarts"]}'; : > "${OUT}/restart.log"
  local r id x; r="$(js one)"; id="$(jq -r .id <<<"$r")"; [ "$(jq -r .ok <<<"$r")" = true ] || die "no agreement to start with: $r"
  begin; sleep 30
  mark "policy engine restarts"; kubectl -n "${GUARD_NAMESPACE}" rollout restart deploy/guard-facis-guard-policy >/dev/null; kubectl -n "${GUARD_NAMESPACE}" rollout status deploy/guard-facis-guard-policy --timeout=180s >/dev/null; sleep 5
  mark "connector A restarts"; kubectl -n "${ORCE_NAMESPACE}" rollout restart "deploy/${A}" >/dev/null; kubectl -n "${ORCE_NAMESPACE}" rollout status "deploy/${A}" --timeout=300s >/dev/null
  for _ in $(seq 1 60); do [ "$(js one | jq -r .ok || true)" != true ] || break; sleep 2; done
  mark after; sleep 30
  local rc=0; end || rc=1
  x="$(js read "${id}")"; if jq -e .final >/dev/null <<<"$x"; then ok "the agreement made before the restart is still there  [${id}]"; else log "FAIL  the agreement made before the restart  [${id} ${x}]"; rc=1; fi
  jq --argjson x "$x" --arg id "${id}" '.results += [{ok: $x.final, what: "the agreement made before the restart is still there", detail: $id}] | .passed = (.passed and $x.final)' "${OUT}/restart.json" > "${tmp}/j" && cat "${tmp}/j" > "${OUT}/restart.json"; return "${rc}"
}

stage_watch() { base watch '{"up":["before"]}'; : > "${OUT}/watch.log"; begin; sleep "${WATCH:-300}"; end; }

step "${STAGE}"; "stage_${STAGE}"
