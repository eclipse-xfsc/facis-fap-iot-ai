#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# The test issuer's page on http://localhost:8086 (Ctrl-C to stop): choose a
# credential, receive it in a wallet, see it issued.
# Usage: infrastructure/wstack/local/issuer/ui.sh
# Settings: as up.sh (settings.example.env), or WSTACK_CONTEXT. UI_PORT: default 8086.
set -Eeuo pipefail
# shellcheck source=../lib.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/lib.sh"
require_local_context
port="${UI_PORT:-8086}"
"${K[@]}" -n "${TENANT_NS}" get svc local-issuer >/dev/null 2>&1 || { echo "no test issuer: run ${LOCAL_DIR}/issuer/deploy.sh" >&2; exit 1; }
echo "issuing page: http://localhost:${port}   (Ctrl-C to stop)"
exec "${K[@]}" -n "${TENANT_NS}" port-forward --address 127.0.0.1 svc/local-issuer "${port}:8080"
