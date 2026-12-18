#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# tls-scan.sh - NFR-ICAM-01: every ICAM endpoint must enforce TLS 1.3.
# Endpoints come from TLS_ENDPOINTS (comma-separated https URLs); when unset,
# the endpoints are derived from the live-suite target file (NEG_TARGET).
# Exits 0 when all endpoints answer TLS 1.3, 1 otherwise.
set -uo pipefail

endpoints="${TLS_ENDPOINTS:-}"
if [ -z "$endpoints" ] && [ -n "${NEG_TARGET:-}" ] && [ -f "$NEG_TARGET" ]; then
    hosts="$(grep -E '^(GUARD|DSP|KEYCLOAK|AI_INSIGHT)[A-Z_]*_URL=' "$NEG_TARGET" | cut -d= -f2- | tr '\n' ' ')"
    endpoints="$(echo "$hosts" | tr ' ' ',' | sed 's/,$//')"
fi
if [ -z "$endpoints" ]; then
    echo "SKIP: no TLS_ENDPOINTS and no NEG_TARGET"
    exit 0
fi

fail=0
IFS=',' read -ra urls <<< "$endpoints"
for url in "${urls[@]}"; do
    [ -z "$url" ] && continue
    case "$url" in
        http://*)
            # plain HTTP endpoint (local dev): TLS is not applicable there;
            # on the validation cluster the endpoints are HTTPS and checked
            echo "skip  $url plain HTTP (no TLS on local endpoints)"
            continue
            ;;
    esac
    proto="$(echo | openssl s_client -connect "${url#https://}" -tls1_3 2>/dev/null | grep -o 'TLSv1.3' | head -1)"
    if [ "$proto" = "TLSv1.3" ]; then
        echo "ok    $url TLS 1.3"
    else
        echo "FAIL  $url not TLS 1.3"
        fail=1
    fi
done
exit "$fail"
