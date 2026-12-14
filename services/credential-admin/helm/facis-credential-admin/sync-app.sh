#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copies the app (services/credential-admin/app) into the chart's files/app,
# which the chart mounts into a stock Node image: there is no image of its own
# to build. Run it after any change to the app, before packaging or installing
# the chart. With --check, it changes nothing and fails if the copy is stale.
set -Eeuo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
src="${here}/../../app"
dest="${here}/files/app"
[ -d "${src}" ] || { echo "error: ${src} not found" >&2; exit 1; }
if [ "${1:-}" = "--check" ]; then
    diff -r "${src}" "${dest}" >/dev/null || { echo "FAIL: ${dest} differs from ${src}: run $0" >&2; exit 1; }
    echo "ok: the chart's copy of the app is current"
    exit 0
fi
rm -rf "${dest}"
mkdir -p "${dest}"
cp -R "${src}/." "${dest}/"
echo "copied ${src} to ${dest}"
