#!/usr/bin/env bash
# license-check.sh - NFR-ICAM-05 audit: every deliverable is Apache 2.0 and
# committed to the Principal's repository under XFSC governance.
#
# Checks:
#   1. the root LICENSE is the Apache License 2.0;
#   2. every tracked first-party source file carries
#      "SPDX-License-Identifier: Apache-2.0", except the files in the MIT
#      allowlist below (third-party bundles that keep their own MIT notice).
#      JSON and other comment-less formats are covered by the root LICENSE and
#      are not checked per file. Helm templates use a {{- /* ... */ -}} comment
#      so the tag never lands in rendered manifests.
#
# Exclusions: dependencies (node_modules, lockfiles), generated files, build
# output. Edit EXCLUDES/ALLOWLIST below when adding a new generated or
# third-party path.
#
# Usage: ops/license-check.sh        (from anywhere; needs git)
# Exit status: 0 if the audit passes, 1 otherwise.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${root}"

failed=0

# 1. root license
if ! grep -q 'Apache License' LICENSE || ! grep -q 'Version 2.0' LICENSE; then
  echo "FAIL: root LICENSE is not the Apache License 2.0"
  failed=1
else
  echo "ok    root LICENSE is the Apache License 2.0"
fi

# 2. SPDX tag on every tracked first-party source file
EXCLUDES='node_modules/|package-lock\.json|\.min\.(js|css)$|/dist/|/files/(ui|app)/|schemas/credentials/generated/|infrastructure/networkpolicy/identity-ingress\.yaml|.github/PULL_REQUEST_TEMPLATE\.md|services/ai-insight-ui/ui/app/index\.html|\.gitignore$'
EXTENSIONS='js|ts|mjs|py|sh|yaml|yml|vue|css|md|rego|sql|html|toml|tpl|Dockerfile'

# third-party code that keeps its own licence notice instead of Apache-2.0
ALLOWLIST='services/guard/helm/facis-guard/files/vendor/qrcode\.js$|infrastructure/wstack/local/issuer/qrcode\.js$'

# capture the file list first: with process substitution, pipefail cannot see a
# failing git ls-files (e.g. no .git) and the audit would pass vacuously
if ! file_list="$(git ls-files)"; then
  echo "FAIL: git ls-files failed (run from inside the repository)"
  exit 1
fi

missing=()
wrong=()
while IFS= read -r f; do
  if grep -qE "${ALLOWLIST}" <<<"$f"; then
    # third-party bundles: must carry exactly the MIT tag
    grep -q 'SPDX-License-Identifier: MIT' "$f" 2>/dev/null || wrong+=("$f")
  elif grep -q 'rdkafka-patch\.js$' <<<"$f"; then
    # derived MIT work: must carry the MIT AND Apache-2.0 tag with the notice
    grep -q 'SPDX-License-Identifier: MIT AND Apache-2\.0' "$f" 2>/dev/null || wrong+=("$f")
  elif grep -q 'SPDX-License-Identifier: Apache-2\.0' "$f" 2>/dev/null; then
    :
  elif grep -q 'SPDX-License-Identifier' "$f" 2>/dev/null; then
    wrong+=("$f")
  else
    missing+=("$f")
  fi
done <<< "$(printf '%s\n' "$file_list" | grep -E "\.(${EXTENSIONS})$|(^|/)Dockerfile$" | grep -vE "${EXCLUDES}")"

if [ "${#missing[@]}" -gt 0 ]; then
  echo "FAIL: files without an SPDX-License-Identifier tag:"
  printf '      %s\n' "${missing[@]}"
  failed=1
fi
if [ "${#wrong[@]}" -gt 0 ]; then
  echo "FAIL: files tagged with a licence other than Apache-2.0 (and not in the allowlist):"
  printf '      %s\n' "${wrong[@]}"
  failed=1
fi
if [ "${failed}" = "0" ]; then
  echo "ok    every tracked first-party source file is tagged SPDX-License-Identifier: Apache-2.0"
fi

exit "${failed}"
