#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Known gaps are strict: a todo test whose todo reason starts with a NEG id
# (the rule check_catalogue.py uses) that passes means the gap may be closed. Lists them and exits 1,
# so the catalogue is updated (remove the gap, drop the todo) in the same change.
# Usage: closed-gaps.sh <file.tap>...
set -euo pipefail
[ "$#" -gt 0 ] || { echo "usage: $0 <file.tap>..." >&2; exit 2; }
pattern='^[[:space:]]*ok [0-9]+ - .* # TODO NEG-[A-Z0-9]+-[0-9]{3}:'
found=0
for tap in "$@"; do
    [ -s "${tap}" ] || { echo "no TAP output in ${tap}" >&2; exit 2; }
    if grep -E "${pattern}" "${tap}" >/dev/null; then
        [ "${found}" = 1 ] || echo "these known gaps pass now; check the fix, then remove the gap from cases.yaml and the todo from the test:"
        grep -E "${pattern}" "${tap}" | sed -E 's/^[[:space:]]*ok [0-9]+ - /  /'
        found=1
    fi
done
exit "${found}"
