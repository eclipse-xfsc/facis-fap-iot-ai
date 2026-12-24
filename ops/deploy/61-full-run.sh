#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 61-full-run.sh: the whole acceptance run, in the only order that works, into one dated folder with a summary.
#   quiet       nothing restarts: 53 (gov first: it keeps the token that expires), 51, 54, 48, 42, 52, 55, 57, 59    about 25 min
#   disruptive  one at a time, each restores itself: 56 status, login, restart; 60; 58; then a login again            about 20 min
#   audit       last, it reads the events of the others: 55 events (all of 53 aud, read in slices)                                          about 1 min
# SKIP_LOAD=1 leaves the load test out. A failed step does not stop the run. PYTHON must have the package jsonschema (53 sch).
#
#   61-full-run.sh quiet|disruptive|audit|all --apply      folder: ${SITE}/out/acceptance/<date> (or RESULTS=<folder>)
# disruptive and all need DISRUPTIVE=yes (56-resilience.sh). The last step checks the folder against the BDD
# scenarios of ops/acceptance/bdd (needs pytest and its requirements.txt).

. "$(dirname "$0")/lib.sh"
load_config
require_context
# namespaces of the reference installation, unless site.env names others
: "${ORCE_NAMESPACE:=orce}" "${GUARD_NAMESPACE:=guard}" "${LOGS_NAMESPACE:=logging}" "${OPENBAO_NAMESPACE:=security}"
export WSTACK_NAMESPACE WALLET_REALM
W="${1:-}"; case "${W}" in quiet|disruptive|audit|all) ;; *) die "usage: 61-full-run.sh quiet|disruptive|audit|all --apply" ;; esac
R="${RESULTS:-${SITE}/out/acceptance/$(date +%Y-%m-%d)}"; [ -s "${R}/started" ] || { install -d -m 700 "${R}"; [ "${APPLY}" != 1 ] || date -u +%Y-%m-%dT%H:%M:%SZ > "${R}/started"; }
export SINCE; SINCE="$(cat "${R}/started" 2>/dev/null || true)"
one() { local n="$1" t0=${SECONDS} rc=0; shift; if [ "${APPLY}" != 1 ]; then log "would run  $*"; return; fi; printf '%-16s ' "$n"; "${KIT_DIR}/$1" "${@:2}" > "${R}/$n.log" 2>&1 </dev/null || rc=$?; printf '%s  %s s\n' "$([ "${rc}" = 0 ] && echo passed || echo "NOT PASSED")" "$((SECONDS - t0))"; printf '%s\t%s\t%s\t%s\n' "$n" "$([ "${rc}" = 0 ] && echo passed || echo failed)" "$((SECONDS - t0))" "$*" >> "${R}/summary.tsv"; }
# waits until no hourly gold job runs: the next two stages take its token or its policy engine away for a moment
idle() { [ "${APPLY}" = 1 ] || return 0; for _ in $(seq 1 80); do [ "$(kubectl -n "${TRINO_NAMESPACE}" get jobs -o json | jq '[.items[] | select((.metadata.name | startswith("facis-gold-")) and (.status.active // 0) > 0)] | length')" != 0 ] || return 0; sleep 15; done; log "a gold job still runs after 20 min: going on"; }
if [ "$W" = quiet ] || [ "$W" = all ]; then
  one gov 53-acceptance.sh gov --apply; gov=${SECONDS}
  one dcp 51-tc-dcp.sh main --apply; one tampered 56-resilience.sh tampered --apply; one svc 54-tc-svc.sh --apply; one proxy 48-trino-proxy.sh check; one guis 42-fap-guis.sh test --apply; one sso 52-tc-sso.sh --apply
  REVOKE=1 ROLES=data_analyst one sso-revoke 52-tc-sso.sh --apply
  for t in lake acc ai sch; do one "$t" 53-acceptance.sh "$t" --apply; done
  for t in pcm adminapi change declined personal rights prompts misuse; do one "$t" 55-criteria.sh "$t" --apply; done
  one dashboard 57-dashboard.sh --apply; one config 59-config-review.sh
  [ "${APPLY}" != 1 ] || { w=$((420 - (SECONDS - gov))); [ "$w" -le 0 ] || sleep "$w"; }   # until the token kept by gov has expired
  one tokens 55-criteria.sh tokens --apply; one gov-expired 53-acceptance.sh gov --apply
fi
if [ "$W" = disruptive ] || [ "$W" = all ]; then
  [ "${APPLY}" != 1 ] || [ "${DISRUPTIVE:-}" = yes ] || die "the disruptive stages need DISRUPTIVE=yes"; export DISRUPTIVE
  one dcp-revoked 51-tc-dcp.sh revoked --apply; one status 56-resilience.sh status --apply; idle; one login-path 56-resilience.sh login --apply; one login-again 53-acceptance.sh acc --apply
  one idempotent 60-idempotent.sh --apply; idle; one restart 56-resilience.sh restart --apply; [ -n "${SKIP_LOAD:-}" ] || one load 58-load.sh --apply; one login-last 53-acceptance.sh acc --apply
fi
if [ "$W" = audit ] || [ "$W" = all ]; then one events 55-criteria.sh events --apply; fi
[ "${APPLY}" = 1 ] || exit 0
cp -p "${SITE}"/out/acceptance/*.json "${SITE}"/out/tc-dcp/*.json "${R}/" 2>/dev/null || true
echo; column -t -s "$(printf '\t')" "${R}/summary.tsv" | cut -c1-110; rc=0; ! grep -q "$(printf '\t')failed" "${R}/summary.tsv" || rc=1
step "BDD scenarios (ops/acceptance/bdd) against ${R}"
if python3 -c "import pytest_bdd" 2>/dev/null; then ACCEPTANCE_RESULTS="${R}" python3 -m pytest "${REPO}/ops/acceptance/bdd" -q -rs || rc=1
else warn "pytest-bdd missing: pip install -r ${REPO}/ops/acceptance/bdd/requirements.txt, then rerun this line"; fi
exit "${rc}"
