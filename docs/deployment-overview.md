<!-- SPDX-License-Identifier: Apache-2.0 -->
# Deployment overview: artefacts and process

This page lists every artefact that deploys the FACIS IoT & AI pattern with its identity layer
(OCM W-Stack, PCM Cloud, the guard, Keycloak, OpenBao), and the order in which they are deployed.

**Principle.** An installation is this repository at one commit, plus a site configuration. The
site configuration holds only what differs between installations: host names, addresses,
namespaces, versions, organisation names, and the names of secret files. It lives outside the
repository, in a directory named by `FACIS_SITE` (`site.env`, `services.env`, `secrets/`).
Nothing is edited in the checkout at deployment time.

The steps live in [`ops/deploy/`](../ops/deploy/README.md), numbered in the order below. Each one
prints what it would change, and changes the cluster only with `--apply`; with `DIFF=1 --apply` it
only compares what it would install with what runs. `00-preflight.sh` and `01-trino.sh` (making
room on a small cluster) come first.

## Site configuration

| File | Holds | Example |
|---|---|---|
| `$FACIS_SITE/site.env` | cluster context, DNS names, Keycloak address and realm, namespaces, ORCE image | [`ops/deploy/site.env.example`](../ops/deploy/site.env.example) |
| `$FACIS_SITE/services.env` | the services with their own identity (FR-IAM-008): organisation, roles, purposes, lakehouse layers | [`ops/deploy/services.env.example`](../ops/deploy/services.env.example) |
| `$FACIS_SITE/secrets/` | one file per secret, mode 600: Keycloak admin password, issuer API tokens, client secrets | named by the step that reads it |

## Secrets

No secret is in this repository, in `site.env` or on a command line. Each is a file in
`$FACIS_SITE/secrets/` (directory mode 700, files mode 600, no trailing newline), read by the
steps with `--from-file`, `--set-file`, `password@file` or stdin. In a namespace with an OpenBao
zone, the steps write the value to OpenBao and the External Secrets Operator makes the
Kubernetes Secret; elsewhere they make the Secret directly, server side, without a
`last-applied-configuration` copy.

Secrets the steps **create themselves** when the file is missing (32 random bytes, hex):

```bash
( umask 077; openssl rand -hex 32 | tr -d '\n' > "$FACIS_SITE/secrets/<name>" )
```

| File | Used by | Created by |
|---|---|---|
| `kc-client-facis-trino` | Trino's Keycloak client (wallet login on Trino's web page) | step 46 |
| `guard-client-<application>` | each application's client of the guard (Hydra) | step 30 |
| `guard-admin-token`, `guard-hydra-system-secret`, `guard-postgres-password` | the guard | step 30 |
| `facis-decision-hmac` | signature of the policy engine's decisions | step 30 |
| `apisix-oidc-client-secret`, `credential-admin-client-secret`, `logs-oidc-client-secret`, `wallet-sso-client-secret`, `test-hub-client-secret`, `test-hub-cookie-secret` | the Keycloak clients of APISIX, the credential administration, Grafana, PCM Cloud's wallet, the test hub | steps 25, 33, 37, 41, 43 |
| `issuer-api-token-<tenant>` | bearer token of each organisation's issuer API, given to the credential administration, the connectors and step 45 | step 32 |
| `orce-admin-token`, `orce-editor-password`, `logs-grafana-admin-password` | ORCE's admin API and editor, Grafana's admin | steps 35, 41 |

Secrets the **operator supplies**, because they come from another system:

| File | What | How to get it |
|---|---|---|
| `kc-admin-password` | password of `KC_ADMIN_USER`, a master-realm administrator of the existing Keycloak | from whoever runs Keycloak; used only to add realms and clients |
| `orce-credential-secret` | the shared ORCE's credential secret (`orce-secrets`) | created by step 35 when missing |
| `ai-insight/<VARIABLE>` | one file per key of the AI Insight service, e.g. `AI_INSIGHT_LLM__API_KEY` | from the language-model provider's console |
| `demo-wallet-password`, `orce-editor-password` | a PCM Cloud test account (step 55) and ORCE's break-glass editor login (step 56) | the test account's password as set in PCM Cloud; the editor password is created by step 35 |
| `kafka-client/{ca.crt,tls.crt,tls.key}` | a client certificate the Kafka cluster's `kafka-client-tls` AuthenticationClass trusts (90 days) | minted by a pod of the Stackable secret operator (step 35) |
| `trino-password` | password of a Trino user, only while password login is still on (`46-trino-login.sh passwords-on`) | from whoever runs the Stackable cluster; drop it after `passwords-off` |
| `walt-id-auth.conf` | walt.id's session keys (optional demo wallet) | `openssl rand -base64 32` for each key of walt.id's `auth.conf` |

The OpenBao root token is never a file: step 45 reads it from the Secret
`security/openbao-bootstrap-root` and passes it on stdin to the OpenBao pod. The services'
signing keys never leave OpenBao (transit keys, not exportable).

Check before a commit that nothing of a site went into the checkout:
`git status --ignored ops/deploy` shows no `site.env`, `services.env` or `secrets/`.

## Process

| # | Stage | Artefacts | Step |
|---|---|---|---|
| 0 | **Prerequisites**: Kubernetes with an ingress controller, cert-manager, External Secrets Operator; the Stackable data platform (Kafka, NiFi, Trino, Spark, Superset); a Keycloak | outside this repository; versions in [`deployment.md`](deployment.md) | – |
| 1 | **Secret store**: OpenBao, one zone per namespace, Secrets made by the External Secrets Operator (NFR-ICAM-01) | [`infrastructure/secrets/`](../infrastructure/secrets/) | `62-openbao.sh` |
| 2 | **OCM W-Stack**: `eclipse-xfsc/deployment` at the pinned commit, images by digest; TLS 1.3 at its gateway | [`infrastructure/wstack/`](../infrastructure/wstack/), lock `wstack-images.cluster.lock.tsv` | `05-sources.sh`, `10-prereqs.sh`, `20-wstack.sh` |
| 3 | **PCM Cloud** on the existing Keycloak (NATS listener), the wallet routes of the tenant gateway; optionally walt.id | [`infrastructure/wstack/`](../infrastructure/wstack/) | `21`–`25` |
| 4 | **Login**: the guard and its policy engine; realm `facis-wallet`, whose only login is the wallet; one client per application | [`services/guard/`](../services/guard/), [`services/guard/keycloak/setup-broker.sh`](../services/guard/keycloak/setup-broker.sh), [`infrastructure/opa/`](../infrastructure/opa/) | `30-guard.sh`, `31-facis-wallet.sh` |
| 5 | **Issuers and administration**: each organisation's issuer, the role-credential administration (FR-IAM-005) | [`infrastructure/wstack/`](../infrastructure/wstack/), [`services/credential-admin/`](../services/credential-admin/) | `32-issuers.sh`, `33-credential-admin.sh` |
| 6 | **Data plane**: the DSP connectors, the shared ORCE with AI Insight, APISIX, the ingress and its blocks, network policies | [`services/dsp-connector/`](../services/dsp-connector/), [`services/simulation/k8s/orce/`](../services/simulation/k8s/orce/), [`infrastructure/apisix/`](../infrastructure/apisix/), [`infrastructure/ingress/`](../infrastructure/ingress/), [`infrastructure/networkpolicy/`](../infrastructure/networkpolicy/) | `34`–`40` |
| 7 | **Lakehouse identity** (FR-IAM-008, TC-GOV-001): each service's key in OpenBao and its FapServiceCredential; its Keycloak account; Trino asks the policy engine for every query; the lakehouse jobs, NiFi and Superset log in without a password | [`services/service-identity/`](../services/service-identity/), `infrastructure/opa/bundle/trino/` and `infrastructure/stackable/trino-opa-authorization.yaml` (*moving*: Trino policy, after #50 and #64), [`infrastructure/stackable/`](../infrastructure/stackable/), [`infrastructure/lakehouse/`](../infrastructure/lakehouse/) | [`ops/deploy/45`–`49`](../ops/deploy/README.md) |
| 8 | **Observability**: the audit log (collector, Loki, Grafana) and Trino's query log | [`infrastructure/logging/`](../infrastructure/logging/), [`infrastructure/stackable/trino-query-log.yaml`](../infrastructure/stackable/trino-query-log.yaml) | `41-logs.sh`, `42-fap-guis.sh` |
| 9 | **Verification**: the acceptance run and the negative suite against the installation | [`ops/acceptance/`](../ops/acceptance/), [`ops/negative/`](../ops/negative/) | `43`, `44`, `50`–`61` (`61-full-run.sh` runs them in order) |

### Stage 7 in detail

1. `45-service-identities.sh keys --apply`: a signing key per service in OpenBao (not exportable),
   a policy that allows signing with it only, a login role bound to the service's ServiceAccount.
2. `45-service-identities.sh issue --apply`: the organisation's issuer offers the service its
   `FapServiceCredential`; the organisation's wallet accepts it with the service's key; a copy goes to
   the service's namespace as a Secret (useless without the key).
3. `45-service-identities.sh keycloak --apply`: the guard's own key for service logins, and each
   service's account in the wallet realm (`setup-services.sh`).
4. `46-trino-login.sh policy --apply`: Trino accepts the realm's tokens (principal `lakehouse_user`) and
   asks the policy engine (`facis.trino`) for every query. `passwords-off` once no client outside the
   cluster uses a password.
5. `47-lakehouse-jobs.sh --apply`: the silver, gold and maintenance jobs with their own identity.
6. `48-trino-proxy.sh sidecar nifi|superset --apply` and `49-trino-clients.sh nifi|superset --apply`:
   NiFi and Superset reach Trino through a loopback sidecar that logs in with their credential.

## Components outside this repository and their workarounds

Some upstream components need a change to run here. Each is applied by a step, with its reason, and
is reported upstream; none is a copy of an upstream chart kept in this repository.

| Component | Change | Reason |
|---|---|---|
| Cassandra, Envoy (`eclipse-xfsc/deployment`) | heap passed to the database container, probe timeouts, `externalTrafficPolicy` | the charts' defaults fail on a small cluster |
| W-Stack tenant gateway | routes for the wallet's metadata, credential, schema and request-object paths | missing from the tenant chart |
| PCM Cloud | Keycloak's NATS listener (option A) | PCM Cloud's account service listens to Keycloak events |
| Stackable Kafka | a client certificate minted by a Stackable pod | short-lived certificates of the secret operator |

## Proving an installation equals the repository

A site's deployment is accepted when:

- the checkout is clean, at a named commit (`git status` empty);
- every step, run again with `DIFF=1 --apply`, reports no change (`helm template` or the manifests,
  compared server side with what runs);
- the acceptance run passes ([`ops/acceptance/`](../ops/acceptance/README.md)).
