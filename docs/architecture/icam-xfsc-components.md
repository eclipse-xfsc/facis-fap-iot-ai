<!-- SPDX-License-Identifier: Apache-2.0 -->
# ICAM integration: XFSC components in play

This document lists the XFSC components the FAP IoT & AI platform integrates
with for the ICAM change (OCM W-Stack, PCM Cloud, TSA and the ESB builder
nodes that deploy them), pinned to exact chart versions and image digests,
with their endpoints and NATS subjects. It is the single reference every
integration piece (Helm overlays, network policies, issuance and login flows,
tests) builds against.

**Status (2026-12-01):** public sources refreshed on 1 Dec.

**Baseline of this platform:** `eclipse-xfsc/deployment` at commit **`55e28aa`**
(2026-10-29). The chart and image digests of its `ocm-wstack` ApplicationSet
are pinned in
[`infrastructure/wstack/wstack-images.lock.tsv`](../../infrastructure/wstack/wstack-images.lock.tsv),
which is the **source of truth for those pins**; its
[README](../../infrastructure/wstack/README.md) explains the choice and how
to revise it. This document adds what the lock does not carry: what each
component is for, its endpoints and NATS subjects, the components outside
that ApplicationSet (PCM Cloud, shared infrastructure, the ESB builder
nodes), and the findings.

**The public ESB module installs an older commit.** ESB OCM-WStack 12.6.4
(1–2 Nov) installs
`deployment` at **`c1ba65c`** (2026-10-25). The two commits differ in one
component: the credential verification service, `1.2.2-alpha` at `c1ba65c`
and `1.3.7-alpha` at `55e28aa`. This platform's presentation flows need 1.3.0
or later. The PCM and TSA ESB nodes did not change (6.0.2 / 12.1.9, July
2026).

| Artefact | Where |
|---|---|
| Pinned W-Stack charts and images of this platform (`deployment@55e28aa`), checked weekly in CI | [`infrastructure/wstack/wstack-images.lock.tsv`](../../infrastructure/wstack/wstack-images.lock.tsv) |
| Wider inventory at the **platform baseline** (`deployment@55e28aa`: OCM W-Stack, PCM Cloud, shared infrastructure, ESB nodes) | [icam-xfsc-baseline.md](icam-xfsc-baseline.md) |
| The same at the commit **ESB 12.6.4 installs** (`deployment@c1ba65c`; the ESB then applies its own patch and image overrides, see [ESB overrides](#what-esb-1264-changes-on-top-of-c1ba65c)) | [icam-xfsc-baseline-esb-12.6.4.md](icam-xfsc-baseline-esb-12.6.4.md) |
| Generator of the two inventories | [`ops/icam/xfsc-baseline.py`](../../ops/icam/xfsc-baseline.py) |
| Previous snapshots | 2026-10-28 (hand-read) and 2026-11-02 (see [Change log](#change-log)) |

The 24 chart and image digests that the lock and the generated platform
inventory have in common are identical (checked 2026-12-01). The lock has one
more image, `tsa/crypto-provider-hashicorp-vault-plugin`, used by the crypto
service and the storage service. Their upstream charts set it themselves; the
generator reads the wrapper charts' values only, so it does not list it.

## Sources and how to reproduce

| Source | Version read | What it gives |
|---|---|---|
| `github.com/eclipse-xfsc/deployment` | `55e28aa6a314ad11a1700cb382fdd2a14bc4259f` (2026-10-29; the platform baseline), `c1ba65c23ffdd891b6edec3bd277fad32b097378` (2026-10-25; installed by ESB 12.6.4) and `main` @ `b8a2a7cecdf5c06db3841c716d9b8a998a5c93ac` (2026-11-21; compared, not stored) | Wrapper Helm charts for OCM W-Stack, PCM Cloud and infrastructure; Argo CD ApplicationSets |
| `github.com/eclipse-xfsc/smartdeployment`, folder `Easy Stack Builder (ESB)` | `main` @ `581486269e173724dc8618e3a1ce846fe288601a` (2026-11-02; unchanged on 2026-12-01) | The ESB ORCE nodes (OCM, PCM, TSA, ORCE, AAS, Catalogue). OCM-WStack 12.6.4 ships `upstream-lock.json` with the deployment commit it installs and SHA-256 of 56 upstream files |
| `github.com/eclipse-xfsc/nats-message-library` | `main` (2026-10-18) | NATS subject and event-type constants |
| `github.com/eclipse-xfsc/deployment/PCI/contracts` | PCI `0.5.0-rc.12` | Evidence of the non-public "OCM ESB 12.3.9" baseline |
| XFSC Harbor registries `node-654e3bca7fbeeed18f81d7c7.ps-xaas.io` (`$REG` below) and `node-654e3bca7fbeeed18f81d7c7.de-west-1.xaas.plus.cloud` (Kubernetes operator) | queried 2026-12-01 | Digests and push dates; public for anonymous pull |

Regenerate either inventory (no credentials needed; needs Python 3.9+ with
PyYAML and git 2.35 or newer; about one minute each, with sparse, blob-filtered fetches):

```bash
# platform baseline = the commit of infrastructure/wstack/wstack-images.lock.tsv
python3 ops/icam/xfsc-baseline.py \
  --deployment-ref 55e28aa6a314ad11a1700cb382fdd2a14bc4259f \
  --esb-ref 581486269e173724dc8618e3a1ce846fe288601a \
  --out-md docs/architecture/icam-xfsc-baseline.md --out-json docs/architecture/icam-xfsc-baseline.json

# the commit ESB OCM-WStack 12.6.4 installs
python3 ops/icam/xfsc-baseline.py \
  --deployment-ref c1ba65c23ffdd891b6edec3bd277fad32b097378 \
  --esb-ref 581486269e173724dc8618e3a1ce846fe288601a \
  --out-md docs/architecture/icam-xfsc-baseline-esb-12.6.4.md --out-json docs/architecture/icam-xfsc-baseline-esb-12.6.4.json
```

When the lock in `infrastructure/wstack/` moves to another `deployment`
commit, regenerate `icam-xfsc-baseline.md` from the same commit in the same change.

Spot-check a digest independently:

```bash
API=https://node-654e3bca7fbeeed18f81d7c7.ps-xaas.io/api/v2.0
curl -s "$API/projects/ocm-wstack/repositories/issuance-service/artifacts/1.9.2" | jq -r .digest
docker buildx imagetools inspect node-654e3bca7fbeeed18f81d7c7.ps-xaas.io/ocm-wstack/credential-retrieval-service:1.1.7
```

## Components (platform baseline `deployment@55e28aa`)

Versions, image tags and digests for every row are in
[icam-xfsc-baseline.md](icam-xfsc-baseline.md). Look a row up by the wrapper named
in the **Chart** column here: its folder for the OCM W-Stack and
infrastructure rows, its "Wrapper chart" name for the PCM Cloud rows (row 19a
is the folder `PCM Cloud/Plugins`). Rows 3a, 3b, 13a–13e, 29 and 30 are not
charts of the deployment repository and are not in that file. One row differs at the commit ESB 12.6.4
installs (the credential verification service; see
[icam-xfsc-baseline-esb-12.6.4.md](icam-xfsc-baseline-esb-12.6.4.md)), and six differ on
the deployment repository's `main` (see F-14). How to read the Chart column: *wrapper chart in the deployment repo → upstream chart
in `$REG`*. The generated files scan the `OCM W-Stack/`, `PCM Cloud/`, `INFRA/`
and `XFSC/` folders of the deployment repo and say so in their header; other
top-level folders (`PCI/`, `TRAIN/`, `OCM/`, `TSA/`) are out of scope.

### What ESB 12.6.4 changes on top of `c1ba65c`

The module does not install the commit verbatim. Its README states that it
applies a patch (`deployment/assets.sh upstream-patch`), checks 56 upstream
files by SHA-256, and selects some images itself. Where the generated
inventory of `c1ba65c` and the ESB differ, **the ESB wins** for an
ESB-deployed stack:

| Component | Generated inventory (`c1ba65c`) | What ESB 12.6.4 deploys |
|---|---|---|
| Credential retrieval image | `credential-retrieval-service:1.1.7` | **`1.1.7-alpha`** (and `1.1.5`) with fixed digests ("retrieval recovery contract") |
| Policy image | `tsa/policy:1.1.2` | `tsa/policy:1.1.2` (checked against `$REG` at deploy time) |
| Application ORCE | not in the deployment repo | `ecofacis/xfsc-orce:2.0.15` + `mongo:6.0.20` |
| Observability and ExternalDNS charts | floating ranges (`>=0.120.0`, `*`) | exact pins from `upstream-lock.json`: external-dns 1.23.0, opentelemetry-collector 0.177.0, kube-prometheus-stack 92.13.1, loki 7.5.0, tempo 1.24.4, jaeger 4.16.1, promtail 6.17.1 (also listed in the generated ESB section) |
| Argo CD | from the deployment repo's bootstrap | pinned `argoproj/argo-cd` manifest commit `c9c369ef…` |
| Offering bootstrap route | public in the repo's tenant values | left out of the rendered tenant route |

### OCM W-Stack (organisational credentials) — namespace `ocm-wstack`, Argo CD ApplicationSet `06_ocm_wstack`

| # | Component | Purpose | Chart (wrapper → upstream) | Endpoint (ingress → service) | NATS |
|---|---|---|---|---|---|
| 1 | **Credential issuance** (issuer service frame) | OID4VCI credential endpoint; calls an issuing **plugin** per credential type | `Credential Issuance` → `ocm-wstack/issuance-service` | `https://<tenant>.<domain>/api/issuance/credential` → `/v1/tenants/tenant_space/credential` · svc `:8080` | event type `issuance.request` (plugin request/reply) |
| 2 | **Credential retrieval** | Holder side of OID4VCI: takes an offer link and fetches the credential (the connector's "pickup" service) | `Credential Retrieval` → `ocm-wstack/credential-retrieval-service` (image `1.1.7` in the repo; **ESB 12.6.4 deploys `1.1.7-alpha`**, see F-15) | `https://<tenant>.<domain>/api/offering/…` → `/v1/tenants/tenant_space/offering/…` · svc `:8080` | `offering` (offer input) · `retrieval.offering.subscription` / `.publication` · events `retrieval.offering.external` / `.acceptance` / `.received` |
| 3 | **Credential verification** (CVS) | OID4VP: creates presentation requests and verifies VPs | `Credential Verification Service Chart` → `ocm-wstack/credential-verification-service` ⚠️ **alpha** (`1.3.7-alpha` at the platform baseline; `1.2.2-alpha` at the commit ESB 12.6.4 installs; `1.3.17-alpha` on `main`) | `https://<tenant>.<domain>/api/presentation/…` → `/v1/tenants/tenant_space/presentation/…` · svc `:8080` | `presentation.request` · `presentation.authorisation` · `presentation.authorisation.reply` · `presentation.proof.notify` · `storage.service.store` |
| 3a | Presentation policy service *(referenced from `55e28aa` on, CVS ≥ 1.3)* | CVS 1.3.x values point at `http://presentation-policy-service:8080` | **none found**: no chart in the deployment repo, no repository in `$REG` (F-13, checked again 2026-12-01) | svc `:8080` (expected) | — |
| 3b | Cache service *(only on `main`, since November)* | TSA cache, added next to the verification service | `Cache-Service` → `tsa/cache` `1.1.7-alpha.helm`, image `tsa/cache:1.1.8-alpha` ⚠️ alpha. Not part of the platform baseline | — | — |
| 4 | **Status list** | Revocation lists (IETF token status list, W3C Bitstring, StatusList2021); PostgreSQL | `Status List Service Chart` → `ocm-wstack/status-list-service` | `GET https://<tenant>.<domain>/api/status/{listId}` → `/v1/tenants/{tenant}/status/{listId}` · svc `:8080` | `status.data.create` (allocate an entry) · `status.data.verify` · queue group `statuslistservice` |
| 5 | **Storage** | Stores credentials and presentations | `Storage Service` → `ocm-wstack/storage-service` | no ingress · svc `:8080` | `storage.service.store` (types `storage.service.credential` / `.presentation`) |
| 6 | **Well-known** | OID4VCI issuer metadata | `Well Known Chart` → `ocm-wstack/well-known-service` | `https://<tenant>.<domain>/.well-known/openid-credential-issuer` | `wellknown.issuer.metadata` · `wellknown.issuer.registration` |
| 7 | **Pre-authorization bridge** | OAuth token endpoint for the pre-authorized-code grant (offer → token, optional PIN); Redis | `Pre Authorization Bridge Chart` → `ocm-wstack/pre-authorization-bridge` | `https://<tenant>.<domain>/token` · `/.well-known/openid-configuration` | signer topic `sign` |
| 8 | **Crypto service** (TSA signer, "crypto provider") | Keys and signing for VCs/VPs | `Crypto Service` → `tsa/signer` | no ingress · svc `signer:8080` | events `signer.createKey` · `signer.signToken` |
| 9 | **Policy service** (TSA, runs OPA/Rego) | Evaluates Rego policies; fetches them from `eclipse-xfsc/rego-policies` | `Policy Chart` → `tsa/policy` | no ingress · svc `:8080`, metrics `:2112` | subject `external` |
| 10 | **SD-JWT service** | Creates and verifies SD-JWT encodings | `SdJwt Service` → `common-services/sd-jwt-service` | svc `:3000` | — |
| 11 | Dummy content signer *(demo plugin)* | Example issuing plugin; **to be replaced by the participant issuing plugin of this integration** | `Dummy Content Signer` → `ocm-wstack/dummycontentsigner` | — | queue group `dummysigner` |
| 12 | Offering bootstrap *(demo)* | Seeds a demo credential offer (`POST /api/offering/create`, **no caller authentication**; ESB 12.6.4 keeps it off the public route) | `Offering Dummy` → `ocm-wstack/credential-offering-bootstrap` ⚠️ floating tag `dev` | internal only | `issuer.dummycontentsigner.request` |
| 13 | DIDComm connector | DIDComm v2 mediator for wallets (excluded from the ApplicationSet; deployed by ESB 12.6.4 unless overridden) | `Didcomm` → `common-services/didcomm-connector` ⚠️ floating tag `latest` (built 2025-05-01) | `https://<tenant>.<domain>/api/didcomm/…` · svc `:9090` | topic `didcomm-connector`, queue group `didcomm` |

Hostnames: the deployment repo's own values use `cloud-wallet.<domain>`; ESB
12.6.4 serves one **tenant** per installation at `<tenantSubdomain>.<domain>`
through an Envoy Gateway `ListenerSet` (chart `XFSC/tenant`).

### Added by ESB OCM-WStack 12.6.4 (not in the deployment repo)

| # | Component | What it is | Image / version |
|---|---|---|---|
| 13a | **Application ORCE** `ocm-orce` | A dedicated ORCE in `ocm-wstack` running the module's backend flows and a Vue 3 + uibuilder UI: credential list, verification, revocation, offers, issuance, credential-type registry, DIDComm relationships, Gaia-X clearing, users, roles, audit log. Talks to the native services over **NATS** (`nats` 2.29.2 npm, installed at first start) | `ecofacis/xfsc-orce:2.0.15` (configurable `runtimeImage`; needs Node.js ≥ 20.19) |
| 13b | MongoDB `ocm-ui-mongodb` | UI accounts, roles, sessions, audit log, jobs (or an external `mongoUri`) | `mongo:6.0.20` |
| 13c | `esb-ocm-guard` | Reconciler for the native services | same ORCE image |
| 13d | Tenant release (default `demotenant`) | `ListenerSet`, HTTPRoutes, TLS Secret `esb-<release>-tls`, OCM issuer/verifier registration, OpenBao transit job | chart `XFSC/tenant` from `deployment@c1ba65c` |
| 13e | Platform (installed by the module's bootstrap) | Argo CD (pinned `argoproj/argo-cd` commit), **OpenBao + External Secrets Operator + Kyverno**, XFSC Kubernetes operator, Envoy Gateway, NATS, Cassandra, Redis, Universal Resolver, optional ExternalDNS, observability stack (OpenTelemetry, kube-prometheus-stack, Loki, Tempo, Jaeger, Grafana) | Argo CD, ExternalDNS and the observability charts are pinned in `upstream-lock.json`; the rest comes from the pinned deployment commit |

### PCM Cloud (personal wallets) — no ApplicationSet: `pcm-cloud-init.sh` only creates the namespace

| # | Component | Chart (wrapper → upstream) | Endpoint | NATS |
|---|---|---|---|---|
| 14 | **Account service** | `account-service` → `pcm-cloud/account-service` ⚠️ floating tag `main` (built 2024-10-10) | `https://cloud-wallet.<domain>/api/accounts` · svc `:8080` | queue group `account-service` · offering topic `offering` |
| 15 | **Configuration service** | `configuration-service` → `common-services/configuration-service` ⚠️ tag `main` (built 2024-05-21) | `https://cloud-wallet.<domain>/api/configuration` | — |
| 16 | **Plugin discovery** | `plugin-discovery-service` → `pcm-cloud/plugin-discovery` ⚠️ tag `main` (built 2024-10-10) | svc `:8080`; talks to the Kong admin API | — |
| 17 | **Web UI** (the wallet itself) | local chart `web-ui`; image **must be built** from `web-ui_image_build/` and pushed to *your own* registry (`REGISTRY_REPO:custom-webui`) | `https://cloud-wallet.<domain>/`, Keycloak at `https://auth-cloud-wallet.<domain>` | — |
| 18 | Mediator (Aries) | `mediator` → `pcm/aries-mediator-service`; image tag `0.8.2` ❌ **does not exist in `$REG`** | `/mediator/…` · `:2015` | — |
| 19 | Kong API gateway | `kong-chart` (`INFRA/tenants/api-gateway`) → `kong` 2.32.0 (charts.konghq.com), image `kong/kong:3.5` | — | — |
| 19a | Plugin template | local chart `Plugins` with `pcm-cloud/backend-template:main`, `pcm-cloud/plugin-frontend-template:dev`, `nginx:latest` | — | — |

**ESB 12.6.4 excludes PCM** (the runtime refuses `pcm.enabled`). The PCM ESB node is still **6.0.2** from
July with the 2024 images above.

### Shared infrastructure (`INFRA/`)

| # | Component | Chart (wrapper → upstream) | Where / endpoint | Notes |
|---|---|---|---|---|
| 20 | **NATS** | `INFRA/core/nats` → `nats` 1.3.9 (nats-io/k8s) | `nats://nats.infrastructure.svc.cluster.local:4222` | Message bus for all of OCM. The TSA ESB node bundles **Bitnami `nats`** instead |
| 21 | **Universal Resolver** | `INFRA/core/universal-resolver` → `dev-ops/universal-resolver` 0.1.8 | `http://universal-resolver-service.<ns>.svc.cluster.local:8080` | DID resolution |
| 22 | **OpenBao** | `INFRA/security/openbao` → `openbao` 0.28.3 (openbao.github.io) | namespace `security` | Used by ESB OCM 12.6.4. The TSA ESB node bundles **HashiCorp `vault` 0.27.0 in dev mode** instead |
| 23 | **External Secrets Operator** | `INFRA/security/eso` → `external-secrets` 2.5.0 | namespace `security` | Connected to OpenBao by default |
| 24 | **Keycloak** (OCM/PCM's own) | `INFRA/tenants/keycloak` → Bitnami `keycloak` 18.0.2 | `https://auth-cloud-wallet.<domain>` | **Separate** from the platform's Keycloak (realm `facis`) |
| 25 | **XFSC Kubernetes operator** | `INFRA/kubernetes-operator` → `dev-ops/kubernetes-operator` 2.4.2-helm from `…de-west-1.xaas.plus.cloud` | cluster-wide | OCM pods carry `inject.xfsc.io/enabled: "true"`, so they **depend on this operator** to inject config and secrets |
| 26 | Ingress and TLS | Envoy Gateway + cert-manager (deployment repo; ESB 12.6.4 uses **uploaded certificates only**) · ingress-nginx + cert-manager (PCM/TSA ESB nodes) | — | Different ingress stacks per source |
| 27 | Databases | Cassandra 5.0.5 (retrieval offerings), PostgreSQL via CloudNativePG 0.29.0 (status list, accounts), Redis via redis-operator 0.25.0 (pre-auth bridge), MinIO | `INFRA/storage` | Several pods use `dev-ops/secret-init-container:latest` from the second registry host |
| 28 | Kyverno + policies | `INFRA/security/kyverno` → `kyverno` 3.5.2; `kyverno-policies` (local) | cluster-wide | Image-signature policies, optional in the deployment repo; required by ESB 12.6.4 |

### Already used by this platform today

| # | Component | Image | Digest |
|---|---|---|---|
| 29 | ORCE (Node-RED) | `ecofacis/xfsc-orce:2.0.12` (shared runtime, DSP connector chart) | `sha256:92ca4020ab03c72139e3410a0f234a7a8d1eab309737f1223096291feab77833` |
| 30 | ORCE (older) | `ecofacis/xfsc-orce:2.0.3` (simulation and earlier AI Insight Dockerfiles) | `sha256:826e74f279f2c8c3ce08dba14dfd669b45ca5a36e477a9cdeffcd8db7165185a` |

ESB 12.6.4 runs its application ORCE on **`2.0.15`**; this platform runs `2.0.12`.

### In the registry but not referenced by any chart

`ocm-wstack/revocation-service` and `ocm-wstack/ipfs-document-manager` exist in
`$REG` but no wrapper chart in the deployment repo uses them. Listed so a
reader can confirm they are out of scope.

## ESB builder nodes — `smartdeployment` @ `5814862`

Package versions, the node types each package registers and the ESB lock
pins are in the generated baselines. Inputs and outputs matter for the Helm
value overlays of this integration. The "Node type in ORCE" column below is
the type registered by the node's JS (`registerType`), which is what a flow
must reference; the `node-red.nodes` keys in the packages' `package.json`
differ in places (the PCM package lists its node under `ocmwstack`).

### OCM-WStack 12.6.4 (new contract, 1–2 Nov 2026)

| Aspect | What the module does |
|---|---|
| Node | `OCM-W-Stack` (npm `orce-esb-ocmwstack` 12.6.4). An Inject node triggers `msg.action`; the node runs `bash deploy.sh <action>` **inside the deployer ORCE container** (needs Linux, bash ≥ 4.4, node ≥ 18.17, jq, curl, git, **helm ≥ 3.13**, kubectl, openssl on `PATH`) |
| Actions | `preflight`, `deploy`, `repair`, `install-ui`, `inspect`, `validate`, `test-credentials`, `teardown` (tenant release only) |
| **Inputs** (config) | `domainAddress` (required), `tenantId` (default `demo-tenant`), `tenantRelease`, `tenantSubdomain`, `provider` (`auto`, `ionos`, `hetzner`, …), `storageClass`, `externalDns` + `dnsProvider`, `publicDashboards`, `runtimeImage` (default `ecofacis/xfsc-orce:2.0.15`), `orceStorageSize`, `mongoStorageSize`, `useExternalMongo`, `editorUsername`, `uiAdminUsername`, `timeoutSeconds`, `runtimeServices` overrides |
| **Inputs** (credentials) | `kubeconfig` (**self-contained, cluster-admin**), `tlsCertificate` + `tlsPrivateKey` (PEM, uploaded only; no ACME), `editorPassword`, `uiAdminPassword`, optional `mongoUri`, `dnsToken` / `dnsSecretData` |
| **Outputs** | Output 1 `ocm-wstack/result` (JSON result; includes `payload.access.dns.records`), output 2 `ocm-wstack/progress`, output 3 `ocm-wstack/log` (full plain-text log, may contain secrets). **The 10.1.8-style keyed outputs (`ocmUrl`, `keycloakUrl`, `clientSecret`) are gone**; read URLs from the result payload |
| Cluster requirements | A **fresh, dedicated cluster**: namespaces `observability`, `security`, `argocd`, `infrastructure`, `ocm-wstack` must not exist (`NOT_FRESH`); a LoadBalancer provisioner; exactly one default StorageClass; a CNI that enforces NetworkPolicies; Gateway API v1 with `ListenerSet` |
| Installs | `eclipse-xfsc/deployment` @ `c1ba65c` via Argo CD ApplicationSets (storage, network, core, ocm-wstack), with SHA-256 checks of 56 upstream files and one applied patch; OpenBao + ESO + Kyverno; the tenant chart; the application ORCE + MongoDB |
| Egress | `github.com`, `raw.githubusercontent.com`, Helm repos, `$REG` (+ Bearer token endpoint), `registry.npmjs.org` (runtime deps at first start), `compliance-dispatcher.lab.gaia-x.eu` (fixed) |
| Known limitations (module README) | Well-known service DB error on new tenants; status-list upstream issues **limit revocation and status-aware verification**; the module's verify adapter supports only `ldp_vc` and `dc+sd-jwt` (**not `jwt_vc_json`**); retrieval pinned at `1.1.7-alpha` rejects JSON credentials; offers accepted only from the own tenant host; `/orce/editor/` publicly routed; single replicas; npm deps unlocked at first start |

### PCM Cloud 6.0.2 and TSA 12.1.9 (unchanged since July 2026)

| ESB package | Node type in ORCE | Required inputs | **Outputs** |
|---|---|---|---|
| `orce-esb-pcmcloud` 6.0.2 | `pcmcloud` | instance name, **`ocmInstanceName`**, domain, TLS, kubeconfig, **registry repository, user and password**, `credentialType`, `issuerBinding`, `expirationDays`, `revocationMode`, `trustFrameworkId` | `pcmUrl`, `issuerId`, `keycloakUrl`, `clientSecret`, `status` |
| `orce-esb-tsastack` 12.1.9 | `tsastack` | instance name, domain, **`policyRepoUrl`** (and folder), kubeconfig, TLS; optional eIDAS trust key and chain | `tsaUrl`, `keyId`, `policyStatus`, `status`, `eidasValidation` |
| `orce-esb-orce` 2.1.0 | `Orchestration Engine` | — | — |
| `orce-esb-aasstack` 6.0.10 | `AAS-Stack` | instance name, domain, kubeconfig, TLS, DB type | — |
| `node-red-contrib-fed-cat-deploy` 1.0.2 | `Federated-Catalogue` | — | — |

The PCM node's `ocmInstanceName` input assumes the 10.1.8-style OCM node. How
it pairs with OCM-WStack 12.6.4 (tenant hosts, no `clientSecret` output) is
**unverified**.

## Baselines and how they relate

| Baseline | Where | State (2026-12-01) |
|---|---|---|
| **(p) `deployment@55e28aa`** | **this platform's baseline**, pinned in `infrastructure/wstack/wstack-images.lock.tsv` | The revision the platform's presentation flows were tested against. CVS `1.3.7-alpha`, signer `2.3.8`. Not yet checked against an ESB installation. Inventory: [icam-xfsc-baseline.md](icam-xfsc-baseline.md) |
| (b1) `deployment@c1ba65c` | installed by ESB OCM-WStack 12.6.4 (`upstream-lock.json`) | The only commit a public ESB module installs. CVS `1.2.2-alpha`, **below** the 1.3.0 this platform needs; every other row equals (p). Inventory: [icam-xfsc-baseline-esb-12.6.4.md](icam-xfsc-baseline-esb-12.6.4.md) |
| (b2) `deployment@main` (`b8a2a7c`, 2026-11-21) | Argo CD ApplicationSets track `main` | 32 commits after (p); six rows differ (F-14). Not stored here because it moves; compare on demand with the generator |
| (a) Public ESB nodes, July 2026 | `orce-esb-pcmcloud` 6.0.2, `orce-esb-tsastack` 12.1.9 (OCM node superseded by 12.6.4) | Old bundled charts (issuance 1.0.0, retrieval 1.0.1, verification 1.0.2, status list 1.0.3-main, pre-auth 2.0.1, policy 1.4.3); HashiCorp Vault in dev mode; ingress-nginx |
| (c) "OCM ESB 12.3.9" | referenced by the PCI FAP in `deployment/PCI/contracts/ocm-12.3.9-assessment.json` (archive `sha256:b7407ebf…3391`): crypto provider 2.3.7, SD-JWT 1.2.12, retrieval 1.1.7-alpha | **Not public.** Same version line as 12.6.4; **probably superseded by it** (not confirmed) |

This platform builds against **(p)**. An ESB installation delivers something
else: ESB 12.6.4 installs (b1), whose verifier is too old for the platform's
presentation flows. Such an installation needs an ESB release on a commit
with CVS 1.3.0 or later, or a verifier upgrade (see
`infrastructure/wstack/README.md`, "Status of this baseline").

## Findings

Technical facts found while building the list, with the integration piece
they affect and what each one means for the integration.

| ID | Finding | Why it matters | Proposal |
|---|---|---|---|
| **F-1** *(updated 2026-12-01)* | **Baselines disagree.** This platform pins `deployment@55e28aa`; the public ESB OCM-WStack **12.6.4 installs `c1ba65c`**, whose verifier (`1.2.2-alpha`) is below the 1.3.0 the platform's presentation flows need. PCM (6.0.2) and TSA (12.1.9) nodes are still the July baseline with old charts | All versions and endpoints depend on which one an installation runs | Build against the platform baseline. An ESB installation for this platform needs a release with CVS 1.3.0 or later (see [Baselines](#baselines-and-how-they-relate)) |
| **F-2** *(updated)* | ESB OCM 12.6.4 installs **OpenBao + ESO + Kyverno**. The **TSA node 12.1.9 still installs HashiCorp Vault 0.27.0 in dev mode** | The ExternalSecrets/OpenBao secret handling of this integration, and "TSA keys on OpenBao", assume OpenBao; a Vault-based TSA breaks that assumption | Check the secret store of an installation before relying on OpenBao: TSA comes either from its ESB node (Vault) or from the deployment repo's signer and policy charts |
| **F-3** *(updated 2026-12-01)* | Argo CD ApplicationSets in the deployment repo track **`main`**; ESB 12.6.4 pins a commit (`c1ba65c`) and checks 56 file hashes instead | An installation from the repo follows a moving branch (F-14). The ESB path is reproducible but installs a verifier that is too old for this platform (F-1). The platform's lock records and detects versions; it does not pin an Argo CD installation | When installing from the repo, pin `targetRevision` to the platform baseline `55e28aa`. For an ESB installation, see F-1 |
| **F-4** | **Floating image tags** (`latest`, `dev`, `main`) and **PCM Cloud images from 2024** | Reproducibility; wallet synchronisation rests on the stalest part | Pin to digests (generated baselines) |
| **F-5** *(updated 2026-12-01)* | **Credential verification is alpha** at every commit (`1.2.2-alpha`, `1.3.7-alpha` at the platform baseline, `1.3.17-alpha` on `main`) | Critical path of the wallet login (OID4VP). The DSP inbound check does not use it: the connector verifies with the crypto provider and the status list ([F4](icam-flows.md#f4-dsp-inbound-check)) | Pin the alpha by digest; move to a stable release when one is published |
| **F-6** | **Mediator image `pcm/aries-mediator-service:0.8.2` does not exist** in `$REG` | The PCM Cloud mediator will not pull | Check whether the mediator is needed for OID4VC-only use |
| **F-7** | **PCM Cloud has no automated install** in the deployment repo, and **ESB OCM 12.6.4 excludes PCM** | PCM comes only from the July ESB `pcmcloud` node (6.0.2), or by hand | Whether 6.0.2 pairs with OCM-WStack 12.6.4 is unverified (its `ocmInstanceName` input assumes the old OCM node). Needs a push registry (F-11) |
| **F-8** | OCM services depend on the **XFSC Kubernetes operator** (`inject.xfsc.io/enabled`), pulled from a **second registry host** (`…de-west-1.xaas.plus.cloud`) | The operator must be in the W-Stack's cluster and the network must allow that host | Install the operator before the OCM services, and allow both registry hosts |
| **F-9** *(updated 2026-12-01)* | OCM's **control plane is NATS request/reply**. **This platform's ORCE has no NATS client**. ESB 12.6.4's application ORCE **does**: it installs `nats` 2.29.2 at first start and talks to the native services from flows | The admin issuance and revocation flow, role-credential issuance to wallets, and the wallet login bridge all need ORCE ↔ NATS | Reuse the 12.6.4 flows (`charts-runtime/files/flows.json`) as the public precedent, or add `nats` to the ORCE init dependencies. Which callers the W-Stack's APIs and NATS accept is set by the network policies in [`infrastructure/networkpolicy/`](../../infrastructure/networkpolicy/README.md) |
| **F-10** | No chart pins images by digest | Supply chain (Kyverno policies exist; ESB 12.6.4 requires them) | The integration's Helm overlays should pin digests |
| **F-11** | The registry is **public for pull**. The **PCM ESB node needs push credentials** for a registry to host the custom web-UI image | The node cannot deploy the wallet's web UI without one | Provide a registry with push access through the node's registry inputs |
| **F-12** *(updated)* | ESB OCM 12.6.4 requires a **fresh, dedicated cluster** (five namespaces must not exist), a **cluster-admin, self-contained kubeconfig**, a LoadBalancer and a NetworkPolicy-enforcing CNI; `teardown` removes only the tenant | It **cannot be installed next to this platform in a shared, namespace-scoped cluster**. Its tenant model fits a shared W-Stack with one tenant per connector; its cluster model does not fit a shared cluster | Give the W-Stack its own cluster, or use an already-installed instance with a tenant for this platform. Run the deployer node from a dedicated ORCE, never the shared runtime |
| **F-13** *(updated 2026-12-01)* | **The CVS 1.3.x values (from `deployment@55e28aa` on, so also the platform baseline) point at a `presentation-policy-service`** that has **no chart in the deployment repo and no repository in `$REG`** (checked again 2026-12-01) | The platform's presentation flows (DCQL queries from the tenant's presentation profiles) were tested against `55e28aa` without it, so it is not needed for them. What the verifier uses it for, and what fails without it, is not known | Leave the value as shipped; check the presentation flows again at each verifier upgrade |
| **F-14** *(updated 2026-12-01)* | **Drift on `main`.** From the platform baseline (`55e28aa`, 29 Oct) to `main` (`b8a2a7c`, 21 Nov), six rows changed: CVS `1.3.7-alpha → 1.3.17-alpha` (chart `1.3.6 → 1.3.16-alpha.helm`), signer `2.3.8 → 2.3.9`, policy `1.1.2 → 1.1.4`, SD-JWT service `1.2.13 → 1.2.14`, dummy content signer chart `2.4.3 → 2.4.4-helm`, and a new cache service (`tsa/cache:1.1.8-alpha`). No tag of the commit ESB 12.6.4 installs moved between 2 Nov and 1 Dec | Any list without digests is stale within weeks | Pin digests in the Helm overlays. The weekly CI check of the lock reports a pinned tag that moves, not a new version on `main`; re-run the generator to see those, and at each baseline change |
| **F-15** *(updated 2026-12-04)* | ESB OCM 12.6.4's **verify adapter supports only `ldp_vc` and `dc+sd-jwt`, not `jwt_vc_json`**, and its pinned retrieval `1.1.7-alpha` rejects JSON credentials (fixed upstream in `v1.1.7`, 11 Oct) | The platform's participant and role credentials are SD-JWT VC (`dc+sd-jwt`, [§7](icam-target-architecture.md)), one of the two formats the adapter supports. The `jwt_vc_json` variant the schemas also generate is not, and would go through the native services only | Issue and present `dc+sd-jwt`. Test `jwt_vc_json` against the native services before relying on it |
| **F-16** *(new 2026-11-02)* | The module README lists **open upstream issues in the status list and well-known services** that "limit revocation, the display of revocation status and status-aware verification"; revocation works only for credentials issued by the own tenant | Revocation latency targets, the admin revocation flow and the "revoked credential" negative tests sit on exactly these services | Design the revoked-credential test against the real behaviour |
| **F-17** *(new 2026-11-02)* | ESB OCM 12.6.4 adds its **own ORCE + MongoDB + UI** with local accounts and roles | Overlaps with this platform's admin UI (role-credential issuance) and with the home-grown identity pieces the integration removes; two admin UIs would issue credentials | Decide in the target architecture whether administrators use the module's UI or the platform's admin action for issuance, and which one is the system of record for roles |
| **F-18** *(new 2026-12-01)* | The deployment flow in [icam-flows.md, F0](icam-flows.md) is drawn against the **old OCM node contract**: the node returns "W-Stack URLs, client secret, status", and the PCM node is run with the OCM instance name. OCM-WStack 12.6.4 has no such keyed outputs, excludes PCM, and must not run from the shared ORCE (F-7, F-12) | The automated hand-over of ESB outputs to the platform's Helm releases cannot be built as drawn | Redraw F0 against the 12.6.4 contract (result payload on output 1), or against the ESB release an installation uses |

## Not possible yet, and why

| What | Why not | Unblocked by |
|---|---|---|
| NATS subjects, endpoints and versions **as an ESB installation deploys them** | Read from public sources, not from a running ESB installation | An ESB-installed W-Stack to read them from |
| Component list of OCM ESB 12.3.9 | Archive not public; probably superseded by 12.6.4 | The archive being published |
| Full TSA list | The deployment repo has only TSA's **signer and policy** charts. Infohub, cache, task and login exist only in a docker-compose dev workspace. The ESB `tsastack` 12.1.9 deploys signer, policy, Vault, Keycloak, NATS, SD-JWT and the Universal Resolver | The list of TSA services this platform uses (likely signer and policy) |
| Exact subject for the **issuing-plugin request** | Defined per plugin; the participant issuing plugin is still to be built | The participant issuing plugin |
| Licence check of the components | Out of this document's scope | The CI licence check (Eclipse Dash) |

## Change log

| Date | Change |
|---|---|
| 2026-10-28 | First list, from `deployment@c1ba65c` and `smartdeployment@5f11431`; 35 artifacts pinned by hand |
| 2026-11-02 | Pinned tables now generated by a script: one for `deployment@c1ba65c` and one for `main` @ `95cd94b`. All 28 Oct digests reproduced 1:1. New: ESB OCM-WStack **12.6.4** (1–2 Nov) with its lock file, new node contract and cluster requirements; findings F-13…F-17; unreferenced registry repositories |
| 2026-12-01 | Aligned with the baseline pinned in `infrastructure/wstack/` (`deployment@55e28aa`): `icam-xfsc-baseline.md` is now generated from that commit instead of `main`, and its digests were cross-checked with the lock. Both inventories regenerated (no tag of `c1ba65c` moved since 2 Nov). Compared with `main` @ `b8a2a7c`: six rows differ, including a new cache service. F-1, F-3, F-5, F-13, F-14 and F-15 updated |
| 2026-12-01 | Moved next to the other identity and access documents: `docs/architecture/icam-xfsc-*`, generator in `ops/icam/` |
| 2026-12-01 | After review: F-3, F-5, F-9, F-14 and F-15 corrected; F-18 added; the generator now lists `imageName` images (PostgreSQL), so both inventories were regenerated |
| 2026-12-04 | After review: the findings keep to technical facts and proposals; F-9 points to the network policies in `infrastructure/networkpolicy/`; F-15 follows the SD-JWT VC credential format; status list Service port corrected to 8080; the generator's tests run in CI |
