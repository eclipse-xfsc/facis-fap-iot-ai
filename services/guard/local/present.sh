#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Presents a test role credential, through the stub verifier, for the login
# that is waiting in a browser (the guard's login page shows the QR code and
# polls): stands in for a wallet in the local test setup.
#
# Usage: services/guard/local/present.sh [ROLE...]     (default: data_analyst)
# Env:   BASE (default http://localhost:8444), ORG, ISSUER, HOLDER (defaults:
#        the local policy data's test organisation and issuer)
#
# The purpose claim follows the presented roles, mirroring the Keycloak demo
# personas (docs/demo-scenario-d.md): data_scientist/administrator get
# analytics+ai_insight, data_analyst gets analytics only (-> OPA 403 on the AI
# path), operator gets operations only.
set -euo pipefail
BASE="${BASE:-http://localhost:8444}"
roles_list=("$@")
[ ${#roles_list[@]} -eq 0 ] && roles_list=(data_analyst)
roles="$(printf '%s\n' "${roles_list[@]}" | jq -R . | jq -sc .)"
purposes='[]'
for r in "${roles_list[@]}"; do
  case "$r" in
    data_scientist|administrator) p='["analytics","ai_insight"]' ;;
    operator) p='["operations"]' ;;
    *) p='["analytics"]' ;;
  esac
  purposes="$(jq -cn --argjson a "$purposes" --argjson b "$p" '$a + ($b - $a)')"
done
state="$(curl -sf "${BASE}/stub/pending" | jq -r .state)" \
    || { echo "no login is waiting: open the application (or the guard's login page) first" >&2; exit 1; }
jq -cn --arg s "${state}" --argjson r "${roles}" --argjson p "${purposes}" \
    --arg o "${ORG:-did:web:org-a.local.test}" --arg i "${ISSUER:-did:web:guard-stub-verifier%3A8080}" \
    --arg h "${HOLDER:-did:key:z6MkLocalTestHolder}" \
    '{state: $s, roles: $r, org_did: $o, issuer: $i, holder: $h, purposes: $p}' \
  | curl -sf -o /dev/null -X POST -H 'content-type: application/json' --data @- "${BASE}/stub/present"
echo "presented roles ${roles} for the waiting login: the browser continues within a few seconds"
