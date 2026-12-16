<!-- SPDX-License-Identifier: Apache-2.0 -->
# Wiring tests

The cases a unit test cannot see: how the flows are wired (HTTP in and out
nodes, link calls, `senderr`, timeouts) when a dependency is down, slow or wrong.
Each test starts the real ORCE image with a service's flows from its Helm chart
and sends real HTTP requests; every case must end in a refusal within a time
bound, never in a hang.

```sh
ops/negative/wiring/run.sh              # guard and DSP connector, about 70 s with the image present
ops/negative/wiring/run.sh guard        # or connector
```

Needs Docker, Node.js 20+, openssl and Helm. The image (`ecofacis/xfsc-orce`, the
release the charts pin) is linux/amd64: on an arm64 machine Docker emulates it.
`run.sh` pulls it if missing and always removes the containers it started.

## How it works

- `harness/orce.js` runs the image with the chart's flow files and
  `runtime/prepare.js`, which prepares the runtime home as the chart's init
  containers do. The connector's database client, Kafka client and Kafka nodes
  are stand-ins (`runtime/modules/`): no database, no Kafka, and each Kafka
  publish is logged as `NEGSUITE_KAFKA_PUBLISH`.
- `harness/chart.js` renders each service's environment from its chart
  (`helm template`, the chart's defaults plus what an install must give), so a
  changed default in `values.yaml` or a template reaches the tests. Only the
  dependencies' addresses point at the stubs, and Kafka, Trino and the
  connector's database at a closed port.
- `harness/stub.js` serves each dependency from the test host (HTTP, or HTTPS
  with a CA made per run by `harness/tls.js`). A stub, or one of its routes, can
  be `refused`, `reset`, `hang`, `error` (500) or `garbage`.
- `guard.spec.js`: the login provider with a stub authorization server, the
  stub verifier (`services/guard/local/stub-verifier.js`), the issuer's status
  list and DID document, and the policy engine; plus two guards whose settings
  are missing or invalid.
- `connector.spec.js`: three connectors (the chart's settings, no settings,
  unknown mode values) with a stub crypto provider, policy engine, retrieval
  and storage services, and the issuer's and participants' `did:web`
  documents. Presentations are built with
  `services/dsp-connector/orce/tests/harness/sdjwt-fixtures.js`.

Each test is named after its case (`NEG-GUARD-033: ...`); the catalogue's
`wiring` field is `<spec>.<short name>`, the spec being `guard` or `connector`. A case with a `gap` is a `todo` test: it
asserts the fail-closed behaviour, fails today and does not fail the run.
When one passes (or is skipped), `run.sh` lists it and exits 1: check the fix and remove the gap. Each
spec starts with a `control` test that proves a valid request gets through.
