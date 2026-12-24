<!-- SPDX-License-Identifier: Apache-2.0 -->
# QA report: ICAM change request

Run of 21 December 2026 on the Principal's Kubernetes, 26 minutes, nothing deployed meanwhile. Scenarios:
`ops/acceptance/bdd/features/`. The recorded results are handed over with the acceptance
records; `ACCEPTANCE_RESULTS=<folder> python -m pytest ops/acceptance/bdd` reads them: 26 scenarios passed, 6 failed.

## Acceptance gate

| Test case | Result | Evidence (recorded results) | Open |
|---|---|---|---|
| TC-DCP-001 | All sub-cases a to g pass | `main`, `revoked`, `tampered`, `status` | The connector checks the presentation, the W-Stack its signature and status: to be accepted |
| TC-SSO-001 | a, c, d pass at every application; b passed on 21 Dec: login from Paradym Wallet 1.24.0 on an iPhone 12, `guard.login.accepted` in the guard's log | `pcm`, `declined`, `misuse` | b is a manual run (a phone), not part of the scripted run |
| TC-GOV-001 | a, b, c pass | `gov`, `lake`, `tokens`, `rights`, `events` | The gateway's logged decisions do not name role, organisation and purpose |

The gate is not passed until these points are closed.

## Other test cases

| Test case | Result | Evidence | Open |
|---|---|---|---|
| TC-IAM-001 | Passed | `config`, `revoked` | |
| TC-ORC-001 | Repeated connector installation passes | `idempotent` | Helm instead of the Builder's nodes: deviation to be approved |
| TC-SCH-001 | SD-JWT VC passes | `sch` | No JSON-LD credential: deviation to be approved |
| TC-IAM-005 | Passed, denied 1 s after revocation | `pcm`, `adminapi`, `change` | |
| TC-ACC-001 | Passed | `acc`, `tokens` | |
| TC-PCM-001 | Onboarding passes | `pcm` | Smartphone: deviation to be approved |
| TC-SVC-001 | a passes; b and c not met | `config` | A password login for a client outside this delivery; two old test jobs |
| TC-AI-003 | b and c pass, Kafka excepted | `ai`, `prompts`, `config` | Kafka: deviation D-4 |
| TC-AUD-001 | Not met | `events` | No correlation ID in Trino's decisions and the W-Stack's signature checks |
| NFR-ICAM-01 | Not met | `config` | One endpoint accepts TLS 1.2; not all secrets come from OpenBao |
| NFR-ICAM-02 (Should) | Not met: p95 1.7 to 3.1 s | `load` | Throughput of the W-Stack |
| NFR-ICAM-03 | Control plane 100 % while wallet login is off; break-glass passes | `login`, `restart` | Failover of Keycloak: not run |
| NFR-ICAM-04 | Credential and presentation pass | `personal` | DPIA of PCM Cloud |
| NFR-ICAM-05 | Licence check passes | `ops/license-check.sh` | Repeat on `main` once everything is merged |
