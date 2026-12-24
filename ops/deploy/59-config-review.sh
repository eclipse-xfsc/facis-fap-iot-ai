#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 59-config-review.sh: the criteria that are read from the cluster. READ ONLY, any time, about 2 minutes:
#   tls      NFR-ICAM-01  every public endpoint takes TLS 1.3 and refuses TLS 1.2
#   secrets  NFR-ICAM-01  secrets come from OpenBao through External Secrets; none is in the logs
#   static   TC-SVC-001 b no known secret in config maps, workloads, environment, images, or the repository
#   policy   TC-AI-003 c  Trino, gateway, AI Insight, connectors ask one policy engine with one bundle
#   identity TC-IAM-001   the participants' DIDs resolve in the Universal Resolver, status entry, key in OpenBao only
# Secret files are used as search patterns only: the output names the place, never the value.
#
#   59-config-review.sh [tls|secrets|static|policy|identity ...]     result: ${SITE}/out/acceptance/config.{json,log}

. "$(dirname "$0")/lib.sh"
load_config
require_context
# namespaces of the reference installation, unless site.env names others
: "${ORCE_NAMESPACE:=orce}" "${GUARD_NAMESPACE:=guard}" "${LOGS_NAMESPACE:=logging}" "${OPENBAO_NAMESPACE:=security}"
export WSTACK_NAMESPACE WALLET_REALM
OUT="${SITE}/out/acceptance"; install -d -m 700 "${OUT}"; tmp="$(mktemp -d)"; : > "${tmp}/r"; trap ': > "${tmp}/pat"' EXIT
NSS="${ORCE_NAMESPACE} ${GUARD_NAMESPACE} ${WSTACK_NAMESPACE} ${TENANT} ${KC_NAMESPACE} credential-admin infrastructure ${OPENBAO_NAMESPACE} ${TRINO_NAMESPACE} ${LOGS_NAMESPACE}"
rec() { local o; if [ "$1" = 1 ]; then o=true; ok "$2  [$3]"; else o=false; log "FAIL  $2  [$3]"; fi; jq -cn --argjson o "${o}" --arg w "$2" --arg d "$3" '{ok:$o,what:$w,detail:$d}' >> "${tmp}/r"; }
bool() { if "$@" >/dev/null 2>&1; then echo 1; else echo 0; fi; }
want() { [ "${#sel[@]}" = 0 ] || printf '%s\n' "${sel[@]}" | grep -qx "$1"; }
sel=(); for a in "$@"; do case "$a" in tls|secrets|static|policy|identity) sel+=("$a") ;; esac; done
# every known secret value of 12 characters or more, one per line
: > "${tmp}/pat"; chmod 600 "${tmp}/pat"; { find "${SITE}/secrets" -type f -exec awk '/BEGIN CERTIFICATE/ {c = 1} !c; /END CERTIFICATE/ {c = 0}' {} + ; } | tr -d '\r' | grep -E '^.{12,}$' | grep -vE '^(https?://|-----|\{|\}|[a-z_]+:)' | sort -u >> "${tmp}/pat" || true
[ "$(wc -l < "${tmp}/pat")" -gt 20 ] || die "too few secrets read from ${SITE}/secrets: the scans would prove nothing"

if want tls; then step "TLS"
  { kubectl get ingress -A -o json | jq -r '.items[].spec.rules[].host // empty'; kubectl get gateway -A -o json 2>/dev/null | jq -r '.items[].spec.listeners[] | select(.protocol == "HTTPS") | .hostname // empty'; } | grep -v '\*' | sort -u | sed 's/$/:443/' > "${tmp}/hosts"
  T="$(kubectl -n "${TRINO_NAMESPACE}" get svc trino-coordinator -o jsonpath='{.status.loadBalancer.ingress[0].ip}')"; echo "${T}:8443" >> "${tmp}/hosts"
  one() { local h="$1" a b; a="$(openssl s_client -connect "$h" -servername "${h%:*}" -tls1_3 </dev/null 2>&1 | grep -c '^New, TLSv1.3' || true)"; b="$(openssl s_client -connect "$h" -servername "${h%:*}" -tls1_2 </dev/null 2>&1 | grep -c '^New, TLSv1.2' || true)"; echo "${h} ${a} ${b}"; }
  while read -r h; do one "$h" & done < "${tmp}/hosts" > "${tmp}/tls"; wait
  bad="$(awk '$2 < 1 || $3 > 0 {printf "%s (1.3: %s, 1.2: %s) ", $1, ($2 ? "yes" : "no"), ($3 ? "accepted" : "refused")}' "${tmp}/tls")"; rec "$([ -z "${bad}" ] && [ -s "${tmp}/tls" ] && echo 1 || echo 0)" "TLS 1.3 accepted and TLS 1.2 refused everywhere" "$(wc -l < "${tmp}/tls") endpoints${bad:+; not: ${bad}}"
fi
if want secrets; then step "secrets"
  bad="$(kubectl get externalsecret -A -o json | jq -r '[.items[] | select([.status.conditions[]? | select(.type == "Ready" and .status == "True")] | length == 0) | .metadata.namespace + "/" + .metadata.name] | join(" ")')"; rec "$([ -z "${bad}" ] && echo 1 || echo 0)" "every ExternalSecret is synchronised" "$(kubectl get externalsecret -A --no-headers | wc -l), not: ${bad:-none}"
  for n in "${ORCE_NAMESPACE}" "${GUARD_NAMESPACE}" "${WSTACK_NAMESPACE}" "${TENANT}" credential-admin "${KC_NAMESPACE}"; do   # those the workloads use, without TLS and Helm's own
    kubectl -n "$n" get deploy,sts,job,cronjob -o json | jq -r --arg n "$n" '[.. | objects | (.secretKeyRef?.name, .secretRef?.name, .secretName?, (.secret? | objects | .name))] | map(select(type == "string")) | unique[] | $n + " " + .'
  done | sort -u > "${tmp}/used"
  kubectl get secret -A -o json | jq -r '.items[] | select(.type != "kubernetes.io/tls" and .type != "helm.sh/release.v1") | .metadata.namespace + " " + .metadata.name + " " + (if any(.metadata.ownerReferences[]?; .kind == "ExternalSecret") then "eso" else "other" end)' | sort -u > "${tmp}/all"
  not="$(awk 'NR == FNR {u[$1 " " $2] = 1; next} (($1 " " $2) in u) && $3 == "other" {printf "%s/%s ", $1, $2}' "${tmp}/used" "${tmp}/all")"; rec "$([ -z "${not}" ] && echo 1 || echo 0)" "the secrets the workloads use are fed by External Secrets from OpenBao" "$(wc -w <<<"${not}") are not: ${not:-none}"
  rec "$([ -z "$(kubectl -n "${OPENBAO_NAMESPACE}" get secret openbao-bootstrap-root --ignore-not-found -o name)" ] && echo 1 || echo 0)" "the first root token of OpenBao is not kept on the cluster" "secret security/openbao-bootstrap-root"
  for n in ${NSS}; do for p in $(kubectl -n "$n" get pods --field-selector=status.phase=Running -o name); do echo "$n $p"; done; done > "${tmp}/pods"
  scan() { local c; c="$(kubectl -n "$1" logs "$2" --all-containers --since=24h --tail=20000 2>/dev/null | grep -cFf "${tmp}/pat" || true)"; [ "${c:-0}" = 0 ] || echo "$1/${2#pod/} (${c} lines)"; }
  i=0; while read -r n p; do scan "$n" "$p" & i=$((i + 1)); [ $((i % 12)) != 0 ] || wait; done < "${tmp}/pods" > "${tmp}/leaks"; wait
  rec "$([ ! -s "${tmp}/leaks" ] && echo 1 || echo 0)" "no known secret in the logs of the last 24 hours" "$(wc -l < "${tmp}/pods") pods, $(wc -l < "${tmp}/pat") values: $(tr '\n' ' ' < "${tmp}/leaks")"
fi
if want static; then step "static secrets"
  # shellcheck disable=SC2086
  for n in ${NSS}; do kubectl -n "$n" get cm,deploy,sts,ds,job,cronjob,pod -o json | jq -c '.items[] | {k: .kind, n: (.metadata.namespace + "/" + .metadata.name), v: (tostring)}'; done > "${tmp}/objects"
  bad="$(grep -Ff "${tmp}/pat" "${tmp}/objects" | jq -r '.k + " " + .n' | sort -u | tr '\n' ' ' || true)"; rec "$([ -z "${bad}" ] && echo 1 || echo 0)" "no known secret in config maps, workloads or their environment" "$(wc -l < "${tmp}/objects") objects: ${bad:-none}"
  env="$(jq -r '.v | fromjson | select(.kind != "ConfigMap") | .kind as $k | (.metadata.namespace + "/" + .metadata.name) as $n | [.. | objects | .env? | arrays | .[] | select((.name | test("(PASSWORD|SECRET|TOKEN|PRIVATE_KEY|APIKEY|API_KEY)$")) and ((.value // "") | length > 0) and ((.value // "") | test("^(/|https?:|\\$\\()") | not)) | .name] | unique[] | $k + " " + $n + " " + .' "${tmp}/objects" | grep -v '^Pod ' | sort -u | tr '\n' ';')"; rec "$([ -z "${env}" ] && echo 1 || echo 0)" "no credential written as a plain environment value" "${env:-none}"
  jq -r '.v | fromjson | [.. | objects | .image? | strings] | .[]' "${tmp}/objects" | sort -u > "${tmp}/images"
  img() { local c; c="$(timeout 40 skopeo inspect --config --no-tags "docker://$1" 2>/dev/null)" || { echo "unread $1"; return; }; if grep -qFf "${tmp}/pat" <<<"$c" || jq -e '[.config.Env[]? | select(test("(PASSWORD|SECRET|TOKEN|PRIVATE_KEY|API_KEY)=.{6,}"))] | length > 0' >/dev/null <<<"$c"; then echo "bad $1"; else echo "ok $1"; fi; }
  i=0; while read -r x; do img "$x" & i=$((i + 1)); [ $((i % 10)) != 0 ] || wait; done < <(sed -E 's/:[^:@/]+@/@/' "${tmp}/images") > "${tmp}/img"; wait
  rec "$([ "$(grep -c '^bad' "${tmp}/img" || true)" = 0 ] && [ "$(grep -c '^ok' "${tmp}/img" || true)" -gt 0 ] && echo 1 || echo 0)" "no credential in the settings of the images" "$(grep -c '^ok' "${tmp}/img" || true) read, $(grep -c '^unread' "${tmp}/img" || true) not readable from here ($(grep '^unread' "${tmp}/img" | sed -E 's/^unread //; s/@.*//' | sort -u | tr '\n' ' ')); with one: $(grep '^bad' "${tmp}/img" | cut -d' ' -f2 | cut -d@ -f1 | tr '\n' ' ' || true)"
  if git -C "${FAP_DIR}" rev-parse HEAD >/dev/null 2>&1; then c="$(git -C "${FAP_DIR}" grep -lFf "${tmp}/pat" HEAD 2>/dev/null | cut -d: -f2 | tr '\n' ' ' || true)"; h="$(git -C "${FAP_DIR}" log -p --no-color -n 400 | grep -cFf "${tmp}/pat" || true)"; rec "$([ -z "${c}" ] && [ "${h:-0}" = 0 ] && echo 1 || echo 0)" "no known secret in the repository, nor in its last 400 commits" "files: ${c:-none}, lines in history: ${h:-0}"; fi
fi
if want policy; then step "one policy bundle"
  P=guard-facis-guard-policy.guard.svc; t="$(kubectl -n "${TRINO_NAMESPACE}" get cm facis-policy-engine -o jsonpath='{.data.OPA}')"; rec "$([[ "$t" == *"${P}"* ]] && echo 1 || echo 0)" "Trino asks the policy engine of the guard" "${t}"
  g="$(kubectl -n "${ORCE_NAMESPACE}" get deploy facis-apisix -o json | jq -r '[.. | objects | select(.name? == "FACIS_POLICY_URL") | .value // empty][0] // empty')"; rec "$([[ "$g" == *"${P}"* ]] && echo 1 || echo 0)" "the gateway asks the same" "${g:-not found}"
  for d in orce:AI_INSIGHT_POLICY__OPA_URL facis-dsp-connector-orce:OCM_POLICY_URL facis-dsp-connector-b-orce:OCM_POLICY_URL; do v="$(kubectl -n "${ORCE_NAMESPACE}" exec "deploy/${d%%:*}" -c orce -- printenv "${d#*:}" 2>/dev/null || true)"; rec "$([[ "$v" == *"${P}"* ]] && echo 1 || echo 0)" "${d%%:*} asks the same" "${v:-not set}"; done
  want_h="$(kubectl -n "${GUARD_NAMESPACE}" get cm facis-policy-bundle -o jsonpath='{.binaryData.bundle\.tar\.gz}' | base64 -d | sha256sum | cut -c1-16)"; got=""
  mkdir -p "${tmp}/b"; kubectl -n "${GUARD_NAMESPACE}" get cm facis-policy-bundle -o jsonpath='{.binaryData.bundle\.tar\.gz}' | base64 -d | tar xz -C "${tmp}/b" 2>/dev/null || true
  pk="$(grep -rhoE '^package facis\.[a-z_]+' "${tmp}/b" | sort -u | sed 's/package //' | tr '\n' ' ')"; got="$(for x in facis.trino facis.lakehouse facis.ai_insight facis.negotiation; do grep -qw "$x" <<<"${pk}" || echo "$x"; done)"; rec "$([ -z "${got}" ] && echo 1 || echo 0)" "one bundle holds the rules of Trino, gateway, AI Insight and connectors" "${want_h}: ${pk}"
  rec 0 "Kafka uses the same bundle (deviation D-4: access lists of the broker, not the policy engine)" "needs FACIS's decision"
fi
if want identity; then step "participants"
  kubectl -n infrastructure port-forward svc/universal-resolver-service 18898:8080 >/dev/null 2>&1 & PF=$!; for _ in $(seq 1 40); do curl -s -o /dev/null http://127.0.0.1:18898/ && break; sleep 0.25; done
  for h in "${ORG_A_HOST}" "${ORG_B_HOST}" "${TENANT_HOST}"; do
    r="$(curl -sS --max-time 40 "http://127.0.0.1:18898/1.0/identifiers/did:web:${h}" || true)"; d="$(curl -sS --max-time 20 "https://${h}/.well-known/did.json" || true)"
    a="$(jq -c '(.didDocument // .) | [.id, ([.verificationMethod[]?.publicKeyJwk | {x, y}] | sort)]' <<<"$r" 2>/dev/null || true)"; b="$(jq -c '[.id, ([.verificationMethod[]?.publicKeyJwk | {x, y}] | sort)]' <<<"$d" 2>/dev/null || true)"
    rec "$([ -n "$b" ] && [ "$a" = "$b" ] && [[ "$a" == *"did:web:${h}"* ]] && echo 1 || echo 0)" "did:web:${h} resolves in the Universal Resolver, with the keys it publishes" "$(jq -r '"\(.[1] | length) keys"' <<<"${a:-null}" 2>/dev/null || echo 'no answer')"
    rec "$([ "$(jq '[.. | objects | select(has("d"))] | length' <<<"$d" 2>/dev/null)" = 0 ] && echo 1 || echo 0)" "${h}: no private key part in the DID document" ""
  done; kill "${PF}" 2>/dev/null || true
  kubectl -n "${WSTACK_NAMESPACE}" port-forward svc/signer 18901:8080 >/dev/null 2>&1 & p1=$!; kubectl -n "${WSTACK_NAMESPACE}" port-forward svc/storage-service 18902:8080 >/dev/null 2>&1 & p2=$!
  for q in 18901 18902; do for _ in $(seq 1 40); do curl -s -o /dev/null "http://127.0.0.1:${q}/" && break; sleep 0.25; done; done
  export FAP_DIR CFG; CFG="$(jq -cn --arg v "https://${TENANT_HOST}/api/schema/FacisParticipantCredential" --arg a "${ORG_A_TENANT}" --arg b "${ORG_B_TENANT}" --arg u "https://${FAP_HOST}" '{vct:$v,signer:"http://127.0.0.1:18901",storage:"http://127.0.0.1:18902",participants:{a:{tenant:$a,url:$u},b:{tenant:$b,url:$u}}}')"
  for q in a b; do u="$(node "${KIT_DIR}/56-resilience.js" statuslist "$q" 2>/dev/null || true)"; rec "$([ -n "$u" ] && [ "$(curl -sS --max-time 20 -o /dev/null -w '%{http_code}' -H 'accept: application/statuslist+jwt' "${u% *}")" = 200 ] && echo 1 || echo 0)" "organisation ${q^^}: its participant credential comes from the W-Stack's storage and has an entry in a status list that answers" "${u:-no entry}"; done; kill "${p1}" "${p2}" 2>/dev/null || true
  hub="$(kubectl get deploy,sts,pod -A --no-headers 2>/dev/null | grep -iE 'identity-?hub|mongo' | awk '{print $1 "/" $2}' | tr '\n' ' ' || true)"; rec "$([ -z "${hub}" ] && echo 1 || echo 0)" "no Identity Hub is deployed" "${hub:-none}"
fi
jq -s '{test:"config",at:(now|todate),passed:all(.[];.ok),results:.}' "${tmp}/r" > "${OUT}/config${sel[*]:+-${sel[*]// /-}}.json"
jq -r '.results[] | (if .ok then "ok    " else "FAIL  " end) + .what + "  [" + .detail + "]"' "${OUT}/config${sel[*]:+-${sel[*]// /-}}.json" > "${OUT}/config${sel[*]:+-${sel[*]// /-}}.log"
f="$(jq '[.results[] | select(.ok | not)] | length' "${OUT}/config${sel[*]:+-${sel[*]// /-}}.json")"; log "$(wc -l < "${tmp}/r") checks, ${f} not passed"; [ "$f" = 0 ]
