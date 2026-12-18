#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Generates the FACIS local test PKI on THIS machine, into certs/generated/
# (git-ignored: keys, certificates and keystores are never committed), and loads
# the NiFi keystore/truststore into the nifi-tls Secret of the local cluster.
#
# The CA is name-constrained to localhost (DNS:localhost, 127.0.0.1, ::1), so
# even a leaked CA key cannot sign certificates for any other domain.
#
# Usage: ./generate-local-certs.sh [kube-context]     (default: $KUBE_CONTEXT or the current context)
# Then:   kubectl apply -f ../nifi-local-kind.yaml
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT="${SCRIPT_DIR}/generated"
CONTEXT="${1:-${KUBE_CONTEXT:-$(kubectl config current-context 2>/dev/null || echo kind-facis)}}"
STORE_PASS=changeit

mkdir -p "$OUT"
cd "$OUT"

cat > ca.cnf <<'EOF'
[req]
distinguished_name = dn
x509_extensions = v3_ca
[dn]
[v3_ca]
basicConstraints = critical, CA:TRUE, pathlen:0
keyUsage = critical, keyCertSign, cRLSign
nameConstraints = critical, @nc
[nc]
# IP name constraints in CIDR form: 127.0.0.1/32 and ::1/128
permitted;DNS.1 = localhost
permitted;IP.1 = 127.0.0.1/255.255.255.255
permitted;IP.2 = ::1/ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff
EOF

cat > server.ext <<'EOF'
basicConstraints = CA:FALSE
keyUsage = critical, digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = DNS:localhost, IP:127.0.0.1, IP:::1
EOF

echo "[1/4] Local test CA (name-constrained to localhost)"
openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
  -keyout local-test-ca.key -out local-test-ca.crt \
  -subj "/CN=FACIS local test CA" -config ca.cnf

echo "[2/4] NiFi server certificate (CN=localhost, SAN localhost/127.0.0.1/::1)"
openssl req -newkey rsa:2048 -nodes \
  -keyout nifi-server.key -out nifi-server.csr -subj "/CN=localhost"
openssl x509 -req -in nifi-server.csr \
  -CA local-test-ca.crt -CAkey local-test-ca.key -CAcreateserial \
  -days 825 -out nifi-server.crt -extfile server.ext
openssl verify -CAfile local-test-ca.crt nifi-server.crt

echo "[3/4] Keystore and truststore (password: ${STORE_PASS})"
openssl pkcs12 -export -out nifi-keystore.p12 \
  -inkey nifi-server.key -in nifi-server.crt -certfile local-test-ca.crt \
  -name nifi -passout "pass:${STORE_PASS}"
openssl pkcs12 -export -out nifi-truststore.p12 \
  -in local-test-ca.crt -nokeys -name local-test-ca -passout "pass:${STORE_PASS}"

echo "[4/4] nifi-tls Secret in cluster ${CONTEXT}"
kubectl --context "$CONTEXT" create namespace nifi --dry-run=client -o yaml | kubectl --context "$CONTEXT" apply -f -
kubectl --context "$CONTEXT" -n nifi create secret generic nifi-tls \
  --from-file=keystore.p12=nifi-keystore.p12 \
  --from-file=truststore.p12=nifi-truststore.p12 \
  --dry-run=client -o yaml | kubectl --context "$CONTEXT" apply -f -

echo
echo "Done. Generated files are in ${OUT} (git-ignored, never commit them)."
echo "CA name constraints:"
openssl x509 -in local-test-ca.crt -noout -text | grep -A4 "Name Constraints"
echo "Next: kubectl --context ${CONTEXT} apply -f ../nifi-local-kind.yaml"
echo "To trust https://localhost:8443 natively: ./install-trust-ca.sh"
