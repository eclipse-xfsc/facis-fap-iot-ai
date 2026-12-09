# FACIS Performance Evidence Harness (NF-9)

Load-test scripts and p95 report generation for every QA performance
threshold (Inspection & Approval §11.4 + FR-AI-001). Scripts embed their
thresholds, so each run is self-judging (non-zero exit on breach); the
aggregator turns the collected outputs into the QA evidence report.

| QA test | Threshold | Script | Output |
|---|---|---|---|
| #16 Catalog request | p95 < 500 ms | `k6/catalogue.js` | `evidence/k6-catalogue.json` |
| #17 Negotiation completes | < 5 s | `k6/negotiation.js` | `evidence/k6-negotiation.json` |
| #18 HTTP data fetch (1000 readings) | p95 < 2 s | `k6/http-fetch.js` | `evidence/k6-http-fetch.json` |
| #19 Kafka throughput | ≥ 10,000 msg/s sustained | `kafka/throughput.py` | `evidence/kafka-throughput.json` |
| #20 Data retrieval via JDBC | p95 < 1 s | `trino/query-latency.py --profile jdbc` | `evidence/trino-jdbc.json` |
| #21 Data retrieval via REST | p95 < 1 s | `k6/rest-access.js` | `evidence/k6-rest-access.json` |
| FR-AI-001 AI retrieval (1000 records) | p95 < 500 ms | `trino/query-latency.py --profile ai` | `evidence/trino-ai.json` |
| NFR-ICAM-02 VP verification (50 concurrent) | p95 < 500 ms | `k6/vp-verify.js` | `evidence/k6-vp-verify.json` |

## Prerequisites

- [k6](https://k6.io) ≥ 0.52 (single binary; no cluster tooling needed).
  `vp-verify.js` signs ES256 in-script (k6 v2's `k6/crypto` has no asymmetric
  sign) to mint one fresh presentation per request.
- Python 3.11 + `pip install -r perf/requirements.txt` (confluent-kafka, trino).
- Copy `env.example`, fill it in, `source` it. Notes:
  - AI Insight endpoints require a Bearer token since NF-6 (`FACIS_TOKEN`,
    one of the required roles, e.g. `data_analyst`).
  - For the DSP scripts either set `DSP_IAM_ENFORCE=off` for the session or
    provide `DSP_AUTH_HEADER` with a valid VP; record the choice in the run
    log.
  - Kafka uses the cluster mTLS certs (`KAFKA_SSL_*`, same files the ORCE
    pod mounts at /etc/kafka-certs).
  - `vp-verify.js` needs the W-Stack verifier URL/tenant/group and the test
    holder material (`VERIFIER_*`, `PERF_VP_HOLDER_JWK`, `PERF_VP_CREDENTIAL`),
    issued by the local W-Stack issuer. Each iteration creates a presentation
    request, signs a VP with that request's nonce (the nonce replay cache
    rejects replays, so a canned VP cannot measure verification), posts it and
    polls the record until `presentation-received`; the timed leg is the post
    plus that polling, recorded only when both succeed. Run it with
    `PERF_VUS=50`.
  - What NFR-ICAM-02's "50 concurrent" means here: `PERF_VUS=50` is 50
    concurrent harness iterations, each spending most of its time creating the
    request and signing in JavaScript, so fewer than 50 verifications are in
    flight at the verifier at once. The achieved verification rate
    (iterations/s) is printed in the report's Measured column; read it next to
    the p95 when judging the NFR.

## Running

```bash
cd perf
mkdir -p evidence

k6 run --summary-export evidence/k6-catalogue.json  k6/catalogue.js
k6 run --summary-export evidence/k6-negotiation.json k6/negotiation.js
k6 run --summary-export evidence/k6-http-fetch.json k6/http-fetch.js
k6 run --summary-export evidence/k6-rest-access.json k6/rest-access.js
k6 run --summary-export evidence/k6-vp-verify.json k6/vp-verify.js

python kafka/throughput.py   --out evidence/kafka-throughput.json
python trino/query-latency.py --profile jdbc --out evidence/trino-jdbc.json
python trino/query-latency.py --profile ai   --out evidence/trino-ai.json

python report.py             # -> evidence/perf-report-<UTC stamp>.md
```

Each k6 script defaults to a 60 s steady load (`PERF_VUS`/`PERF_DURATION`
override). `report.py` aggregates whatever exists under `evidence/` into a
single markdown table (threshold, measured p95/achieved rate, PASS/FAIL) —
that file plus the raw JSON outputs are the NF-9 evidence package. Record
the target environment, git commit, and IAM mode alongside.

## Smoke test: harness check, NOT acceptance evidence

`smoke/mock-verifier.js` is a mock of the W-Stack verifier's internal API
(create request, request object, post presentation, read record). It does no
cryptographic verification, so a run against it says nothing about real VP
verification latency. Use it only to check that the harness works end to end
(script runs, ES256 signing per iteration, thresholds, summary export,
`report.py` aggregation):

```bash
node smoke/mock-verifier.js &                     # mock on 127.0.0.1:28099
VERIFIER_BASE_URL=http://127.0.0.1:28099 VERIFIER_TENANT=fap \
PERF_VP_HOLDER_JWK="$(node -e "console.log(JSON.stringify(require('crypto').generateKeyPairSync('ec',{namedCurve:'P-256'}).privateKey.export({format:'jwk'})))")" \
PERF_VP_CREDENTIAL="aaa.bbb.ccc" \
PERF_VUS=50 PERF_DURATION=60s \
  k6 run --summary-export evidence/k6-vp-verify.json k6/vp-verify.js
```

The mock now serves the same paths the script calls and refuses a presentation
whose key-binding JWT does not carry the issued nonce, so this run proves the
harness end to end.

Reference run (k6 v2.4.0, 2026-12-09, this harness against the mock):
50 VUs / 60 s, 1,153 iterations, 6,918 checks, 0 failures, `vp_verify_ms`
p(95) = 174 ms, 19 verif/s (the load generator reached 22 of the 50 VUs: the
in-JavaScript ES256 signing is CPU-bound, which is why the achieved
verification rate is far below 50 concurrent). This validates the harness
only; NFR-ICAM-02 evidence requires a run against the real verifier on the
Principal-provided cluster (see `docs/validation-register.md`, VR-7).

## Honest-labeling notes for the QA session

- **#20 (JDBC)**: `trino/query-latency.py` uses the Trino Python DBAPI
  client, which speaks the same `/v1/statement` protocol as the official
  Trino JDBC driver. If the QA insists on the literal JDBC driver, run the
  same query through `trino-jdbc` in any JDBC client and attach that timing;
  the script's numbers are directly comparable.
- **#18**: the fetched window must actually contain ≥ 1000 readings — the
  script checks and reports the row count; pick `PERF_WINDOW_FROM/TO`
  accordingly.
- **#19**: the producer must be network-close to the brokers (run from a pod
  inside the cluster, not a laptop over VPN) for the number to be meaningful.
