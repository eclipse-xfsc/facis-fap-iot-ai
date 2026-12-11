#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Starts walt.id's web wallet on http://localhost:7106, able to reach the local
# W-Stack and trusting its CA. Start it after the W-Stack.
# Usage: infrastructure/wstack/local/walt-id/up.sh          start
#        infrastructure/wstack/local/walt-id/up.sh down     stop and remove
# Settings: as up.sh of the W-Stack (settings.example.env).
set -Eeuo pipefail
# shellcheck source=../lib.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/lib.sh"
here="${LOCAL_DIR}/walt-id"
export WALT_CONFIG="${WSTACK_STATE_DIR}/walt-id" WALT_CA="${WSTACK_STATE_DIR}/ca/cacerts.p12" WALT_NETWORK="${WSTACK_NETWORK}"
if [ "${1:-}" = down ]; then docker compose -f "${here}/compose.yaml" down; exit 0; fi
[ -z "${1:-}" ] || { echo "FAIL: unknown argument '${1}' (expected nothing or down)" >&2; exit 2; }
for t in docker node; do command -v "${t}" >/dev/null || { echo "FAIL: missing tool: ${t}" >&2; exit 1; }; done
check_node_ip || exit 1
[ -n "$(node_ip)" ] || { echo "FAIL: start the W-Stack first (docker start ${WSTACK_NODE})" >&2; exit 1; }
[ -f "${WALT_CA}" ] || { echo "FAIL: no ${WALT_CA}: the W-Stack's up.sh makes it" >&2; exit 1; }

mkdir -p "${WALT_CONFIG}"; chmod 755 "${WALT_CONFIG}"
conf() { cat > "${WALT_CONFIG}/$1"; chmod 644 "${WALT_CONFIG}/$1"; }
conf _features.conf <<'CONF'
enabledFeatures = [ auth ]
disabledFeatures = [ transaction-data-profiles ]
CONF
conf web.conf <<'CONF'
webHost = "0.0.0.0"
webPort = 7006
CONF
conf wallet-service.conf <<'CONF'
publicBaseUrl = "http://localhost:7006"
CONF
# the W-Stack has a private address
conf network-fetch-guard.conf <<'CONF'
allowLoopback = false
allowPrivateNetworks = true
trustedHostSuffixes = []
CONF
# the key that signs this local wallet's own sessions: made once, kept in the state directory
if [ ! -f "${WALT_CONFIG}/auth.conf" ]; then
    node -e '
      const k = require("crypto").generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" });
      console.log("signingKey = " + JSON.stringify({ type: "jwk", jwk: k }) + "\ntokenExpiry = \"PT24H\"");' | conf auth.conf
fi
docker compose -f "${here}/compose.yaml" up -d
for _ in $(seq 1 60); do
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://localhost:7006/ || true)"
    [ "${code}" != 000 ] && break
    sleep 2
done
[ "${code}" != 000 ] || { echo "FAIL: the wallet API does not answer: docker compose -f ${here}/compose.yaml logs wallet-api" >&2; exit 1; }
did "walt.id wallet on http://localhost:7106 (register any e-mail and password: they stay on this machine)"
