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
| `nifi-local-kind.yaml` | Local acceptance test (TC-SSO-001): a standalone `apache/nifi` 2.x pod on a kind cluster with OIDC login through the FACIS guard (`facis-nifi` client, discovery `http://localhost:8444/.well-known/openid-configuration`). A `socat` sidecar forwards the pod's `127.0.0.1:8444` to the kind gateway so the OIDC back-channel reaches the host's `svc/guard-edge` port-forward. Apply with `kubectl apply -f k8s/nifi/nifi-local-kind.yaml`, then `kubectl -n nifi port-forward svc/nifi 8443:8443` and open `https://localhost:8443/nifi/` |
| `certs/local-test-ca.crt` | Local test CA (nothing to do with production) that signs the NiFi test server certificate. Preferred: run `certs/install-trust-ca.sh` once per machine to install it into the OS trust store, then `https://localhost:8443` is trusted natively with no per-browser setup. Manual fallback: import it once into your browser's trusted root CAs (Firefox: Settings → Privacy & Security → Certificates → Import; Chrome/Chromium on Linux: `certutil -d sql:$HOME/.pki/nssdb -A -t "C,," -n facis-local-test-ca -i k8s/nifi/certs/local-test-ca.crt`). `certs/nifi-keystore.p12` / `certs/nifi-truststore.p12` are mounted by the manifest (password `changeit`); `certs/local-test-ca.key` only exists to re-issue the test certificate |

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

## Local HTTPS trust (kind acceptance test)

The standalone local NiFi pod serves `https://localhost:8443/nifi/` with a
certificate signed by the local test CA in `certs/`. To make browsers trust
it natively, with no per-browser configuration, install the CA into the
operating system trust store once per machine:

```bash
services/simulation/k8s/nifi/certs/install-trust-ca.sh
```

The script covers Linux (system store plus the NSS database used by
Firefox/Chromium), macOS (system keychain) and Windows (root store). Restart
the browser afterwards.
