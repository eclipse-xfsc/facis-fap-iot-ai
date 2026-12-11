#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Bundles the QR code library into the chart (files/vendor/qrcode.js), from the
# versions package-lock.json pins. The login provider loads that file: nothing
# is downloaded when the pod starts.
# Usage: build.sh            write the bundle
#        build.sh --check    exit 1 if the committed bundle differs (CI)
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
out="${here}/../../helm/facis-guard/files/vendor/qrcode.js"
work="$(mktemp -d)"; trap 'rm -rf "${work}"' EXIT
cp "${here}/package.json" "${here}/package-lock.json" "${here}/qrcode-entry.js" "${work}/"
(cd "${work}" && npm ci --no-audit --no-fund --silent)
{
    echo "/* Built by services/guard/orce/vendor/build.sh, do not edit."
    echo "qrcode $(node -p "require('${work}/node_modules/qrcode/package.json').version"):"
    cat "${work}/node_modules/qrcode/license"
    echo "dijkstrajs $(node -p "require('${work}/node_modules/dijkstrajs/package.json').version"):"
    grep -v '^```' "${work}/node_modules/dijkstrajs/LICENSE.md"
    echo "*/"
    (cd "${work}" && npx esbuild qrcode-entry.js --bundle --platform=node --format=cjs --log-level=error)
} > "${work}/qrcode.js"
# the bundle is MIT (qrcode, dijkstrajs), not Apache-2.0: tag it MIT
sed -i '1i // SPDX-License-Identifier: MIT' "${work}/qrcode.js"
if [ "${1:-}" = --check ]; then
    cmp -s "${work}/qrcode.js" "${out}" || { echo "${out} is not what build.sh builds: run it and commit the result" >&2; exit 1; }
    echo "the bundled QR code library matches package-lock.json"
else
    mkdir -p "$(dirname "${out}")" && cp "${work}/qrcode.js" "${out}" && echo "wrote ${out} ($(wc -c < "${out}") bytes)"
fi
