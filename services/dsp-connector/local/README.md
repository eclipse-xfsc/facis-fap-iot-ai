<!-- SPDX-License-Identifier: Apache-2.0 -->
# Local check: the connector's identity against a W-Stack

How to check the DSP connector's identity flows against a real OCM W-Stack on your machine. The
connector:

1. **accepts** its participant credential, offered by the issuer, into its own W-Stack tenant (its
   wallet), and refuses an offer from an issuer it doesn't trust;
2. **presents** that credential to a counterparty: the tenant's storage gives the credential, the
   tenant's crypto provider adds the key binding with the tenant's key;
3. **verifies** a counterparty's presentation: key binding, audience, nonce, the issuer's signature
   (crypto provider), the status list and the participant's `did:web`, and refuses a replayed
   presentation and a key binding signed by another key.

Local tests only. The flows run outside ORCE (`flow-run.js`): their function nodes, through the same
sandbox as the flow tests, with real HTTP calls.

## What it needs

- A local W-Stack: [`infrastructure/wstack/local/README.md`](../../../infrastructure/wstack/local/README.md).
  Its tenant plays both roles here: the issuer, and the participant that holds the credential.
- kubectl, Node.js 20+, curl, jq.
- The settings of that W-Stack. Its `up.sh` records the zone in its state folder:

  ```bash
  S=~/.local/state/facis-wstack-local/<cluster>          # wstack by default
  . "$S/zone.env"
  export WSTACK_CONTEXT=kind-<cluster>
  export WSTACK_HOST=connector.$WSTACK_ZONE              # the tenant host
  export CA_FILE=$S/ca/ca.crt                            # the local CA of its certificate
  ```

The other settings have defaults that fit the local W-Stack (header of `wstack-identity-check.sh`):
namespace `ocm-wstack`, tenant `connector`, key group `default` and key `eckey`, region `EU` and
country `DE` (where the retrieval service files credentials), and the test issuer's
`FacisParticipantCredential` ("FACIS participant credential"; deploy it with
`infrastructure/wstack/local/issuer/deploy.sh`). `ISSUE_CONFIGURATION` and `ISSUE_SUBJECT` name
another issuing plugin.

## Run it

From the repository root:

```bash
services/dsp-connector/local/wstack-identity-check.sh
```

It port-forwards the tenant's crypto provider, storage and retrieval service (a connector deployed
in the cluster reaches them directly), has the issuer mint two offers from a short-lived pod, then
runs the checks. Expected output:

```
== 1. accept the participant credential into the tenant wallet
  ok    offer accepted and stored (201)
== 2. an offer from an issuer the connector does not trust
  ok    refused (403) and the offer deleted
== 3. present it to a counterparty
  ok    presentation from the tenant storage, key binding by the crypto provider
== 4. the counterparty verifies it
  ok    accepted, identity did:web:connector.<zone> with roles ["data_provider","data_consumer"]
== 5. refusals
  ok    the same presentation again: replay_detected
  ok    key binding signed by another key: holder_binding_failed

6 passed, 0 failed
```

It writes to the W-Stack: one participant credential in the tenant's storage, its status list entry,
and one refused offer, which is deleted. Running it again adds another credential; the connector
presents the one that expires last.

## The connector's settings it uses

The same ones a deployed connector reads (ORCE environment):

| Setting | For | Here |
|---|---|---|
| `DSP_ADMIN_TOKEN` | the admin token of `POST /iam/credentials/offers` (empty refuses every call) | a random one |
| `DSP_TRUSTED_ISSUERS` | the issuers whose credentials are accepted and verified | the tenant's DID |
| `DSP_PARTICIPANT_VCT` | the participant credential type (`vct`) | the configuration's `vct`, from the issuer metadata |
| `DSP_IAM_AUDIENCE` | the audiences this connector accepts in presentations | a test endpoint |
| `OCM_RETRIEVAL_URL`, `OCM_STORAGE_URL`, `OCM_CRYPTO_URL` | the tenant's retrieval service, storage and crypto provider | the port-forwards |
| `OCM_TENANT`, `OCM_ACCOUNT`, `OCM_REGION`, `OCM_COUNTRY` | the tenant, and where its credentials are filed | `connector`, `default`, `EU`, `DE` |
| `OCM_KEY_NAMESPACE`, `OCM_KEY_GROUP`, `OCM_KEY` | the tenant's key, which signs the key bindings | `ocm-wstack`, `default`, `eckey` |

## Accept an offer by hand

With the connector deployed, the participant's administrator accepts an offer from the federation
issuer with:

```bash
curl -X POST https://<connector>/iam/credentials/offers \
  -H "Authorization: Bearer $DSP_ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"offer": "openid-credential-offer://?credential_offer=..."}'
```

`201` means stored. `403` means refused (the issuer isn't trusted, or it isn't a participant
credential), and the offer is deleted. The answer never contains the credential.

## Test hub: one local web interface with a sidebar menu

`test-hub.js` is a single-file local web UI (no build, no dependencies) that
replaces the former standalone test interfaces:

- **DSP contract demo**: the DSP contract demo panel (`demo-contract-panel.js`, embedded
  at `/panel`), which drives the full contract lifecycle against a local OPA:
  create a contract between two organisations with explicit terms (date window,
  visible columns, admitted role, counterparty DID), verify that a user of the
  other organisation gets exactly the rows and columns the contract names, then
  revoke the contract and verify the access is gone.
- **CR01 full test run**: runs the contract spec suite on demand
  (`node --test` on `services/dsp-connector/orce/tests/flows`) and shows one row
  per test of the final contractual test file (the 18 CR01 acceptance criteria of
  `../CR/Specifications/Final_CR01_Acceptance_Tests_FR_NFR.xlsx`, hardcoded in
  `test-hub.js` as `CR_TESTS`, one row each, with the status computed from the
  run), with the per-spec-file technical results in a collapsed section below.
- **Guard login e2e (CI)**: shows the last guard login e2e report. Two ways to
  produce a report: a CI job on a throwaway kind cluster (`E2E_TRIGGER_URL` to
  trigger it), or, when the hub is deployed on the validation cluster, the hub
  itself runs the e2e script on the cluster (`E2E_RUN_LOCALLY=1`, optional
  `E2E_CMD`, `E2E_BASE`, `E2E_NAMESPACE`, timeout `E2E_TIMEOUT_MINUTES`) and
  publishes the parsed report to `E2E_REPORT`. Enable the local run only on the
  validation cluster, behind the ICAM guard and a NetworkPolicy: the script
  restarts the login provider and clears lockouts in its own namespace.
  Note: `e2e.sh` only works against the local `up.sh` setup (stub verifier,
  `guard-login` deployment, `guard-login-local` secret). Against a guard
  installed with the chart and a real verifier it cannot run; on such a
  cluster the page only displays the last published report.

The hub binds to `127.0.0.1` by default (`HOST` to change it) and is
unauthenticated for local use. When deployed on a shared cluster, put it
behind the ICAM guard (wallet login, as the other FAP GUIs) and restrict
ingress with a NetworkPolicy - see
[manifests/test-hub.example.yaml](manifests/test-hub.example.yaml) for a
starting point (login proxy in front of the hub pod + NetworkPolicy).

See [docs/demo-scenario-contract.md](../../../docs/demo-scenario-contract.md) for
the step-by-step scenario.

```bash
# from the repository root
opa run --server --addr 127.0.0.1:8181 infrastructure/opa/bundle &
node services/dsp-connector/local/test-hub.js   # http://localhost:8091/
```

All decisions go through the real policy bundle (`facis.contract.enforce`,
including the contract `columns` term); only the Trino rows and the connector
HTTP endpoints are mocked. The Keycloak user of the counterparty organisation
is created directly in Keycloak, not by the panel.

## Test hub, one command

Prerequisites: Node.js, `python3` with PyYAML (the catalogue and negative
suite checks), `k6` for the perf probe, `kubectl`/`helm` for the cluster
probes, and a git checkout (license-check.sh reads git-tracked files; from a
source archive NFR-ICAM-05 cannot run).

The same contract lifecycle (City = Org1 data owner, Energy Coop = Org2
consumer) is the **DSP contract demo** menu of the test hub, started with one command:

```bash
# from the repository root, one command:
services/dsp-connector/local/run-demo.sh        # http://localhost:8091/
# headless check of the DSP contract demo menu (no browser):
services/dsp-connector/local/demo-contract-panel.test.sh
```

All decisions go through the real policy bundle (`facis.contract.enforce`,
including the contract `columns` term); only the Trino rows and the connector
HTTP endpoints are mocked. The Keycloak user of Energy Coop is created
directly in Keycloak, not by the panel.

## Deploying the test hub on the validation cluster

The hub is a single Node process; deploy it as one pod (image embedding the
repo, or the repo mounted), **behind the ICAM guard (wallet login) and a
NetworkPolicy restricting ingress to authorized users** - the same protection
as the other FAP GUIs. Never expose it unauthenticated.

Environment variables on the cluster:

| Var | Purpose |
|---|---|
| `PORT` | hub port (8091) |
| `HOST` | bind address (default `127.0.0.1`; set to `0.0.0.0` only inside a pod behind the login proxy) |
| `OPA_URL` | a **dedicated OPA instance next to the hub** (the Contract demo writes and deletes contracts in it, built-in ones included) - never the platform's policy engine, or a click on "revoke" would change the platform's decisions |
| `E2E_RUN_LOCALLY=1` | enables the "Run e2e on this cluster" button (only works against the local `up.sh` guard with the stub verifier; otherwise the page just shows the last published report) |
| `E2E_CMD` | e2e command (default `bash services/guard/local/e2e.sh`) |
| `E2E_BASE` | guard URL the e2e suite tests (default `http://localhost:8444`) |
| `E2E_NAMESPACE` / `E2E_KUBE_CONTEXT` | namespace/context the e2e suite runs against (its own test namespace, not production) |
| `E2E_TIMEOUT_MINUTES` | e2e timeout (default 30) |
| `E2E_REPORT` | where the e2e JSON report is written and read back |
| `E2E_TRIGGER_URL` | optional CI endpoint for pre-validation runs on a throwaway kind cluster |
| `NEG_TARGET` | target env file for the live suite (`ops/negative/targets/<name>.env`) |
| `NEG_REPORT_DIR` | where the live suite writes `results.json` (default `ops/negative/.report`) |
| `ACCEPT_REPORT` | where the combined acceptance report is stored |

The "Run full acceptance here" button on the CR01 page is gated by `ACCEPT_RUN_LOCALLY=1` and
runs the probes WHEREVER the hub runs: locally they target the local cluster
(kind context, `http://127.0.0.1:...` endpoints), on the validation cluster the
same probes target the client endpoints. Probe endpoints are configured with:

| Variable | Used by | Local default | On the validation cluster |
|---|---|---|---|
| `PROBE_KUBE_CONTEXT` / `PROBE_NAMESPACE` | destructive probes (failover + ORCE) | required, no default / `hub-probes` | explicit client context and a dedicated probe namespace |
| `E2E_BASE` | failover + e2e probe of the guard | `http://localhost:8444` | client guard URL |
| `TLS_ENDPOINTS` or `NEG_TARGET` | TLS scan (NFR-ICAM-01) | derived from the local target file; plain-HTTP local endpoints are skipped | HTTPS client endpoints, all must answer TLS 1.3 |
| `VERIFIER_BASE_URL` | k6 perf probe (NFR-ICAM-02) | `http://127.0.0.1:28083` | in-cluster verifier service URL |
| `PCM_NAMESPACE` / `PCM_COMPONENTS` / `WALLET_URL` / `KEYCLOAK_URL` / `TENANT` / `DOMAIN` | PCM onboarding probe (TC-PCM-001) | namespace `facis`, wallet `https://wallet.<tenant>.<domain>` | tenant namespace and client URLs of the validation cluster |

Probe results are merged into the criteria rows with their source, so the same
page shows PASS/FAIL from real runs both locally and on the validation cluster
(only the cluster run has contractual acceptance value). |

"Run tests" is read-only: it runs the spec suites in-process plus the read-only
probes (TLS scan, k6 perf, PCM onboarding). The destructive probes (failover,
which scales the login provider to 0, and ORCE idempotence, which installs a
helm release) are a separate action, off by default: `DESTRUCTIVE_PROBES=1`
and an explicit `PROBE_KUBE_CONTEXT`, run in `PROBE_NAMESPACE` (default
`hub-probes`), which the scripts clean up afterwards. |

RBAC: when `E2E_RUN_LOCALLY=1`, the hub pod's service account needs `kubectl`
rights limited to the e2e namespace (the script restarts the login provider
and clears lockouts there). The "CR01 full test run" menu runs the repo's spec
suites in-process (read-only, no cluster access needed).
