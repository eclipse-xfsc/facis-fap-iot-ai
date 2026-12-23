#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# tls-scan.sh - NFR-ICAM-01: every ICAM endpoint must enforce TLS 1.3:
# TLS 1.3 accepted AND TLS 1.2 refused.
# Endpoints come from TLS_ENDPOINTS (comma-separated URLs); when unset, they
# are derived from the live-suite target file (NEG_TARGET). Plain-HTTP
# endpoints (local dev) are reported as skipped, not passed.
# With no endpoint at all, prints "SKIP: ..." and exits 0 (the hub shows the
# row as skip, not pass).
# Exits 0 when all HTTPS endpoints enforce TLS 1.3, 1 otherwise.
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
https_count=0
IFS=',' read -ra urls <<< "$endpoints"
for url in "${urls[@]}"; do
    [ -z "$url" ] && continue
    case "$url" in
        http://*)
            echo "skip  $url plain HTTP (no TLS on local endpoints)"
            continue
            ;;
    esac
    # parse host and port: default 443, strip scheme, path and trailing slash
    host="${url#https://}"; host="${host%%/*}"; host="${host%%:*}"
    port="${url#https://}"; port="${port%%/*}"
    case "$port" in *:*) port="${port##*:}" ;; *) port=443 ;; esac
    https_count=$((https_count + 1))
    # a negotiated session prints "New, TLSv1.x"; a refused handshake prints
    # "New, (NONE)"; an unreachable host prints no "New," line at all
    out13="$(echo | openssl s_client -connect "$host:$port" -servername "$host" -tls1_3 2>&1)"
    out12="$(echo | openssl s_client -connect "$host:$port" -servername "$host" -tls1_2 2>&1)"
    t13="$(printf '%s' "$out13" | grep -cE '^New, TLSv1\.3')"
    t12="$(printf '%s' "$out12" | grep -cE '^New, TLSv1\.2')"
    if ! getent hosts "$host" >/dev/null 2>&1; then
        echo "FAIL  $host does not resolve"
        fail=1
    elif printf '%s' "$out13" | grep -qE 'Connection refused|timed out|No route|network is unreachable'; then
        echo "FAIL  $host:$port unreachable"
        fail=1
    elif [ "$t13" -ge 1 ] && [ "$t12" -eq 0 ]; then
        echo "ok    $host:$port TLS 1.3 enforced (1.2 refused)"
    else
        echo "FAIL  $host:$port TLS 1.3 not enforced (1.3 negotiated: $t13, 1.2 negotiated: $t12)"
        fail=1
    fi
done
if [ "$https_count" -eq 0 ]; then
    echo "SKIP: only plain-HTTP endpoints, no TLS to check"
fi
exit "$fail"
