<!-- SPDX-License-Identifier: Apache-2.0 -->
# facis-guard chart

Installs the guard: Ory Hydra and its PostgreSQL, the login provider (ORCE with the flow of
`services/guard/orce/flows`, copied here by `sync-flows.sh`), the policy engine (OPA), the client
registration Job, the ingress and the network policies. What the guard does, how to deploy it and
how to test it: [`services/guard/README.md`](../../README.md).

| Resource | Purpose |
|---|---|
| `<release>-hydra` (Deployment, ConfigMap) | Authorization server; schema migrations run before each start |
| `<release>-hydra-public` / `-hydra-admin` (Services) | Public OAuth2 endpoints (ingress) / admin API (login provider and Job only) |
| `<release>-postgres` (StatefulSet, Service) | Hydra's database (`postgres.enabled=false` for an external one) |
| `<release>-login` (Deployment, Service, ConfigMaps) | Login provider. The flow file is written from the release at every start; ORCE's editor and admin API are off |
| `<release>-policy` (Deployment, Service) | OPA serving the bundle ConfigMap `policyEngine.bundleConfigMap` |
| `<release>-clients` (Job, hook) | Creates or updates the OAuth2 clients of `clients` |
| `<release>` (Ingress) | `/oauth2/`, `/.well-known/`, `/userinfo`, `/guard/login`, `/guard/login/status`, `/guard/consent`, `/guard/logout`, `/guard/error` |

All values are described in `values.yaml`. Images are pinned by digest.

## Secrets from an external store

By default the chart renders its three Secrets from the values. With External Secrets Operator in
the cluster (a version that serves the `external-secrets.io/v1` API), it can render
ExternalSecrets in their place:

```yaml
externalSecrets:
  enabled: true
  secretStoreRef: { kind: SecretStore, name: <your store> }
  hydra:         { remoteKey: <store key> }   # properties: system-secret, dsn
  postgres:      { remoteKey: <store key> }   # property:   password
  loginProvider: { remoteKey: <store key> }   # property:   admin-token
```

Each entry with a `remoteKey` copies every property of that store key into the Secret
(`<fullname>-hydra`, `<fullname>-postgres`, `<fullname>-login`, or the name given in
`existingSecrets`), and the chart no longer renders that Secret nor reads its value
(`hydra.systemSecret`, `postgres.password`, `loginProvider.adminToken`). `<fullname>` is
`fullnameOverride` when set; otherwise the release name when it contains the chart name
(`facis-guard`, or `nameOverride`), and `<release>-<chart name>` when it does not. An entry left
empty keeps today's behaviour for that part; at least one entry needs a key.

- **The `dsn` is yours to write.** It carries the database password, so the chart cannot build it
  from the values. With the chart's own PostgreSQL it is
  `postgres://<postgres.user>:<password>@<fullname>-postgres:5432/<postgres.database>?sslmode=disable`,
  with the password percent-encoded and equal to the `password` property of the `postgres` key.
- **PostgreSQL from the store means Hydra from the store** (or from `existingSecrets.hydra`).
  While the hydra Secret comes from the values, the chart builds its `dsn` from
  `postgres.password`: it refuses when that value is empty, and a value left there is used as it
  is, whatever the store holds.
- **`admin-token` must exist** in the `loginProvider` key: the login provider waits for it.
- **A change in the store needs a restart.** The Secret is read again every `refreshInterval`, but
  the pods read it at start. PostgreSQL also keeps the password it was first started with: change
  it in the database as well.
- **Moving to the store:** on the upgrade Helm deletes the Secret it rendered and the operator
  creates it again within seconds. Running pods are not affected; a pod started in between waits
  for the Secret.
- **Going back to Secrets from the values:** the operator owns the Secrets it created and gives
  them its own labels, not Helm's, so Helm refuses the upgrade while they exist ("exists and cannot
  be imported"). Delete the ExternalSecrets first and wait for their Secrets to go (running pods
  keep their values), then upgrade with `externalSecrets.enabled: false` (or the entries' `remoteKey` emptied):
  ```bash
  kubectl delete externalsecret <name> -n <ns> --wait
  kubectl wait --for=delete secret/<name> -n <ns> --timeout=60s
  ```
  Do not use `helm rollback` to a revision from before the store for this: with Helm 4 the
  rollback reports success but removes the ExternalSecrets, and their Secrets with them, and
  leaves the release without Secrets until the next `helm upgrade`; with Helm 3 it fails ("no
  Secret with the name … found") and leaves everything as it was.
- **Uninstall** removes the ExternalSecrets and their Secrets.

`values-icam.example.yaml`, next to `values.yaml`, is a complete example of this mode.

No secret store is needed to keep secrets out of the values: create the Secrets with `kubectl`
before installing and name them in `existingSecrets`.
