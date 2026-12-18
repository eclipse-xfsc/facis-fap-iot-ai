<!-- SPDX-License-Identifier: Apache-2.0 -->
# Local W-Stack on kind

The OCM W-Stack (issuer, verifier, status lists, signer and their infrastructure) on a one-node
kind cluster on your machine, installed from the charts of
[eclipse-xfsc/deployment](https://github.com/eclipse-xfsc/deployment) at the commit pinned in
[`../wstack-images.lock.tsv`](../wstack-images.lock.tsv), with one tenant whose DID is
`did:web:<tenant>.<zone>`. It is what the guard's level-2 test runs against
([`services/guard/local/README.md`](../../../services/guard/local/README.md), Part B): a test
wallet receives an SD-JWT VC from this issuer and presents it to this verifier.

Local tests only: self-signed and local-CA certificates, dev-sized databases, the workarounds
listed below. It is not a deployment guide; on a real cluster the W-Stack comes from the XFSC
ApplicationSets or the Easy Stack Builder.

All paths below are from the repository root.

## 0. Prerequisites

| What | Why |
|---|---|
| Docker Engine 20.10+, kind 0.20+, kubectl, helm 4, jq, curl, openssl, python3 | the scripts |
| About 10 GiB of free memory | the node runs some 25 containers, Cassandra and Postgres among them |
| `fs.inotify.max_user_instances` ≥ 1024 | with the default 128 the containers run out of inotify instances and fail at random: `sudo sysctl fs.inotify.max_user_instances=1024` (persist it in `/etc/sysctl.d/`) |
| A clone of `eclipse-xfsc/deployment` at the pinned commit | the charts |
| Internet access | images from the public XFSC registry and Docker Hub, chart dependencies, the Calico manifest |

**Apple silicon (arm64).** Five of the W-Stack's images exist for amd64 only: the issuance service,
the status list service, the pre-authorization bridge, the dummy content signer and the universal
resolver's transmute driver. On an arm64 machine their pods don't start by themselves. What works
locally is to load each image into the node by the digest of its amd64 manifest and set its pull
policy to `IfNotPresent`: it then runs under emulation. `up.sh --check` warns when the Docker engine
isn't amd64.

The `deployment` clone goes next to this repository by default (`DEPLOYMENT_DIR` to change it),
checked out at the commit on the first line of the lock file:

```bash
git clone https://github.com/eclipse-xfsc/deployment.git ../deployment
git -C ../deployment checkout "$(sed -n '1s/^# deployment @ \([0-9a-f]*\).*/\1/p' infrastructure/wstack/wstack-images.lock.tsv)"
```

`up.sh` refuses another commit (`ALLOW_UNPINNED=1` to deploy one knowingly): `deployment`'s main
branch moves almost daily and changes chart versions.

## 1. Settings

```bash
cp infrastructure/wstack/local/settings.example.env infrastructure/wstack/local/settings.env   # ignored by git
```

Nothing is required. The setting that matters is **`WSTACK_ZONE`**, a wildcard DNS zone whose
names resolve to the node's address: wallets, the guard and the W-Stack's own services all reach
the tenant as `<TENANT>.<WSTACK_ZONE>` (default tenant `connector`).

**Without it**, `up.sh` creates the cluster first, reads the node's address and uses
`<address>.sslip.io`, a public wildcard DNS name that resolves to that address with no setup. It
keeps the zone and the address in `$WSTACK_STATE_DIR/zone.env`: later runs and `resume.sh` use
the same, and refuse to run if the node comes back with another address.

**With your own zone**, set `WSTACK_ZONE` (and `WSTACK_NODE_IP` to the address it resolves to);
create the cluster first to learn the address, `up.sh` reuses it.

Either way, give the node a Docker network of its own, so it keeps the same address across
restarts: `docker network create wstack`, then `WSTACK_NETWORK=wstack`.

The other settings have defaults (cluster `wstack`, context `kind-wstack`, namespace
`ocm-wstack`, gateway nodePort 32091); see `settings.example.env`. The environment can set any
of them too.

## 2. Bring it up

```bash
infrastructure/wstack/local/up.sh --check     # the plan, the pin, the chart paths; touches no cluster
infrastructure/wstack/local/up.sh             # the first run pulls many images: allow time
```

Every step is idempotent: re-run it after a failure. It installs, in order:

1. **The cluster:** kind without a CNI, then Calico (so NetworkPolicies are enforced),
   ingress-nginx (TLS 1.3, ports 80/443 of the node), cert-manager with a self-signed
   `ClusterIssuer`, the External Secrets Operator.
2. **The W-Stack, as its ApplicationSets install it:** OpenBao, the XFSC kubernetes-operator, the
   Postgres and Redis operators, Postgres, Redis, Cassandra, NATS, the universal resolver, the
   envoy gateway, the namespaces' OpenBao access, every chart of `OCM W-Stack/` except those the
   ApplicationSet excludes (tenant, Policies, Didcomm, Tools), and the tenant chart.
3. **What wallets and relying parties need locally:**
   - the tenant's signing key in OpenBao;
   - a local CA and the tenant host's certificate;
   - the tenant's `did:web` document on `https://<tenant host>/.well-known/did.json`, inside the
     cluster too;
   - the local CA trusted by the W-Stack services;
   - the verifier's presentation profile for wallet logins;
   - the test issuer ([`issuer/`](issuer/issuer.js)): one SD-JWT VC type per role and one for
     participants, each with its own title;
   - the tenant registrations.

It ends with a verification, and fails if it doesn't pass: every Deployment and StatefulSet is
available, the tenant's `did.json` is served, the issuer publishes its credential type (so the
tenant is registered), and no earlier step reported a problem.

At the end it prints the tenant's DID, the CA file (`$WSTACK_STATE_DIR/ca/ca.crt`, by default
under `~/.local/state/facis-wstack-local/`) and the TLS secret of the tenant host
(`wstack-local/tenant-tls`).

**Check it:**

```bash
S=~/.local/state/facis-wstack-local/wstack     # .../<WSTACK_CLUSTER>
. $S/zone.env
kubectl --context kind-wstack get pods -A | grep -vE 'Running|Completed'          # only the header line
curl -s --cacert $S/ca/ca.crt https://connector.$WSTACK_ZONE/.well-known/did.json | jq .id
```

The second command prints the tenant's DID. The `did:web` document is served on 443 by the
ingress, with the local CA. The tenant gateway's nodePort (32091) carries the issuer's API with
the cluster's own self-signed certificate, and serves no `did.json`. The issuer's metadata,
nonce, credential and status list URLs answer on 443 once the guard's
`services/guard/local/wstack/public-routes.sh` has added their routes (Part B, step B3, of
`services/guard/local/README.md`); before that they answer 404 there.

## What runs where

| Namespace | Contents |
|---|---|
| `security` | OpenBao (initialized and unsealed by its bootstrap job; unseal shares and root token in secret `openbao-bootstrap-root`), the XFSC kubernetes-operator |
| `infrastructure` | NATS, Postgres (CloudNativePG), Redis, Cassandra, the universal resolver, the envoy gateway (the tenant's HTTPS listener on nodePort `GW_NODEPORT`) |
| `ocm-wstack` | the W-Stack services (issuance, credential retrieval, verification, status lists, storage, well-known, signer, SD-JWT service, dummy content signer) and the tenant: its listener and routes on the envoy gateway, its certificate, its transit key in OpenBao |
| `wstack-local` | local only: the tenant host's certificate (`tenant-tls`) and the `did:web` ingress |
| `ingress-nginx`, `cert-manager`, `external-secrets`, `kube-system` | the cluster's own services; ingress-nginx serves the tenant host on 443 |

How the pieces find each other:

- **The XFSC kubernetes-operator injects dependencies.** Infrastructure charts announce
  themselves as resource providers. Workloads declare what they need (`inject.xfsc.io/needs`),
  and the operator fills in their NATS, database, signer and resolver settings.
- **External Secrets turns OpenBao paths into Kubernetes secrets.** Each namespace has its
  OpenBao access from the app-namespace chart, and the database users come from the operator's
  ResourceClaims.
- **The tenant's DID document is served by the signer.** The signer reads the tenant's transit
  key at `<namespace>/<group>/keys/<key>` in OpenBao, and the tenant's headers (`X-DID`, `X-KEY`,
  `X-NAMESPACE`, ...) tell it which one.

## Local workarounds

Each is applied by `up.sh`, and each is a fault of the pinned release, not a choice:

| What | Why |
|---|---|
| A patched copy of the app-namespace chart | Its hook reads the type of an existing secrets engine with a `sed` over JSON that stops at the first nested `}`. On OpenBao 2.5 it never finds it, so every re-run of a namespace's access fails. The copy reads the table format. |
| A patched copy of the cassandra chart, small heap | The chart sets the heap on the init container only, so the main container sizes its heap from the host's memory. It is then killed at its limit, or restarted in a loop by 1 s probes. |
| Prometheus CRDs (no Prometheus) | The OpenBao and Postgres charts render monitoring objects unconditionally. |
| helm `--wait=hookOnly` | helm 4 runs post-install hooks only after the wait. |
| The envoy gateway as a NodePort, its 443 listener pinned to `GW_NODEPORT` | The chart's cloud LoadBalancer stays pending on kind. |
| The tenant's transit key created in OpenBao | The tenant chart's hook does not create it where the signer reads it. |
| `tenant.group` and `openbao.transit.mountPath` set | The upstream values default the group to `demo-tenant`. |
| The tenant's wallet routes added by the guard's level 2 (`public-routes.sh`) | `XFSC/tenant/values/tenant-ocm-wstack-values.yaml` lists the routes under `routes:`, but the tenant chart reads `ocm_issuer`, so the tenant gets the chart's default routes only. To fix upstream. |
| `resume.sh` deletes the dummy content signer's pods when a rollout restart is refused | Its chart renders `imagePullSecrets` with an entry without a name, which `kubectl rollout restart` can fail on. To fix upstream. |
| The test issuer corrects the issuer metadata, the authorization server metadata and the token answer (routed by the guard's `public-routes.sh`) | Wallets that validate refuse them: the dummy content signer declares the binding method `did`, and the token's `authorization_details` has no `credential_identifiers`. `response_types_supported` is missing too, which OpenID4VCI allows here but some wallets don't (walt.id before 1.3.0). Details in `issuer/issuer.js`. To fix upstream. |
| The test issuer completes the verifier's request objects and has the signer sign them again with the tenant's key (same routing) | The verifier serves them as `application/jwt`, without `aud` and without `client_metadata`, which OpenID4VP requires. Never outside a local test. To fix upstream. |
| A `selfsigned-issuer` for the tenant's gateway certificate | The upstream values name a public ACME issuer. |
| Tenant registrations repeated | The tenant-aware services and the dummy content signer keep registrations in memory: after a restart they answer "tenant not registered" until the tenant's cron job runs again, every 15 minutes. |
| A CA bundle mounted as `SSL_CERT_FILE` in the W-Stack services; a truststore in the universal resolver | They fetch DID documents and status lists over HTTPS with certificates from the local CA. |

The guard's level-2 test adds its own changes on top (newer verifier and SD-JWT service releases,
public routes); see `services/guard/local/wstack/`.

## The test issuer

The upstream dummy content signer issues one fixed type under one fixed name ("SDJWT Credential").
`issuer/` adds an issuing plugin, `ocm-wstack/local-issuer`, whose credentials say what they are:

| Configuration | Title in a wallet | Type (`vct`: `https://<tenant host>/api/schema/<type>`) |
|---|---|---|
| `AdministratorRoleCredential` | Administrator role credential | `FapIotAiRoleCredential` |
| `DataEngineerRoleCredential` | Data engineer role credential | `FapIotAiRoleCredential` |
| `DataScientistRoleCredential` | Data scientist role credential | `FapIotAiRoleCredential` |
| `DataAnalystRoleCredential` | Data analyst role credential | `FapIotAiRoleCredential` |
| `OperatorRoleCredential` | Operator role credential | `FapIotAiRoleCredential` |
| `FapIotAiRoleCredential` | IoT & AI role credential (several roles) | `FapIotAiRoleCredential` |
| `FacisParticipantCredential` | FACIS participant credential | `FacisParticipantCredential` |

The types are the project's (`schemas/credentials`). A role credential's role is in its `roles` claim;
the configuration only gives the wallet a title.

It registers its types next to the dummy signer's and the W-Stack issues and signs them as it does
for any plugin. `up.sh` deploys it. On a local W-Stack that is already up:

```bash
infrastructure/wstack/local/issuer/deploy.sh      # settings as up.sh
```

The types appear in the issuer's metadata within a minute. The guard's `issue.sh` uses it. Offers are
held in memory: an offer made before the pod restarts can't be redeemed.

### Offers through the credential administration app

`services/credential-admin` (the organisation credential administration app) makes its offers through
this issuer. Give both the same token file, 32 characters or more, kept outside the repository:

```bash
mkdir -p -m 700 ~/.config/facis-credential-admin
(umask 077; openssl rand -hex 32 > ~/.config/facis-credential-admin/issuer-api-token)
ISSUER_API_TOKEN_FILE=~/.config/facis-credential-admin/issuer-api-token infrastructure/wstack/local/issuer/deploy.sh
```

With the token set, `POST /offers`, `GET /offers` and `GET /offers/<id>` answer only callers that send it
as a Bearer token (401 otherwise), and the issuing page can no longer create offers. A token that is blank,
shorter than 32 characters or has whitespace inside is refused, by `deploy.sh` and by the issuer itself:
it never leaves the offers open.

`GET /offers/<id>` reports, once the wallet has redeemed the offer, the status list entry of the
credential (`status: {statusListUri, index}`, read from its `status.status_list`), which is what a
revocation needs. An offer can be redeemed once, within an hour; `GET /offers/<id>` answers until an hour
after it was issued, failed or expired, and its `state` says which (`offered`, `issued`, `failed` or
`expired`). A failed issuance is final: the wallet's retry is refused, and a new offer is needed. A
signer reply that is empty, cut off or not an SD-JWT VC counts as a failure, even with HTTP 200.

The token stays across runs of `deploy.sh` and `up.sh` without the setting: `ISSUER_API_TOKEN_FILE=off`
removes it and brings the open page back. Put the setting in `settings.env` to keep it explicit.
In token mode, the other callers of `POST /offers` send the token when `ISSUER_API_TOKEN_FILE` is set in
their environment: the guard's `wstack/issue.sh` and the connector's `local/wstack-identity-check.sh`.
A caller that sends no token, such as the connector's `iam.admin` flow (`IAM_ISSUER_URL`), needs an
issuer without one.

### Show it: issue, receive, log in

```bash
infrastructure/wstack/local/walt-id/up.sh      # walt.id's web wallet, http://localhost:7106
infrastructure/wstack/local/issuer/ui.sh       # the issuing page, http://localhost:8086
```

1. On the issuing page, choose "Data analyst role credential" and create the offer.
2. Register in walt.id, then click **Open in walt.id** on the issuing page and accept. The page shows the
   credential requested, signed and delivered, and the wallet key it's bound to. (Or Scan, and paste the
   link.)
3. With the guard at level 2, open the UI and click **Open walt.id** on the login page: the request opens
   in a new tab. Accept it, and come back: the UI logs in.

The guard's level 2 must be set up with this test issuer deployed (`public-routes.sh` routes the corrected
answers to it) and this walt.id on its login page (`level2-config.sh` does it by default).

What to expect:

- **Version.** walt.id 1.3.0 is needed: earlier ones don't take the offer or the login request from a link.
  Both images are pinned by digest (amd64 and arm64) in `walt-id/compose.yaml`: the `1.3.0` tag was pushed
  again after they were tested, and `latest` is still an earlier version.
- **Title.** The offer shows the role ("Data analyst role credential"); once received, walt.id 1.3.0 lists
  the credential under its type's name ("IoT & AI role credential"). The role is in its data.
- **"Could not verify".** walt.id can't refresh the credential's status from the W-Stack. It can still
  present it: the guard does its own check of the status list.
- **An expired request.** A login request lasts 5 minutes. "AuthorizationRequest cannot be retrieved (400)"
  means it's gone: reload the login page and open walt.id again.
- **Start over.** `walt-id/up.sh down`, then `walt-id/up.sh`, and clear the site data of
  `http://localhost:7106`. Otherwise walt.id answers "Wallet does not belong to this account" (403).
- **The issuing page stops** when the issuer is deployed again: restart `issuer/ui.sh`.

walt.id's containers are never restarted by Docker: one of them joins the W-Stack's network, where it
could take the node's address after a reboot. Start it after the W-Stack, and stop it with
`walt-id/up.sh down`. Wallets are in memory. The issuing page has no authentication; it's only reached
through the port-forward, on this machine.

The wallet's key must be P-256 (secp256r1), as walt.id's web wallet makes it: the issuer takes ES256
proofs.

## After a reboot

The kind node restarts with Docker, but the W-Stack doesn't come back by itself:

```bash
infrastructure/wstack/local/resume.sh --check   # what it would do
infrastructure/wstack/local/resume.sh
```

It does the following:

1. Restarts Calico when new pods can't start (a stale CNI token).
2. Unseals OpenBao from the bootstrap shares.
3. Waits for the operator's database users, nudging it out of its back-off.
4. Revalidates the secret stores, which External Secrets marked invalid while OpenBao was sealed,
   and resyncs every ExternalSecret.
5. Restarts the deployments that crash-looped meanwhile, and the services left without a NATS
   connection.
6. Registers the tenant again.
7. Runs the same verification as `up.sh`, and fails if it doesn't pass.

**If the node's address changed** (another container on the same Docker network started first),
`resume.sh` refuses to run: stop the other container, restart the node
(`docker restart <WSTACK_CLUSTER>-control-plane`), then start the other container again.

## Use it from the guard's level-2 test

The guard's scripts in `services/guard/local/wstack/` take this W-Stack's values as settings:

```bash
. ~/.local/state/facis-wstack-local/wstack/zone.env   # WSTACK_ZONE and WSTACK_NODE_IP, when up.sh picked them
export WSTACK_CONTEXT=kind-wstack WSTACK_NODE=wstack-control-plane WSTACK_NETWORK=<WSTACK_NETWORK> WSTACK_NODE_IP=<WSTACK_NODE_IP>
export WSTACK_HOST=connector.<WSTACK_ZONE>
export TLS_SECRET=wstack-local/tenant-tls
export CA_FILE=~/.local/state/facis-wstack-local/wstack/ca/ca.crt NODE_EXTRA_CA_CERTS="$CA_FILE"
export VERIFIER_URL=http://<WSTACK_NODE_IP>:32093           # expose-verifier.sh's nodePort
# the guard's login accepts the test issuer's FapIotAiRoleCredential; VCT=<type> to accept another one
export ORG_DID=did:web:connector.<WSTACK_ZONE> E2E_ISSUER=did:web:connector.<WSTACK_ZONE> E2E_ORG=did:web:connector.<WSTACK_ZONE>
```

Then follow Part B of `services/guard/local/README.md`, from B2. Its `connect-clusters.sh` joins the
guard's node to `WSTACK_NETWORK`. Start the W-Stack's node before the guard's after a reboot, so
the W-Stack's node keeps its address.

## Troubleshooting

| Symptom | Cause, fix |
|---|---|
| New pods stay in `ContainerCreating`: `plugin calico ... Unauthorized` | A stale Calico token after a reboot: `resume.sh`. |
| `storage-service` crash-loops: "Vault is sealed" | OpenBao is sealed: `resume.sh`. |
| `pre-authorization-bridge` crash-loops: Redis `WRONGPASS` | Redis lost its users while OpenBao was sealed: `resume.sh`. |
| ExternalSecrets `SecretSyncedError`, stores `InvalidProviderConfig` | The stores were checked while OpenBao was sealed: `resume.sh`. |
| "tenant ... not registered" from the issuer or the signer | `resume.sh`, or wait for the cron job (15 minutes). |
| A helm step refused by `workload-injection.resources.xfsc.io` | The operator's webhook wasn't serving yet. Re-run `up.sh`; it waits for it. |
| Cassandra restarts in a loop | Not enough memory for the node. Check `docker stats`; the chart copy asks for 1 GiB, limit 3 GiB. |
| `up.sh` fails at the pin check | The `deployment` clone isn't at the lock's commit: check it out (see step 0). |
| Containers fail at random, "too many open files" | `fs.inotify.max_user_instances` is too low (see step 0). |
| The did:web document can't be fetched from inside the cluster | CoreDNS has no entry for the tenant host, or the local CA isn't trusted. Re-run `up.sh`; its did:web and CA steps are idempotent. |

## Remove it

```bash
infrastructure/wstack/local/down.sh            # the kind cluster
infrastructure/wstack/local/down.sh --purge    # and the local CA and chart copies
```

## Not covered

- **Keycloak and PCM Cloud:** they aren't part of the `ocm-wstack` ApplicationSet.
- **The W-Stack's network policies:** `up.sh` applies `infrastructure/networkpolicy/identity-ingress.yaml`
  when this checkout has it. Without it, the W-Stack namespaces stay open to every pod.
- **The FAP's own services:** they have their own charts and local setups.
