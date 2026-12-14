#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# The wiring tier of the negative suite: starts the real ORCE image with a
# service's flows (from its Helm chart) and stub dependencies, plays the cases,
# and always removes the containers it started.
#
# Usage: ops/negative/wiring/run.sh [guard|connector|all]     (default: all)
# Needs: Docker (the image is linux/amd64: emulated on arm64), Node.js 20+, openssl, Helm
#        (each service's environment is rendered from its chart).
# Env:   ORCE_IMAGE               another image (default: the release the charts pin)
#        WIRING_READY_TIMEOUT_MS  how long a container may take to start its flows
#        STUB_BIND                the address the stubs listen on (default 0.0.0.0
#                                 on Linux, where containers reach the host through
#                                 the Docker bridge, 127.0.0.1 elsewhere)
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
case "${1:-all}" in
    guard) services=(guard) ;;
    connector) services=(connector) ;;
    all) services=(guard connector) ;;
    *) echo "usage: $0 [guard|connector|all]" >&2; exit 2 ;;
esac
for t in docker node openssl helm; do command -v "$t" >/dev/null || { echo "missing: $t" >&2; exit 2; }; done

export NEGSUITE_WIRING_RUN="negsuite-wiring-$$-$(date +%s)"
work="$(mktemp -d)"
pid=""
cleanup() {
    [ -z "${pid}" ] || kill -TERM "${pid}" 2>/dev/null || true
    local ids
    ids="$(docker ps -aq --filter "label=negsuite-wiring=${NEGSUITE_WIRING_RUN}" 2>/dev/null || true)"
    [ -z "${ids}" ] || docker rm -f ${ids} >/dev/null 2>&1 || true
    rm -rf "${work}"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

image="$(node -p "require('${here}/harness/orce.js').IMAGE")"
if ! docker image inspect "${image}" >/dev/null 2>&1; then
    echo "pulling ${image}"
    docker pull --platform linux/amd64 "${image}" >/dev/null
fi

rc=0
for s in "${services[@]}"; do
    echo "== ${s}"
    # the spec runs in this one process (no --test): a signal stops it, its stubs and their children at once
    node --test-reporter=spec --test-reporter-destination=stdout \
        --test-reporter=tap --test-reporter-destination="${work}/${s}.tap" "${here}/${s}.spec.js" &
    pid=$!
    wait "${pid}" || rc=1
    pid=""
    # a known gap that passes fails the run (strict, as in the live tier)
    "${here}/../closed-gaps.sh" "${work}/${s}.tap" || rc=1
done
exit "${rc}"
