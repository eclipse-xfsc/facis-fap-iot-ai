#!/usr/bin/env bash
# Headless smoke test of the DSP contract demo panel: plays the whole scenario
# through the panel API and asserts the expected verdicts, so the demo is
# reproducible without a browser. Exits non-zero on the first mismatch.
#
# Usage (from the repo root):
#   services/dsp-connector/local/demo-contract-panel.test.sh
# Starts its own OPA (port 8181) and panel (port 8091) if they are not already
# running, and leaves them running if they were.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "${here}/../../.." && pwd)"
OPA_ADDR="${OPA_ADDR:-127.0.0.1:8181}"
PORT="${PORT:-8091}"
BASE="http://127.0.0.1:$PORT"

started_opa=""; started_panel=""
cleanup() {
    [ -n "$started_panel" ] && kill "$started_panel" 2>/dev/null || true
    [ -n "$started_opa" ] && kill "$started_opa" 2>/dev/null || true
}
trap cleanup EXIT

curl -sf --max-time 2 "http://$OPA_ADDR/v1/data/facis/vocabulary/contracts" >/dev/null 2>&1 \
    || { opa run --server --addr "$OPA_ADDR" "$repo/infrastructure/opa/bundle" & started_opa=$!; sleep 1; }
curl -sf --max-time 2 "$BASE/demo/health" >/dev/null 2>&1 \
    || { PORT="$PORT" OPA_URL="http://$OPA_ADDR" node "$here/demo-contract-panel.js" & started_panel=$!; sleep 2; }

api() { # api METHOD PATH [DATA] -> body
    local method="$1" path="$2" data="${3:-}"
    if [ -n "$data" ]; then
        curl -sf --max-time 5 -X "$method" -H 'content-type: application/json' "$BASE$path" -d "$data"
    else
        curl -sf --max-time 5 -X "$method" "$BASE$path"
    fi
}
allow_of() { # allow_of CONTRACT_TYPE ROLE ORG -> "true"/"false"
    api POST /demo/check "{\"contractType\":\"$1\",\"role\":\"$2\",\"org_did\":\"$3\"}" \
        | python3 -c "import sys,json; print(str(json.load(sys.stdin)['decision']['allow']).lower())"
}

fail=0
check() { # check LABEL EXPECTED ACTUAL
    if [ "$2" = "$3" ]; then echo "ok    $1 (got $3)"; else echo "FAIL  $1: expected $2, got $3"; fail=1; fi
}

COOP="did:web:facis.energy-coop.example"
LAB="did:web:facis.mobility-lab.example"

echo "[test] create the contract (City -> Energy Coop, data_analyst, H1 2026, 4 columns)"
<<<<<<< HEAD
CT="$(api POST /demo/contract "{\"orgDid\":\"$COOP\",\"role\":\"data_analyst\",\"dateFrom\":\"2026-01-01T00:00:00Z\",\"dateTo\":\"2026-07-01T00:00:00Z\",\"columns\":[\"hour\",\"avg_consumption_kw\",\"avg_generation_kw\",\"net_grid_kw\"]}" \
=======
CT="$(api POST /demo/contract "{\"orgDid\":\"$COOP\",\"role\":\"data_analyst\",\"dateFrom\":\"2026-01-01T00:00:00Z\",\"dateTo\":\"2026-07-01T00:00:00Z\",\"columns\":[\"hour\",\"zone_id\",\"consumption_kw\",\"net_grid_kw\"]}" \
>>>>>>> fork/fix/apisix-row-column-headers
    | python3 -c "import sys,json; print(json.load(sys.stdin)['contractType'])")"
echo "[test] contractType=$CT"

check "Energy Coop data_analyst allowed" true "$(allow_of "$CT" data_analyst "$COOP")"
check "Energy Coop operator denied (role)" false "$(allow_of "$CT" operator "$COOP")"
check "Mobility Lab data_analyst denied (no contract)" false "$(allow_of "$CT" data_analyst "$LAB")"

<<<<<<< HEAD
cols="$(api POST /demo/check "{\"contractType\":\"$CT\",\"role\":\"data_analyst\",\"org_did\":\"$COOP\",\"columns\":[\"hour\",\"avg_consumption_kw\",\"avg_generation_kw\",\"net_grid_kw\",\"avg_price_eur_per_kwh\",\"estimated_hourly_cost_eur\"]}" \
    | python3 -c "import sys,json; print(','.join(json.load(sys.stdin)['decision']['columns']))")"
check "columns projected to the contract term" "hour,avg_consumption_kw,avg_generation_kw,net_grid_kw" "$cols"
=======
cols="$(api POST /demo/check "{\"contractType\":\"$CT\",\"role\":\"data_analyst\",\"org_did\":\"$COOP\",\"columns\":[\"hour\",\"zone_id\",\"consumption_kw\",\"generation_kw\",\"net_grid_kw\",\"cost_eur\"]}" \
    | python3 -c "import sys,json; print(','.join(json.load(sys.stdin)['decision']['columns']))")"
check "columns projected to the contract term" "hour,zone_id,consumption_kw,net_grid_kw" "$cols"
>>>>>>> fork/fix/apisix-row-column-headers

rows="$(api POST /demo/data "{\"contractType\":\"$CT\",\"role\":\"data_analyst\",\"org_did\":\"$COOP\"}" \
    | python3 -c "import sys,json; d=json.load(sys.stdin); print(len(d['rows']))")"
check "data preview: 6 of 12 canned rows in the date window" "6" "$rows"

echo "[test] the contract list still shows the contract (page-reload case)"
n="$(api GET /demo/contracts | python3 -c "import sys,json; ks=[k for k in json.load(sys.stdin)['contracts'] if ':demo-' in k]; print(len(ks))")"
check "active demo contracts listed" "1" "$n"

echo "[test] revoke the contract"
api DELETE /demo/contract "{\"contractType\":\"$CT\"}" >/dev/null
check "Energy Coop data_analyst denied after revoke" false "$(allow_of "$CT" data_analyst "$COOP")"
code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST -H 'content-type: application/json' \
    "$BASE/demo/data" -d "{\"contractType\":\"$CT\",\"role\":\"data_analyst\",\"org_did\":\"$COOP\"}")"
check "data preview after revoke: HTTP 403" "403" "$code"
n="$(api GET /demo/contracts | python3 -c "import sys,json; ks=[k for k in json.load(sys.stdin)['contracts'] if ':demo-' in k]; print(len(ks))")"
check "no demo contract left after revoke" "0" "$n"

if [ "$fail" -eq 0 ]; then echo "ALL OK"; else echo "FAILURES PRESENT"; exit 1; fi
