#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Replays the decision fixtures against the policy bundle with `opa eval`,
# without a server. Each fixture names a query (data path), an input and the
# expected verdict: "expect", "allow" or "deny"; or "expect_result", the exact
# answer, for a query that returns something else (facis.trino's lists).
# Exits non-zero if any fixture gets another verdict.
#
# Usage: infrastructure/opa/check-fixtures.sh            (from the repo root)
# Needs: opa, jq.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# The fixtures run against a bundle built the way a deployment builds it: the
# policies plus deployment data (fixtures/deployment-data, an example of it).
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT
bundle="${work}/bundle.tar.gz"
opa build "${here}/bundle" "${here}/fixtures/deployment-data" -o "${bundle}"
failed=0
total=0

for fixture in "${here}"/fixtures/*.json; do
    name="$(basename "${fixture}" .json)"
    query="$(jq -r '.query' "${fixture}")"
    expect="$(jq -r 'if has("expect_result") then "result" else .expect end' "${fixture}")"
    total=$((total + 1))

    case "${expect}" in
        allow | deny | result) ;;
        *) echo "FAIL  ${name}: expect must be allow or deny, not '${expect}'"; failed=$((failed + 1)); continue ;;
    esac

    # Evaluate the whole decision, not just .allow: an undefined query (a typo
    # in the path) must fail, not pass as a deny.
    if ! decision="$(jq '.input' "${fixture}" \
        | opa eval --bundle "${bundle}" --stdin-input --format raw \
            "data.${query//\//.}")"; then
        echo "FAIL  ${name}: opa eval failed for ${query}"
        failed=$((failed + 1))
        continue
    fi
    if [ -z "${decision}" ]; then
        echo "FAIL  ${name}: query ${query} is not defined in the bundle"
        failed=$((failed + 1))
        continue
    fi
    if [ "${expect}" = result ]; then
        if jq -e --argjson got "${decision}" '.expect_result == $got' "${fixture}" >/dev/null; then got=result; else got="${decision}"; fi
    elif [ "$(jq -r 'if type == "object" then .allow else . end' <<<"${decision}")" = "true" ]; then got=allow; else got=deny; fi

    if [ "${got}" = "${expect}" ]; then
        echo "ok    ${name}: ${got}"
    else
        echo "FAIL  ${name}: expected ${expect}, got ${got}"
        failed=$((failed + 1))
    fi
done

# --- drift check: the ODRL contract templates (services/dsp-connector), the
# policy vocabulary (bundle/facis/vocabulary/data.json) and the lakehouse row
# filters are three hand-maintained views of the same contracts. They must
# agree on dataset, roles and the date window, otherwise the negotiated
# agreement and the enforced predicate diverge.
root="$(cd "${here}/../.." && pwd)"
odrl="${root}/services/dsp-connector/orce/config/contracts.json"
vocab="${here}/bundle/facis/vocabulary/data.json"

drift_check() { # name, condition
    total=$((total + 1))
    if [ "$2" = "0" ]; then
        echo "ok    drift: $1"
    else
        echo "FAIL  drift: $1"
        failed=$((failed + 1))
    fi
}

# every vocabulary contract has a matching ODRL template with the same
# dataset, roles and date window (odrl:gteq date_from, odrl:lt date_to)
for ct in $(jq -r '.contracts | keys[]' "${vocab}"); do
    v_dataset="$(jq -r --arg ct "$ct" '.contracts[$ct].dataset' "${vocab}")"
    v_roles="$(jq -r --arg ct "$ct" '.contracts[$ct].roles | sort | join(",")' "${vocab}")"
    v_from="$(jq -r --arg ct "$ct" '.contracts[$ct].date_from' "${vocab}")"
    v_to="$(jq -r --arg ct "$ct" '.contracts[$ct].date_to' "${vocab}")"
    o_dataset="$(jq -r --arg ct "$ct" '.contracts[] | select(.contractType == $ct) | .dataset' "${odrl}")"
    o_roles="$(jq -r --arg ct "$ct" '[.contracts[] | select(.contractType == $ct) | ."odrl:permission"[]."odrl:constraint"[] | select(."odrl:leftOperand" == "https://facis.example/odrl/role") | ."odrl:rightOperand"] | sort | join(",")' "${odrl}")"
    o_from="$(jq -r --arg ct "$ct" '[.contracts[] | select(.contractType == $ct) | ."odrl:permission"[]."odrl:constraint"[] | select(."odrl:leftOperand" == "odrl:dateTime" and ."odrl:operator" == "odrl:gteq") | ."odrl:rightOperand"] | first // ""' "${odrl}")"
    o_to="$(jq -r --arg ct "$ct" '[.contracts[] | select(.contractType == $ct) | ."odrl:permission"[]."odrl:constraint"[] | select(."odrl:leftOperand" == "odrl:dateTime" and (."odrl:operator" == "odrl:lt" or ."odrl:operator" == "odrl:lteq")) | ."odrl:rightOperand"] | first // ""' "${odrl}")"
    v_cols="$(jq -r --arg ct "$ct" '.contracts[$ct].columns | sort | join(",")' "${vocab}")"
    o_cols="$(jq -r --arg ct "$ct" '.contracts[] | select(.contractType == $ct) | .columns | sort | join(",")' "${odrl}")"
    [ "$v_dataset" = "$o_dataset" ]; drift_check "$ct dataset matches ODRL template" $?
    [ "$v_roles" = "$o_roles" ]; drift_check "$ct roles match ODRL template" $?
    [ "$v_from" = "$o_from" ]; drift_check "$ct date_from matches ODRL gteq" $?
    [ "$v_to" = "$o_to" ]; drift_check "$ct date_to matches ODRL lt" $?
    [ "$v_cols" = "$o_cols" ]; drift_check "$ct columns match ODRL template" $?
    # the contract's columns must exist in the table's column_policy default
    # list, otherwise the intersection is empty and enforcement denies (or
    # worse, used to serve SELECT *): catch typos like "net_grid" here
    v_lt="$(jq -r --arg ct "$ct" '.contracts[$ct].layer + "." + .contracts[$ct].table' "${vocab}")"
    missing="$(jq -r --arg ct "$ct" --arg t "$v_lt" '
      (.contracts[$ct].columns // []) as $c |
      (.lakehouse.column_policy[$t].default // []) as $d |
      ($c - $d) | join(",")
    ' "${vocab}")"
    [ -z "$missing" ]; drift_check "$ct columns exist in column_policy of $v_lt (missing: ${missing:-none})" $?
    # the ODRL date_to must be a strict bound (odrl:lt), matching the SQL
    # predicate's "<": a lteq here would drift from the enforced predicate
    lteq="$(jq --arg ct "$ct" '[.contracts[] | select(.contractType == $ct) | ."odrl:permission"[]."odrl:constraint"[] | select(."odrl:leftOperand" == "odrl:dateTime" and ."odrl:operator" == "odrl:lteq")] | length' "${odrl}")"
    [ "$lteq" = "0" ]; drift_check "$ct ODRL date bound is strict (odrl:lt, not lteq)" $?
done

# every row_filters entry for a contracted table reuses the contract's date
# literals (no hand-written divergence of the window)
table="gold.net_grid_hourly"
for ct in $(jq -r --arg t "$table" '.contracts | to_entries[] | select(.value.layer + "." + .value.table == $t) | .key' "${vocab}"); do
    v_from="$(jq -r --arg ct "$ct" '.contracts[$ct].date_from' "${vocab}")"
    role="$(jq -r --arg ct "$ct" '.contracts[$ct].roles[0]' "${vocab}")"
    [ -n "$v_from" ] || continue # admin contract: no date bound, nothing to check
    lit="${v_from/T/ }"; lit="${lit/Z/}"
    pred="$(jq -r --arg t "$table" --arg r "$role" '.lakehouse.row_filters[$t][] | select(.roles | index($r)) | .predicate' "${vocab}")"
    case "$pred" in *"$lit"*) rc=0;; *) rc=1;; esac
    drift_check "row filter for role '$role' carries the contract date literal '$lit'" $rc
done

echo "${total} fixtures, ${failed} failed"
[ "${failed}" -eq 0 ]
