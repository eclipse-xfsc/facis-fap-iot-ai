<!-- SPDX-License-Identifier: Apache-2.0 -->
# ops/deploy: the deployment steps

The steps that deploy this repository on a cluster, in the order of
[the deployment overview](../../docs/deployment-overview.md). They deploy the artefacts of the
checkout they belong to, with a site configuration kept outside it:

```bash
export FACIS_SITE=/path/to/site     # site.env, services.env, secrets/ (mode 700)
cp ops/deploy/site.env.example "$FACIS_SITE/site.env"            # then fill it in
cp ops/deploy/services.env.example "$FACIS_SITE/services.env"
ops/deploy/45-service-identities.sh check                        # prints, changes nothing
ops/deploy/45-service-identities.sh keys --apply                 # changes the cluster
DIFF=1 ops/deploy/46-trino-login.sh status --apply               # what a run would change
```

Every step refuses to run unless kubectl's current context is `KUBE_CONTEXT`, prints what it would
change unless given `--apply`, never puts a secret on a command line, and keeps a copy of an object
before it patches it (`$FACIS_SITE/backup/`).

| Step | Does |
|---|---|
| `00-preflight.sh` | read-only snapshot of the cluster before any change |
| `01-trino.sh` | phase 1. Reduces Trino's memory so the rest fits, then checks |
| `05-sources.sh` | checks the sources the later steps install from, and prepares what they need |
| `10-prereqs.sh` | cluster-wide prerequisites of the W-Stack |
| `20-wstack.sh` | OCM W-Stack by plain Helm, from eclipse-xfsc/deployment at the pinned commit |
| `21-keycloak-realm.sh` | the PCM Cloud realm on the existing Keycloak |
| `22-keycloak-nats.sh` | gives the existing Keycloak (KC_URL) the |
| `23-pcm.sh` | PCM Cloud in namespace ${TENANT}, logging in on the existing Keycloak |
| `24-walt-id.sh` | walt.id's web wallet for demonstrations, beside PCM Cloud: https://${WALT_HOST} |
| `25-wallet-sso.sh` | employees open PCM Cloud with their account of realm ${STAFF_REALM} (default facis). Adds a login |
| `30-guard.sh` | the guard (Hydra + ORCE login provider + OPA) on https://${LOGIN_HOST}, |
| `31-facis-wallet.sh` | realm facis-wallet on the existing Keycloak, with the guard as its |
| `32-issuers.sh` | the role-credential issuers of the participants, in namespace ${WSTACK_NAMESPACE}: |
| `33-credential-admin.sh` | the organisation credential administration app (FR-IAM-005) |
| `34-connectors.sh` | the two DSP connectors of TC-DCP-001, both in namespace orce (the |
| `35-orce.sh` | the shared ORCE (namespace ${ORCE_NAMESPACE}) that the simulation, SFTP |
| `36-ai-insight.sh` | the AI Insight service and UI on the shared ORCE (35-orce.sh), as |
| `37-apisix.sh` | the REST data gateway of CR Flow D (infrastructure/apisix/apisix.yaml) in |
| `38-ingress.sh` | the platform Ingresses in namespace ${ORCE_NAMESPACE}, from the repository's |
| `39-wallet-routes.sh` | what a wallet needs on the hosts of the tenants that issue role |
| `40-netpol.sh` | the W-Stack's ingress NetworkPolicies (infrastructure/networkpolicy/chart, |
| `41-logs.sh` | the audit log stack (infrastructure/logging: Loki, Grafana, collector) in |
| `42-fap-guis.sh` | wallet login for the existing NiFi and Superset (TC-SSO-001) |
| `43-test-hub.sh` | the test hub (contract demo, CR01 test run) at https://${DEMO_HOST}, behind |
| `44-live-suite.sh` | the repository's live negative suite (ops/negative) against this cluster's |
| `45-service-identities.sh` | the identity of each service that reads or writes the |
| `46-trino-login.sh` | who can log in to Trino (FR-IAM-008) |
| `47-lakehouse-jobs.sh` | the lakehouse jobs (silver, gold, maintenance) from the |
| `48-trino-proxy.sh` | NiFi and Superset reach Trino without a password (FR-IAM-008). Neither |
| `49-trino-clients.sh` | NiFi's connection pool and Superset's database use the pod's sidecar |
| `50-participants.sh` | the participant credential of each connector (TC-IAM-001) |
| `51-tc-dcp.sh` | TC-DCP-001 between connectors A and B (after 50-participants.sh) |
| `52-tc-sso.sh` | rehearsal of the wallet login (TC-SSO-001, TC-GOV-001) with the repository's |
| `53-acceptance.sh` | the acceptance tests that need several roles or a second issuer, with a |
| `54-tc-svc.sh` | TC-SVC-001 (FR-IAM-008), "no static secret found on the data path" |
| `55-criteria.sh` | the acceptance sub-cases that 51 to 54 do not cover, with a pass or fail for each: |
| `56-resilience.sh` | what happens when a dependency is missing. DISRUPTIVE, on the test cluster only, one stage at a time |
| `57-dashboard.sh` | the AI Insight dashboard as its page uses it, over the public socket (TC-SSO-001, TC-GOV-001, |
| `58-load.sh` | NFR-ICAM-02: 95 % of the presentation verifications in 500 ms or less, 50 at a time (perf/k6/vp-verify.js) |
| `59-config-review.sh` | the criteria that are read from the cluster. READ ONLY, any time, about 2 minutes: |
| `60-idempotent.sh` | the installation equals this repository, and running it again changes nothing |
| `61-full-run.sh` | the whole acceptance run, in the only order that works, into one dated folder with a summary |
| `62-openbao.sh` | NFR-ICAM-01, secrets from OpenBao. Gives the namespaces guard, orce and |

The Trino policy that step 46 turns on (`policy` mode) comes with its own change; until then use `on`.

