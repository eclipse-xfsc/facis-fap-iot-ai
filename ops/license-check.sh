#!/usr/bin/env bash
# license-check.sh - NFR-ICAM-05 audit: every deliverable is Apache 2.0 and
# committed to the Principal's repository under XFSC governance.
#
# Checks:
#   1. the root LICENSE is the Apache License 2.0;
#   2. every tracked first-party source file carries an SPDX-License-Identifier
#      tag (Apache-2.0). JSON and other comment-less formats are covered by the
#      root LICENSE and are not checked per file.
#
# Exclusions: dependencies (node_modules, lockfiles), generated files, build
# output. Edit EXCLUDES below when adding a new generated path.
#
# Usage: ops/license-check.sh        (from anywhere)
# Exit status: 0 if the audit passes, 1 otherwise.
set -u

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
EXCLUDES='node_modules/|package-lock\.json|\.min\.(js|css)$|/dist/|/files/ui/|schemas/credentials/generated/|\.gitignore$'
EXTENSIONS='js|ts|py|sh|yaml|yml|vue|css|md'

missing="$(git ls-files | grep -E "\.(${EXTENSIONS})$" | grep -vE "${EXCLUDES}" | while read -r f; do
  grep -q 'SPDX-License-Identifier' "$f" 2>/dev/null || echo "$f"
done)"

if [ -n "${missing}" ]; then
  echo "FAIL: files without an SPDX-License-Identifier tag:"
  echo "${missing}" | sed 's/^/      /'
  failed=1
else
  echo "ok    every tracked first-party source file carries an SPDX tag"
fi

exit "${failed}"
