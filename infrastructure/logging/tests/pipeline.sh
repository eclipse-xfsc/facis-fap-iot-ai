#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Runs the chart's collector and Loki configuration with the real images, sends
# events through the intake, and checks what Loki holds. Needs docker, helm, jq, curl.
set -euo pipefail
chart="$(cd "$(dirname "${BASH_SOURCE[0]}")/../chart" && pwd)"
run="facis-logs-test-$$"
work="$(mktemp -d "${TMPDIR:-/tmp}/${run}.XXXXXX")"
cleanup() {
  docker stop "${run}-collector" "${run}-loki" >/dev/null 2>&1 || true   # started with --rm
  docker network rm "${run}" >/dev/null 2>&1 || true
  rm -f "${work:?}/loki.yaml" "${work:?}/config.alloy" "${work:?}/out.json" && rmdir "${work:?}"
}
trap cleanup EXIT

# the two configurations as the chart renders them
part() { # template key
  helm template logs "${chart}" --set publicUrl=https://logs.example.org --set grafana.existingSecret=x -s "templates/$1.yaml" \
    | awk -v k="  $2: |" '$0 == k { on = 1; next } on && /^[^ ]/ { exit } on { sub(/^    /, ""); print }'
}
image() { helm show values "${chart}" | awk -v p="$1:" '$0 == p { on = 1 } on && /repository:/ { r = $2 } on && /tag:/ { gsub(/"/, "", $2); print r ":" $2; exit }'; }
part loki loki.yaml > "${work}/loki.yaml"
# the pods' source needs a cluster: the intake feeds the same pipeline
part collector config.alloy | awk '/^(discovery|loki\.source\.kubernetes)/ { skip = 1 } !skip { print } /^}/ { skip = 0 }' > "${work}/config.alloy"
chmod 755 "${work}"; chmod 644 "${work}"/*

docker network create "${run}" >/dev/null
docker run -d --rm --name "${run}-loki" --network "${run}" --network-alias facis-logs-loki -p 127.0.0.1::3100 \
  -v "${work}/loki.yaml:/etc/loki/loki.yaml:ro,z" "$(image loki)" -config.file=/etc/loki/loki.yaml >/dev/null
docker run -d --rm --name "${run}-collector" --network "${run}" -p 127.0.0.1::3500 \
  -v "${work}/config.alloy:/etc/alloy/config.alloy:ro,z" "$(image collector)" run /etc/alloy/config.alloy --storage.path=/tmp/alloy --disable-reporting >/dev/null
addr() { docker port "${run}-$1" "$2/tcp" | head -1; }
loki="http://$(addr loki 3100)"; intake="http://$(addr collector 3500)/loki/api/v1/raw"
for _ in $(seq 120); do curl -fs -o /dev/null "${loki}/ready" && break; sleep 0.5; done
curl -fsS -o /dev/null "${loki}/ready"

token="eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.c2lnbmF0dXJl" #gitleaks:allow
events="$(cat <<EOF
18 Dec 10:00:00 - [info] [function:status: done] {"event":"guard.login.accepted","correlationId":"cid-orce"}
{"event":"gateway.request","correlationId":"cid-gateway","status":"200"}
{"decision_id":"d1","input":{"correlation_id":"cid-policy","roles":["operator"]},"msg":"Decision Log","path":"facis/login/allow","result":{"allow":false}}
{"decision_id":"d2","input":{"request":{"headers":{"x-correlation-id":"cid-header"}}},"msg":"Decision Log","path":"facis/apisix","result":{"result":{"allow":true}}}
{"event":"test.leak","correlationId":"cid-leak","detail":"Bearer ${token}"}
{"event":"test.nocid"}
{"event":"not a name","correlationId":"cid-badname"}
{"event":"a: 1\\n  b: {\\"nonce\\": \\"n\\"}","correlationId":"cid-multiline"}
plain text that is not an event
EOF
)"
for _ in $(seq 60); do curl -fs -o /dev/null --data-binary "${events}" "${intake}" && break; sleep 0.5; done
query() { curl -fsSG "${loki}/loki/api/v1/query_range" --data-urlencode 'query={job="facis-audit"}' --data-urlencode limit=100 > "${work}/out.json"; }
count() { jq '[.data.result[].values[]] | length' "${work}/out.json"; }
for _ in $(seq 60); do query && [ "$(count)" -ge 6 ] && break; sleep 0.5; done

failed=0
check() { if jq -e "$2" "${work}/out.json" >/dev/null; then echo "ok    $1"; else echo "FAIL  $1"; failed=1; fi; }
has() { printf '[.data.result[] | select(.stream.event == "%s" and .stream.correlationId == "%s")] | length == 1' "$1" "$2"; }
check "ORCE event: labelled, with its correlation ID"      "$(has guard.login.accepted cid-orce)"
check "ORCE event: the text before the JSON is removed"    '[.data.result[] | select(.stream.event == "guard.login.accepted").values[][1]] | all(startswith("{"))'
check "gateway event"                                      "$(has gateway.request cid-gateway)"
check "policy decision: correlation ID of the input"       "$(has opa.decision cid-policy)"
check "policy decision: correlation ID of the request"     "$(has opa.decision cid-header)"
check "an event without a correlation ID is kept"          '[.data.result[] | select(.stream.event == "test.nocid" and ((.stream.correlationId // "") == ""))] | length == 1'
check "a token is masked"                                  '([.data.result[].values[][1]] | any(contains("eyJhbGciOi")) | not) and ([.data.result[].values[][1]] | any(contains("[token removed]")))'
check "anything else is dropped"                           '[.data.result[].values[]] | length == 6'
[ "${failed}" = 0 ] || { jq -c '.data.result[]' "${work}/out.json"; docker logs "${run}-collector" 2>&1 | tail -20; exit 1; }
