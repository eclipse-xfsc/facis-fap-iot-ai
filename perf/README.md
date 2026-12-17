<!-- SPDX-License-Identifier: Apache-2.0 -->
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

- [k6](https://k6.io) v2 (tested with v2.4.0): `vp-verify.js` signs ES256 with
  the WebCrypto global `crypto.subtle` (~0.1 ms per signature, so the load
  generator's CPU does not distort the run) to mint one fresh presentation
  per request.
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
    polls the record until `presentation-received` or a deadline well above
    the 500 ms target (`PERF_VERIFY_TIMEOUT_MS`, default 5 s), so a slow
    verification is timed, not counted as a failure; the timed leg is the post
    plus that polling, recorded only when both succeed. Run it with
    `PERF_VUS=50`.
  - What NFR-ICAM-02's "50 concurrent" means here: `PERF_VUS=50` is 50
    concurrent harness iterations (create + request object + post + record
    poll each), so up to 50 verification legs can be in flight at the
    verifier at once, but the exact concurrency depends on how fast each leg
    completes. The achieved verification rate (verif/s) is printed in the
    report's Measured column; read it next to the p95 when judging the NFR.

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
single markdown table (threshold, measured p95/achieved rate, PASS/FAIL). A
row is FAIL whenever any threshold k6 marks as crossed in that script's
export (including the check rate), not only when the p95 breaches the limit;
for `k6-vp-verify` the `vp_verified` rate must also be ≥ 0.99. FAIL is
decided first, so a run with crossed thresholds is FAIL even when the trend
has no samples (this matches k6's exit code); INCONCLUSIVE applies only when
nothing crossed and the export has no `vp_verify_ms` samples (k6 exports
an empty trend's p95 as 0) or no `vp_verified` metric. The Measured column
also reports verif/s (verified iterations per second, not raw iterations).
That file plus the raw JSON outputs are the NF-9 evidence package. Record
the target environment, git commit, and IAM mode alongside.

## Smoke test: harness check, NOT acceptance evidence

`smoke/mock-verifier.js` is a mock of the W-Stack verifier's internal API
(create request, request object, post presentation, read record). It does no
cryptographic verification, so a run against it says nothing about real VP
verification latency. Use it only to check that the harness works end to end
(script runs, ES256 signing per iteration, thresholds, summary export,
`report.py` aggregation):

```bash
PAIR="$(node -e "const k=require('crypto').generateKeyPairSync('ec',{namedCurve:'P-256'});console.log(JSON.stringify({priv:k.privateKey.export({format:'jwk'}),pub:k.publicKey.export({format:'jwk'})}))")"
MOCK_HOLDER_PUBLIC_JWK="$(echo "$PAIR" | node -e "console.log(JSON.parse(require('fs').readFileSync(0)).pub)")" \
  node smoke/mock-verifier.js &               # mock on 127.0.0.1:28099
VERIFIER_BASE_URL=http://127.0.0.1:28099 VERIFIER_TENANT=fap \
PERF_VP_HOLDER_JWK="$(echo "$PAIR" | node -e "console.log(JSON.parse(require('fs').readFileSync(0)).priv)")" \
PERF_VP_CREDENTIAL="aaa.bbb.ccc" \
PERF_VUS=50 PERF_DURATION=60s \
  k6 run --summary-export evidence/k6-vp-verify-smoke.json k6/vp-verify.js
```

The mock serves the same paths the script calls and checks the presentation's
key-binding JWT: the nonce issued for that state, the RFC 9901 `sd_hash`
(unpadded base64url of the SHA-256 of the presented credential), and, when
`MOCK_HOLDER_PUBLIC_JWK` is set, the ES256 signature. Export to
`k6-vp-verify-smoke.json`, NOT `k6-vp-verify.json`: `report.py` reads the
latter as NF-9 acceptance evidence, and a mock run must never show up there
as a PASS.

Reference run (k6 v2.4.0, 2026-12-14, this harness against the mock with
`MOCK_HOLDER_PUBLIC_JWK` set, so every key-binding signature is verified):
50 VUs / 60 s, 122,892 iterations, 737,352 checks, 0 failures,
`vp_verified` 100%, `vp_verify_ms` p(95) = 20 ms, ~2,048 verif/s, all 50
VUs sustained. This validates the harness only; NFR-ICAM-02 evidence
requires a run against the real verifier on the Principal-provided cluster.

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
