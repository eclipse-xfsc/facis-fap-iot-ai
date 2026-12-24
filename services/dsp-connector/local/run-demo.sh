#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# One-command local run of the test hub (sidebar menu: Contract, CR01 full
# test, Login e2e; docs/demo-scenario-contract.md). Starts OPA with the policy
# bundle and the hub, then prints the URL. Ctrl-C stops both.
#
# Usage (from the repo root):  services/dsp-connector/local/run-demo.sh
# Env: PORT=8091, OPA_ADDR=127.0.0.1:8181, KC_URL (optional, for /demo/auth),
#      E2E_TRIGGER_URL (optional, CI endpoint to trigger the login e2e run)
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "${here}/../../.." && pwd)"
PORT="${PORT:-8091}"
OPA_ADDR="${OPA_ADDR:-127.0.0.1:8181}"

for bin in opa node; do
    command -v "$bin" >/dev/null 2>&1 || { echo "missing dependency: $bin" >&2; exit 1; }
done

opa_pid=""
cleanup() {
    [ -n "$opa_pid" ] && kill "$opa_pid" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

echo "[demo] starting OPA on $OPA_ADDR with infrastructure/opa/bundle"
opa run --server --addr "$OPA_ADDR" "$repo/infrastructure/opa/bundle" &
opa_pid=$!
sleep 1
curl -sf --max-time 3 "http://$OPA_ADDR/v1/data/facis/vocabulary/contracts" >/dev/null \
    || { echo "[demo] OPA did not come up on $OPA_ADDR (is the port free?)" >&2; exit 1; }

echo "[demo] starting the test hub on http://localhost:$PORT/"
PORT="$PORT" OPA_URL="http://$OPA_ADDR" ${KC_URL:+KC_URL="$KC_URL"} ${E2E_TRIGGER_URL:+E2E_TRIGGER_URL="$E2E_TRIGGER_URL"} \
    node "$here/test-hub.js"
