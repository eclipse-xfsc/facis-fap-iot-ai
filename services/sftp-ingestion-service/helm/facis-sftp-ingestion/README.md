<!-- SPDX-License-Identifier: Apache-2.0 -->
# facis-sftp-ingestion Helm chart

SFTP file ingestion service for the FACIS FAP IoT & AI platform. Polls an
SFTP directory, parses files (JSON / CSV / raw passthrough), wraps records
in a Bronze envelope, and publishes to Kafka.

Supports two runtime modes via `compatibilityMode`.

## Modes

### `compatibilityMode: orce` (default)

The ingestion runtime is owned by the ORCE pod via Node-RED flows under
`services/sftp-ingestion-service/orce/flows/`. This chart's Python
Deployment is scaled to `replicas: 0` and only exists as a rollback fallback.

What this chart renders in `orce` mode:

- `ConfigMap/<fullname>-orce-flows` — bundles the eight flow JSON files
  from `files/orce-flows/`. Source of truth: `services/sftp-ingestion-service/orce/flows/`.
  Run `./sync-flows.sh` from this directory before `helm install/upgrade`.
- `Secret/<orcePodEnv.secretName>` — `facis-sftp-orce-env` by default.
  Holds SFTP_*, INGEST_*, and SFTP_KAFKA_BROKERS for the ORCE pod to consume
  via `envFrom`.
- `Job/<fullname>-orce-flow-deploy` — post-install/upgrade hook. Merges all
  flow JSON via `jq -s 'add'` and POSTs to ORCE Admin API at
  `${orceAdminUrl}/flows` with `Authorization: Bearer ${TOKEN}` and
  `Node-RED-Deployment-Type: full`.

### `compatibilityMode: legacy`

The Python FastAPI poller runs at `replicas: ${replicaCount}`. The ORCE
ConfigMap, Job, and orce-env Secret are NOT rendered.

## ORCE chart prerequisites (cross-chart, deploy-time)

The ORCE Helm chart (separate repo) must be configured to:

1. Reference the SFTP env Secret rendered by this chart:
   ```yaml
   # In the ORCE chart values
   extraEnvFrom:
     - secretRef:
         name: facis-sftp-orce-env
   ```

2. Stage the npm modules `ssh2-sftp-client` and `csv-parse` in
   `services/simulation/orce/Dockerfile`. The entrypoint script copies them
   into `/data/node_modules` on first boot. **A change to either dep
   requires rebuilding the simulation image**, since it's the shared base
   for the ORCE pod (cross-service coupling per design).

3. Mount Kafka mTLS certificates at `/etc/kafka-certs/{ca,tls}.crt` and
   `/etc/kafka-certs/tls.key` for the rdkafka producer.

4. Stay at `replicas: 1`. The flow uses `flow.context` for in-flight tick
   tracking which is not multi-replica safe.

## Deploy order

```sh
# 1. Sync flows into the chart's files/ directory
cd services/sftp-ingestion-service/helm/facis-sftp-ingestion
./sync-flows.sh

# 2. Install/upgrade this chart — renders Secret + ConfigMap.
helm upgrade --install facis-sftp-ingestion . \
  --namespace facis \
  --set sftp.host=sftp.example.com \
  --set sftp.password=$SFTP_PASSWORD \
  --set sftp.knownHostsFile=/etc/sftp-known-hosts/known_hosts \
  --set kafka.brokers="217.160.222.177:31193,217.160.219.79:31186,213.165.77.54:30212"

# 3. Upgrade the ORCE chart to mount the env Secret. ORCE pod restarts
#    and picks up SFTP_* env vars.
helm upgrade orce <orce-chart-path> --reuse-values \
  -f orce-extra-sftp-values.yaml

# 4. Helm post-install Job pushes flows. Watch:
kubectl logs -n facis job/<release>-facis-sftp-ingestion-orce-flow-deploy
```

## Secrets from an external store

The chart renders two Secrets: `<fullname>-credentials` (key `sftp_password`) and the ORCE pod's
environment (`orcePodEnv.secretName`). To read either from a secret store through the External
Secrets Operator instead, turn its rendering off and give its store key:

```yaml
sftp:
  renderSecret: false              # <fullname>-credentials
orcePodEnv:
  renderSecret: false              # the ORCE pod's environment
externalSecrets:
  enabled: true
  secretStoreRef: {kind: SecretStore, name: <your store>}
  credentials:
    remoteKey: <store key holding sftp_password>
  orcePodEnv:
    remoteKey: <store key holding the keys templates/orce-env-secret.yaml renders>
```

Each ExternalSecret copies all the properties of its store key into its Secret. The ORCE pod's
environment also holds plain settings (host, paths, topics): with `orcePodEnv.renderSecret: false`
the store key must hold them too, and the matching values are not read.

Switching a release between the two modes:

- **Moving to the store:** on the upgrade Helm deletes the Secret it rendered and the operator
  creates it again within seconds. Running pods are not affected; a pod started in between waits
  for the Secret.
- **Going back to Secrets from the values:** the operator owns the Secrets it created and gives
  them its own labels, not Helm's, so Helm refuses the upgrade while they exist ("exists and cannot
  be imported"). Delete the ExternalSecrets first and wait for their Secrets to go (running pods
  keep their values), then upgrade with `externalSecrets.enabled: false`, `sftp.renderSecret: true` and `orcePodEnv.renderSecret: true`:
  ```bash
  kubectl delete externalsecret <name> -n <ns> --wait
  kubectl wait --for=delete secret/<name> -n <ns> --timeout=60s
  ```
  Do not use `helm rollback` to a revision from before the store for this: with Helm 4 the
  rollback reports success but removes the ExternalSecrets, and their Secrets with them, and
  leaves the release without Secrets until the next `helm upgrade`; with Helm 3 it fails ("no
  Secret with the name … found") and leaves everything as it was.
- **A release already in store mode** whose Secret shows `app.kubernetes.io/managed-by=Helm`
  (`kubectl get secret <name> -n <ns> --show-labels`): the operator copied those labels from the
  ExternalSecret before the ExternalSecrets gave the Secret its own, and it keeps them after the
  upgrade (seen with operator 2.14.0, also after a forced sync). Delete that Secret once: the
  operator creates it again within seconds with its own labels. Running pods keep their values; a
  pod started in between waits for the Secret.

`values-icam.example.yaml`, next to `values.yaml`, is a complete example of this mode.

## ORCE Admin API token

The post-install Job needs a Bearer token in `facis-orce-admin` (key
`token`). Create once:

```sh
kubectl create secret generic facis-orce-admin \
  --namespace facis \
  --from-literal=token="<token from ORCE Admin API>"
```

## Endpoint paths (BREAKING CHANGE in `orce` mode)

| Concern | Python (legacy) | ORCE | Probe / scrape update |
|---------|-----------------|------|-----------------------|
| Health  | `GET /api/v1/health` | `GET /api/v1/sftp/health` | yes |
| Metrics | `GET /metrics` | `GET /sftp/metrics` | yes |

Reason: the shared ORCE pod already serves `/api/v1/health` and `/metrics`
for the Simulation flow. Namespacing prevents route collision.

## Stackable Kafka 3-broker setup

The `kafka.brokers` value MUST contain all 3 Stackable broker
IP:port pairs, comma-separated. The single bootstrap address disconnects
on metadata refresh because rdkafka can't reach the advertised broker
addresses. Discover current ports via:

```sh
kcat -L -b 212.132.83.222:9093 \
  -X security.protocol=SSL \
  -X ssl.ca.location=$CA \
  -X ssl.certificate.location=$CERT \
  -X ssl.key.location=$KEY
```

NodePorts can change on broker restart; treat re-discovery as a routine
ops task.

## DLQ behaviour change vs Python

Python configured `INGEST_DLQ_TOPIC` but never published to it. ORCE
actively publishes a structured envelope on every parse, publish, archive,
sftp, filter, or uncaught failure. If a downstream consumer was watching
that topic with a different schema expectation, freeze it now. See
`../orce/README.md` for the envelope shape.

## Rollback

```sh
helm upgrade --reuse-values --set compatibilityMode=legacy facis-sftp-ingestion .
```

This scales the Python Deployment back to `replicaCount`. The ORCE flows
remain installed on the ORCE pod but only the Python service polls SFTP.
To remove the ORCE flows as well, set `orceFlowDeploy.enabled=false` and
delete the deployed flow tabs through the ORCE Admin API manually.
