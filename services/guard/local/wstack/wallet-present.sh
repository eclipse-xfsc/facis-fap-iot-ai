#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# PRESENT_CMD for e2e.sh at level 2: presents with test-wallet.js, and first has
# the W-Stack issue a credential with the case's roles when the wallet has none.
# Usage (by e2e.sh): wallet-present.sh <openid4vp-link> <case-json>
# Env: as issue.sh and test-wallet.js
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
link="$1"; case_json="${2:-{\}}"
roles="$(jq -c '.roles // ["data_analyst"]' <<<"${case_json}")"
wallet() { node "${here}/../test-wallet.js" "$@"; }
if ! wallet has "${roles}"; then
    "${here}/issue.sh" "${roles}" >&2
fi
rc=0; wallet present "${link}" "${case_json}" || rc=$?
# 3: the wallet has such a credential, but of a type the request does not accept
# (issued before the types changed): get one of the current type and try once more
if [ "${rc}" = 3 ] && [ "$(jq 'has("revoked") or has("issuer")' <<<"${case_json}")" = false ]; then
    "${here}/issue.sh" "${roles}" >&2
    rc=0; wallet present "${link}" "${case_json}" || rc=$?
fi
exit "${rc}"
