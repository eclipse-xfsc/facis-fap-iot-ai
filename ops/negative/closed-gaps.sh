#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Known gaps are strict: a todo test whose todo reason starts with a NEG id
# (the rule check_catalogue.py uses) that passes means the gap may be closed. Lists them and exits 1,
# so the catalogue is updated (remove the gap, drop the todo) in the same change.
# Also exits 1 when a known gap's test was skipped, and 2 when a file is not a whole
# TAP run (the wrong file, or a run that broke off before its top-level plan line).
# A run with no known gap's todo test in it passes, with a note. Every file is checked
# before the exit.
# Usage: closed-gaps.sh <file.tap>...
set -euo pipefail
[ "$#" -gt 0 ] || { echo "usage: $0 <file.tap>..." >&2; exit 2; }
todo='^[[:space:]]*(not )?ok [0-9]+ - .* # TODO NEG-[A-Z0-9]+-[0-9]{3}:'
passing='^[[:space:]]*ok [0-9]+ - .* # TODO NEG-[A-Z0-9]+-[0-9]{3}:'
skipped='^[[:space:]]*ok [0-9]+ - .* # SKIP NEG-[A-Z0-9]+-[0-9]{3}:'
rc=0
for tap in "$@"; do
    if [ ! -f "${tap}" ] || [ ! -s "${tap}" ] || ! grep -q '^TAP version' "${tap}" \
        || ! grep -qE '^1\.\.[0-9]+[[:space:]]*$' "${tap}"; then
        echo "${tap}: no whole TAP run (no TAP version or no top-level plan line)" >&2
        rc=2
        continue
    fi
    if grep -qE "${skipped}" "${tap}"; then
        echo "${tap}: these known gaps' tests were skipped (a skipped test never reports a closed gap):"
        grep -E "${skipped}" "${tap}" | sed -E 's/^[[:space:]]*ok [0-9]+ - /  /'
        [ "${rc}" = 2 ] || rc=1
    fi
    n="$(grep -cE "${todo}" "${tap}" || true)"
    if [ "${n}" -eq 0 ]; then
        echo "${tap}: no known gap's todo test in it (none left open)"
        continue
    fi
    echo "${tap}: ${n} known gap todo test(s)"
    if grep -qE "${passing}" "${tap}"; then
        echo "these known gaps pass now; check the fix, then remove the gap from cases.yaml and the todo from the test:"
        grep -E "${passing}" "${tap}" | sed -E 's/^[[:space:]]*ok [0-9]+ - /  /'
        [ "${rc}" = 2 ] || rc=1
    fi
done
exit "${rc}"
