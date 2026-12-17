<!-- SPDX-License-Identifier: Apache-2.0 -->
# NiFi Kubernetes Resources

Supplementary K8s manifests for the Stackable-managed NiFi cluster.

NiFi itself is deployed and managed by the **Stackable NiFi Operator**. These manifests handle FACIS-specific provisioning that the operator does not cover, namely the Trino JDBC driver required by the Kafka → Bronze ingestion pipeline.

## Files

| File | Purpose |
|---|---|
| `nifi-jdbc-provisioner.yaml` | Job that downloads the Trino JDBC driver and stores it in a PVC |
| `nifi-jdbc-pvc.yaml` | PersistentVolumeClaim for the JDBC driver (survives pod restarts) |
| `nifi-jdbc-volume-patch.yaml` | Stackable NiFi cluster patch to mount the PVC into NiFi pods |
| `nifi-oidc-patch.yaml` | Stackable NiFi cluster patch that switches the NiFi UI login to OIDC via the FACIS guard (TC-SSO-001) |
| `nifi-local-kind.yaml` | Local acceptance test (TC-SSO-001): a standalone `apache/nifi` 2.x pod on a kind cluster with OIDC login through the FACIS guard (`facis-nifi` client, discovery `http://localhost:8444/.well-known/openid-configuration`). A `socat` sidecar forwards the pod's `127.0.0.1:8444` to the kind gateway so the OIDC back-channel reaches the host's `svc/guard-edge` port-forward. Prerequisite: `certs/generate-local-certs.sh` (creates the `nifi-tls` Secret this pod mounts). Two placeholders are set per machine with `sed` before applying: `KIND_GATEWAY` (from `docker network inspect kind | jq -r '.[0].IPAM.Config[].Gateway' | grep -E '^[0-9]+\.' | head -1`) and `INITIAL_ADMIN_DID` (the wallet holder DID; the stub wallet's is `did:key:z6MkLocalTestHolder`, a real wallet's is read from `nifi-user.log` after a refused login: `identity[did:jwk:...]`). See "Local kind test" below |
| `certs/generate-local-certs.sh` | Generates the local test PKI **per machine** into `certs/generated/` (git-ignored: keys, certificates and keystores are never committed) and loads the NiFi keystore/truststore into the `nifi-tls` Secret. The CA is name-constrained to `localhost` (DNS:localhost, 127.0.0.1, ::1), so even a leaked CA key cannot sign certificates for any other domain. Run it before applying `nifi-local-kind.yaml` |
| `certs/install-trust-ca.sh` | Installs the generated CA (`certs/generated/local-test-ca.crt`) into the OS trust store, so browsers trust `https://localhost:8443` natively with no per-browser setup. Manual fallback: import that file once into your browser's trusted root CAs (Firefox: Settings → Privacy & Security → Certificates → Import; Chrome/Chromium on Linux: `certutil -d sql:$HOME/.pki/nssdb -A -t "C,," -n facis-local-test-ca -i k8s/nifi/certs/generated/local-test-ca.crt`) |

## Usage

```bash
# 1. Create the PVC for JDBC driver storage
kubectl apply -f k8s/nifi/nifi-jdbc-pvc.yaml

# 2. Run the provisioner job (downloads trino-jdbc-467.jar)
kubectl apply -f k8s/nifi/nifi-jdbc-provisioner.yaml

# 3. Wait for completion
kubectl wait --for=condition=complete job/nifi-jdbc-provisioner -n stackable --timeout=120s

# 4. Patch the Stackable NiFi cluster to mount the JDBC volume
#    (See nifi-jdbc-volume-patch.yaml for instructions)

# 5. Configure the ingestion pipeline
python infrastructure/lakehouse/setup_nifi.py --env-file .env.cluster
```

## Automated Alternative

Use the provisioning script for a single-command setup:

```bash
infrastructure/lakehouse/provision_nifi_jdbc.sh
```

## Local kind test (TC-SSO-001)

The local kind recipe below is **Linux only** (`setsid`, `kubectl port-forward --address`
with the kind gateway; on Docker Desktop/macOS the extra address is refused).

From the repository root, with the guard running (level 1 or 2, `services/guard/local/README.md`):

```bash
GW=$(docker network inspect kind | jq -r '.[0].IPAM.Config[].Gateway' | grep -E '^[0-9]+\.' | head -1)
services/simulation/k8s/nifi/certs/generate-local-certs.sh          # PKI + nifi-tls Secret
sed -e "s/KIND_GATEWAY/$GW/" -e "s/INITIAL_ADMIN_DID/did:key:z6MkLocalTestHolder/" \
  services/simulation/k8s/nifi/nifi-local-kind.yaml | kubectl apply -f -
# the guard's port-forward must also listen on the gateway address for the back-channel
setsid kubectl -n guard-local port-forward --address 127.0.0.1,$GW svc/guard-edge 8444:8080 &
# kubectl port-forward to NiFi stops after a connection error (NiFi speaks HTTPS): loop it
setsid bash -c 'while true; do kubectl -n nifi port-forward deploy/nifi 8443:8443; sleep 1; done' &
# wait for boot (the start line goes to nifi-app.log in the pod, not always to the container log)
until kubectl -n nifi exec deploy/nifi -c nifi -- grep -q 'Started Application' /opt/nifi/nifi-current/logs/nifi-app.log 2>/dev/null; do sleep 5; done
```

Then open `https://localhost:8443/nifi/` (login starts at `/nifi-api/oauth2/authorization/consumer`)
and present with the wallet **within 60 seconds**: NiFi keeps a login in progress for
`Duration.ofSeconds(60)` only (not configurable in 2.1.0), while the guard allows 5 minutes,
so a slower wallet login ends in `authorization_request_not_found`. Never reload a
`.../oidc/callback?code=...` URL: it is single-use and bound to the login session. NiFi reads
the initial admin identity only on first start: to change `INITIAL_ADMIN_DID`, recreate the
namespace (`kubectl delete ns nifi` and apply again).

## Local HTTPS trust (kind acceptance test)

The standalone local NiFi pod serves `https://localhost:8443/nifi/` with a
certificate signed by a local test CA generated on your machine (never
committed). To make browsers trust it natively, with no per-browser
configuration, generate the PKI and install the CA into the operating
system trust store once per machine:

```bash
services/simulation/k8s/nifi/certs/generate-local-certs.sh   # also creates the nifi-tls Secret
services/simulation/k8s/nifi/certs/install-trust-ca.sh
```

The install script covers Linux (system store plus the NSS database used by
Firefox/Chromium), macOS (system keychain) and Windows (root store). Restart
the browser afterwards. The CA carries name constraints (localhost only), so
it cannot vouch for any other site; if a CA key ever leaks, remove the
"facis-local-test-ca" entry from the trust store and re-run both scripts.
