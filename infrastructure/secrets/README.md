<!-- SPDX-License-Identifier: Apache-2.0 -->
# Platform secrets from an external store

Several Secrets of the platform belong to no service chart: they were created by hand with
`kubectl create secret` and are shared by several workloads. This directory takes them from an
external secret store instead, through External Secrets Operator.

```
infrastructure/secrets/
├── README.md                    (this file)
├── chart/                                one ExternalSecret per Secret, optionally the store itself
├── values-icam.example.yaml              example values, IONOS cluster: the Secrets below but the lakehouse's
└── values-icam-stackable.example.yaml    example values, Stackable cluster: the lakehouse credentials
```

The service charts take their own Secrets from the same store with their `externalSecrets` values;
each has a `values-icam.example.yaml` next to its `values.yaml`.

## The Secrets

| Secret | Cluster | Namespace | Keys the store key must hold | Read by |
|---|---|---|---|---|
| `facis-orce-admin` | IONOS | `orce` | `token` | the Kafka broker watcher |
| `facis-orce-admin` | IONOS | `facis` (the service charts' namespace) | `token` | the flow-deploy Jobs of the simulation, SFTP and industrial ingestion charts and of the DSP connector in shared mode |
| `facis-kafka-certs` | IONOS | `orce` | `ca.crt`, `tls.crt`, `tls.key` | the ORCE pod, the Kafka broker watcher, the certificate expiry job |
| `facis-kafka-certs` | IONOS | `facis` | `ca.crt`, `tls.crt`, `tls.key` | the DSP connector's dedicated ORCE |
| `facis-ai-insight-secrets` | IONOS | `orce` | every key of the live Secret (AI Insight settings and secrets) | the shared ORCE pod |
| `facis-dsp-secrets` | IONOS | `orce` | every key of the live Secret (DSP and simulation settings) | the shared ORCE pod; no chart of this repository |
| `facis-lakehouse-credentials` | Stackable | `stackable` | `.env`: the dotenv text with the `FACIS_*` variables | the lakehouse jobs (they read `/config/.env`) |

- **The two shared ORCE Secrets** are known only from the operations runbooks
  (`services/ai-insight-ui/docs/deployment/orce-native-runbook.md`): copy every key of the live
  Secret (`kubectl get secret <name> -n orce -o json`), not only the keys a runbook lists.
- **The lakehouse credentials:** the jobs mount the Secret at `/config` and read `/config/.env`, so
  the Secret holds one key, `.env`. `infrastructure/lakehouse/README.md` creates it with
  `--from-env-file`, which gives one key per variable and no `.env`: check the live Secret before
  writing the store key.
- **Other namespaces:** each entry names its namespace. If the service charts are installed in
  another namespace than `facis`, change those entries (and `secretStore.namespaces`).

Each entry copies every property of its store key into the Secret. An entry with `enabled: false`
gets no ExternalSecret from this chart.

## Install

The Secrets live on two clusters: ORCE and the service charts on the IONOS cluster, the lakehouse
jobs on the Stackable cluster. Install the chart once on each, each release with only its own
cluster's Secrets. On each cluster, the operator (a version that serves the `external-secrets.io/v1`
API) and a store must exist. With the platform's store, name it in `secretStoreRef`:

```bash
# IONOS cluster: every Secret of the table but the lakehouse credentials
helm upgrade --install platform-secrets infrastructure/secrets/chart \
  -f infrastructure/secrets/values-icam.example.yaml -f <your values>

# Stackable cluster: the lakehouse credentials only
helm upgrade --install platform-secrets infrastructure/secrets/chart \
  -f infrastructure/secrets/values-icam-stackable.example.yaml -f <your values>
```

The secret store must be reachable from both clusters. A `ClusterSecretStore` belongs to one
cluster, so each cluster needs its own; both may read the same OpenBao. With Kubernetes
authentication, OpenBao checks the service account's token against one cluster's API server per
auth mount: the Stackable cluster needs an auth mount of its own, and a role on it that allows only
the lakehouse store key.

Without a platform store, the chart can create a `ClusterSecretStore` for OpenBao (or HashiCorp
Vault) with Kubernetes authentication: `secretStore.create: true`, OpenBao's address, the KV mount
and version, the OpenBao role and the service account it binds (see the end of each example file).
The store is limited to the namespaces of the listed entries (enabled or not) and those in
`secretStore.namespaces` (default `facis`, where the service charts read from it); no other
namespace can use it. On the IONOS cluster, add the namespace of every chart that reads from it, the
guard's for one. On the Stackable cluster no service chart reads from it: set
`secretStore.namespaces: []`. Bind the OpenBao role per cluster, to the keys read through that
cluster's store. On the IONOS cluster, that is the platform keys of `values-icam.example.yaml`
(`facis/platform/orce-admin`, `kafka-certs`, `ai-insight` and `dsp`, not the lakehouse key) and
the keys of every service chart that reads from the store (in their `values-icam.example.yaml`:
`facis/guard/*`, `facis/ai-insight-ui/*`, `facis/dsp-connector/*`,
`facis/industrial-ingestion/*`, `facis/sftp-ingestion/*`). A key the role can't read stops that
chart's ExternalSecret, and its Secret is not created. On the Stackable cluster, bind it to
`facis/platform/lakehouse` only.

Rendering fails with a message when an enabled entry has no `remoteKey`, when a Secret is listed
twice in one namespace, when no store is named, when the store to create is incomplete, or when a
value has the wrong type (for example an unquoted number as a store key).

## Moving a hand-made Secret to the store

1. **Write every key of the Secret to its store key,** with the same names (`kubectl get secret
   <name> -n <namespace> -o json` shows them). The operator removes from the Secret any key the
   store key does not hold.
2. Install or upgrade the chart with that entry enabled. The operator takes the existing Secret
   over (it marks it as managed, becomes its owner and gives it this chart's labels) and writes the
   store key's properties into it. Check the ExternalSecret is `SecretSynced`:
   `kubectl get externalsecret -n <namespace>`.
   - The Secret's type cannot change: the entry's `type` (default `Opaque`, what
     `kubectl create secret generic` makes) must be the existing Secret's type.
   - If the store key is missing, the ExternalSecret reports an error and the Secret keeps its
     current data; a Secret that does not exist yet is not created, and the pods that read it wait.
3. From then on, change the value in the store, not with `kubectl`: the operator puts the store's
   value back as soon as the Secret is edited, and reads the store again every `refreshInterval`
   (default one hour). Pods read their Secrets at start, so restart them after a change, but only
   once the Secret holds the new value. Ask the operator to read the store at once, and check the
   ExternalSecret has synced again before restarting (the ExternalSecret has the Secret's name):

   ```bash
   kubectl annotate externalsecret <name> -n <namespace> force-sync="$(date +%s)" --overwrite
   kubectl get externalsecret <name> -n <namespace> \
     -o jsonpath='{.status.refreshTime}{" "}{.status.conditions[?(@.type=="Ready")].reason}{"\n"}'
   ```

   The refresh time must be later than the annotation, with the reason `SecretSynced`. Then check
   the changed key in the Secret (`kubectl get secret <name> -n <namespace> -o jsonpath=...`).
   Runbooks that rotate one of these Secrets with `kubectl patch`, `kubectl apply` or
   `kubectl create secret` no longer apply once it is managed.

## Uninstall, disabling and going back

- `keepOnUninstall` (default `true`): `helm uninstall` leaves the ExternalSecrets, the Secrets they
  own and a store the chart created in place. Running workloads keep working and the Secrets keep
  following the store.
- The same applies on upgrade: an entry set to `enabled: false`, removed or renamed keeps its old
  ExternalSecret, which goes on writing the store's value into the Secret. With the store this chart
  creates, that holds while the ExternalSecret's namespace is still allowed: a removed entry whose
  namespace no other entry uses, and that `secretStore.namespaces` does not list, is refused by the
  store, and its Secret stays as it was. To stop managing a
  Secret, delete its ExternalSecret by hand: `kubectl delete externalsecret <name> -n <namespace>`.
  Its Secret goes with it (the operator owns it); create it again with `kubectl` if it is still
  needed.
- After an uninstall, install the chart again under the same release name: the kept objects
  belong to that release, and Helm refuses to give them to another one.

## Requirements and limits

- The operator owns each Secret (`creationPolicy: Owner`) and gives it this chart's labels, not
  Helm's.
- Only the platform Secrets above are covered; the ingress's TLS Secrets, the monitoring stack's
  credentials and image pull secrets are not.
