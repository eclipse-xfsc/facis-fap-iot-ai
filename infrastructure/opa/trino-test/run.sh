#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Checks facis.trino with a real Trino: starts Trino and OPA in containers that
# listen on 127.0.0.1 only, creates the lakehouse without access control, restarts
# Trino with OPA, then runs trino-test/check.py (the users of the example deployment
# data and the statements of infrastructure/lakehouse). Stops what it started.
#
# Usage: infrastructure/opa/trino-test/run.sh
# Needs: docker, opa, python3. TRINO_IMAGE and OPA_IMAGE select other versions; PORT
# (default 18080) is Trino's local port. Trino runs without login: the user name of the
# request header is taken as is, which only suits a throw-away test.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
opa_dir="$(dirname "${here}")"
trino_image="${TRINO_IMAGE:-trinodb/trino:477}"
opa_image="${OPA_IMAGE:-openpolicyagent/opa:1.22.0}"
port="${PORT:-18080}"
name=trino-policy-test
work="$(mktemp -d)"
cleanup() { docker stop "${started[@]}" >/dev/null 2>&1 || true; }
started=()
trap cleanup EXIT

mkdir -p "${work}/etc/catalog" "${work}/policy"
opa build "${opa_dir}/bundle" "${opa_dir}/fixtures/deployment-data" -o "${work}/policy/bundle.tar.gz"
cat > "${work}/etc/config.properties" <<EOF
coordinator=true
node-scheduler.include-coordinator=true
http-server.http.port=8080
discovery.uri=http://localhost:8080
hide-inaccessible-columns=true
EOF
printf 'node.environment=test\nnode.id=policy-test\nnode.data-dir=/tmp/trino\n' > "${work}/etc/node.properties"
cat > "${work}/etc/jvm.config" <<EOF
-server
-Xmx2G
--add-modules=jdk.incubator.vector
--enable-native-access=ALL-UNNAMED
EOF
cat > "${work}/etc/catalog/fap-iotai-stackable.properties" <<EOF
connector.name=iceberg
iceberg.catalog.type=TESTING_FILE_METASTORE
hive.metastore.catalog.dir=local:///warehouse
fs.native-local.enabled=true
local.location=/lake
iceberg.allowed-extra-properties=write.metadata.delete-after-commit.enabled,write.metadata.previous-versions-max
iceberg.expire-snapshots.min-retention=0s
EOF
cp -r "${work}/etc" "${work}/etc-seed"
uri=http://127.0.0.1:8181/v1/data/facis/trino
# as the Stackable operator writes it, with the overrides of
# infrastructure/stackable/trino-opa-authorization.yaml (BATCH_MASKS= leaves one out)
cat > "${work}/etc/access-control.properties" <<EOF
access-control.name=opa
opa.policy.uri=${uri}/allow
opa.policy.batched-uri=${uri}/batch
opa.policy.row-filters-uri=${uri}/rowFilters
opa.policy.column-masking-uri=${uri}/columnMask
${BATCH_MASKS-opa.policy.batch-column-masking-uri=${uri}/batchColumnMasks}
opa.allow-permission-management-operations=false
EOF
chmod -R a+rX "${work}"

mkdir -m 777 "${work}/lake"
trino() { # trino NAME ETC
    docker run -d --rm --name "$1" -p "127.0.0.1:${port}:8080" \
        --security-opt label=disable -v "$2:/etc/trino:ro" -v "${work}/lake:/lake" "${trino_image}" >/dev/null
    started+=("$1")
    for _ in $(seq 1 90); do
        curl -fsS "http://127.0.0.1:${port}/v1/info" 2>/dev/null | grep -q '"starting":false' && return 0
        sleep 2
    done
    docker logs "$1" 2>&1 | tail -20
    return 1
}

echo "== the lakehouse, without access control"
trino "${name}-seed" "${work}/etc-seed"
python3 -B "${here}/check.py" seed "http://127.0.0.1:${port}"
docker stop "${name}-seed" >/dev/null

echo "== with the policy"
trino "${name}-trino" "${work}/etc"
# in Trino's network namespace: the policy engine is on no other address
docker run -d --rm --name "${name}-opa" --network "container:${name}-trino" --security-opt label=disable \
    -v "${work}/policy:/policy:ro" "${opa_image}" run --server --addr 127.0.0.1:8181 --log-level error \
    --set decision_logs.console=true -b /policy/bundle.tar.gz >/dev/null
started+=("${name}-opa")
sleep 2
status=0
python3 -B "${here}/check.py" check "http://127.0.0.1:${port}" || status=1
docker logs "${name}-opa" > "${work}/decisions.log" 2>&1 || true
echo "decisions of the policy engine: ${work}/decisions.log"
exit "${status}"
