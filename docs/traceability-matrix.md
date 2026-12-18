<!-- SPDX-License-Identifier: Apache-2.0 -->
# Traceability Matrix - ICAM change request

Final-form traceability matrix required by QA-01 (the final acceptance test list):
every check maps to an SRS requirement ID, a CR change, an acceptance test case, and the
evidence in this repository. The final QA report will link the per-gate evidence on top of
this matrix.

Status legend:

- **Pass (local)**: verified on the local kind setup / CI; must be re-run on the validation cluster for final acceptance.
- **Partial (local)**: implemented and tested locally, but a sub-case is missing (see note).
- **Blocked: PCM Cloud**: cannot be tested until the PCM Cloud delivery arrives.
- **Blocked: validation cluster**: final run requires the Principal-provided Kubernetes environment (acceptance gate).
- **Deviation D-x**: recorded in `docs/deviation-register.md`, pending client/PMO sign-off.

Acceptance gate (from the change request and the final test list): acceptance is granted only when
TC-DCP-001, TC-SSO-001 and TC-GOV-001 pass on the Principal-provided Kubernetes
environment; local runs alone are not sufficient.

## Functional requirements (Final list, sheet "Functional (FR)")

| Req ID | CR change | Test case | Pass criterion (abridged) | Local evidence in this repo | Local result | Final status |
|---|---|---|---|---|---|---|
| IDM.OCM.W-STACK.00046 | Prerequisite | Module acceptance | OCM W-Stack module acceptance record valid | Deployment of W-Stack via `infrastructure/wstack/` | Pass (local deploy) | Re-confirm on validation cluster |
| IDM.PCM.E1.00020 | Prerequisite | Module acceptance | PCM Cloud wallet sync module acceptance valid | none (PCM not delivered) | - | **Blocked: PCM Cloud** |
| FR-IAM-001 | mod. | TC-IAM-001 | Participant VC issued by OCM W-Stack, did:web resolvable, key in TSA | `infrastructure/wstack/local/issuer/` (local stub issuer), `docs/architecture/icam-flows.md` F1 | Partial (local stub only; the requirement names the OCM W-Stack) | Re-run on cluster with real W-Stack + TSA |
| FR-IAM-002 | mod. (SHOULD to MUST) | TC-DCP-001 | Valid VP accepted; expired/revoked/tampered/no-VP/misused replay rejected; logged with correlation ID | `services/dsp-connector/orce/tests/flows/iam-verify-wstack.spec.js`, `dsp-consumer-iam-gate.spec.js` (QA NF-1 Met); NF-7 TCK provider-synchronous 4/4 green | Pass (local) | **Acceptance gate: blocked, validation cluster** |
| FR-IAM-003 | new | TC-ORC-001 | Builder chaining in ORCE, output contracts consumed, idempotent re-run | `docs/architecture/icam-flows.md` F0; W-Stack Builder part local | Partial (local) | PCM Builder part **blocked: PCM Cloud**; full run on cluster |
| FR-IAM-004 | new | TC-SCH-001 | Three schemas published (JSON Schema, SD-JWT, JSON-LD) + issuer metadata | `schemas/credentials/` (3 schemas, examples, `tools/validate-schemas.py`, `generated/issuer-credential-configurations.json`) | Pass (local validator) | well-known endpoint check on cluster |
| FR-IAM-005 | new | TC-IAM-005 | Role VC issue/reissue/revoke to PCM wallet; denial <= 5 min | `iam-issue-wstack.spec.js`, `iam-admin-wstack.spec.js` (issuance + admin/revocation, merged via #34/#41); `services/credential-admin/` UI merged via #41 | Partial (local: API side; wallet delivery pending) | Wallet delivery + revocation timing **blocked: PCM Cloud**, final on cluster |
| FR-IAM-006 / FR-DL-010 | new / mod. | TC-SSO-001 | Wallet login on every FAP GUI; token holds org_did, roles, purpose; misuse rejected | `services/guard/orce/tests/flows/guard-login.spec.js` (stub verifier); NiFi/Superset GUI wiring merged via #38; wallet login still on the stub verifier locally | Partial (local, stub verifier; real PCM pending) | **Acceptance gate: blocked, validation cluster + PCM Cloud** (sub-cases (a)/(b) need real PCM/smartphone wallet) |
| FR-DL-010 | mod. | TC-ACC-001 | Keycloak single token broker; foreign tokens rejected | Guard token verification in `services/guard/orce/`; forged-role-header negative test in `services/ai-insight-service` (`policy-rate-limit.spec.js`). No foreign-token rejection test yet | Partial (local) | Add foreign-token rejection test; re-run on cluster |
| FR-IAM-007 | new | TC-PCM-001 | PCM onboarding + smartphone wallet sync | `ops/acceptance/pcm-onboarding.sh` (PCM Cloud delivered via eclipse-xfsc/deployment#19; probe checks PCM components ready in the tenant namespace + tenant realm OIDC + wallet endpoint) | Probe on the validation cluster | Pass on the validation cluster |
| FR-IAM-008 | new | TC-SVC-001 | Machine clients use FapServiceCredential tokens; no static secret on data path | Access objects credential-free by design (deviation D-4); secret scan: see CI | Partial (local) | Secret scan over cluster manifests + rejection test on cluster |
| FR-DL-011 | mod. (SHOULD to MUST) | TC-GOV-001 | Row/column filtering matches role via OPA on VC-derived claims; denied without VC | `dsp-data-verify-harness.spec.js` (HMAC data token only); `infrastructure/opa/bundle/lakehouse/lakehouse.rego` + `lakehouse_test.rego` (column-restriction decision only). No row filter, no Trino-OPA wiring yet; Flow D doc in open PR #32 (still pending merge) | Partial (local) | **Acceptance gate: blocked, validation cluster** |
| FR-IAM-009 | new | TC-AI-003 | One OPA bundle for Trino, APISIX, Kafka ACL, AI purpose | AI-insight auth flow (`ai-insight-auth.json`) and policy specs; no APISIX routes or per-agreement Kafka ACLs in the repo (deviation D-4) | Partial (local) + Deviation D-4 | Re-run on cluster |
| FR-IAM-010 | new | TC-AUD-001 | Every issuance/presentation/verification/revocation/OPA decision emits JSON event with correlation ID | `services/dsp-connector/orce/tests/flows/audit-correlation-id.spec.js` covers `iam.verify` events only (correlation id from X-Correlation-Id, no token material); issuance/revocation/OPA events not yet covered | Partial (local) | Full audit run + log-stack query on cluster |
| Inspection & Approval | - | QA-01 | Matrix + BDD tests + docs + final QA report linking evidence per gate | **This document** + `docs/test-strategy.md`, `docs/qa-self-assessment.md` | Partial (local) | Final QA report after cluster runs |

## Non-functional requirements (Final list, sheet "Non-functional (NFR)")

| Req ID | Test case | Pass criterion (abridged) | Local evidence in this repo | Local result | Final status |
|---|---|---|---|---|---|
| NFR-ICAM-01 | NFR-ICAM-01 | TLS 1.3 on all ICAM endpoints; secrets in K8s Secrets via ESO/OpenBao; masked in logs | `infrastructure/tls/verify-tls.sh` (re-runnable scan), PR 39/43 external-secrets charts, `docs/qa-self-assessment.md` NF-8 | Pass (local TLS 1.3 floor verified) | TLS scan + log masking check on cluster |
| NFR-ICAM-02 | NFR-ICAM-02 (S) | VP verification p95 <= 500 ms at 50 concurrent requests | `perf/k6/` load scripts on main; VP-verify load test + evidence report in open PR #44 (pending merge) | Partial (local load scripts ready) | **Blocked: validation cluster** for the official run |
| NFR-ICAM-03 | NFR-ICAM-03 | Failover: control plane stays >= 99.9% SLA; (S) break-glass admin login works | Break-glass admin account: Bootstrap admin in `services/guard/local/` scripts; `keycloak.yaml` + `guard-keycloak-admin` Secret merged via #42 | Partial (local: account exists, doc/test pending - see follow-up list) | Failover test **blocked: validation cluster**; break-glass doc + local test doable now |
| NFR-ICAM-04 | NFR-ICAM-04 | Role VC personal data limited to name, email, org DID, roles; (S) SD-JWT selective disclosure; DPIA updated for PCM | `schemas/credentials/` schemas + `tools/validate-schemas.py`; `infrastructure/wstack/local/issuer/claims-policy.test.js` (issuer drops claims beyond the allowlist) | Pass (local schema + stub issuer) | Issued-VC review + DPIA record **blocked: PCM Cloud**; SD-JWT is Should |
| NFR-ICAM-05 | NFR-ICAM-05 | All deliverables Apache 2.0 in the Principal's repository under XFSC governance | Root `LICENSE` (Apache 2.0) + `NOTICE.md`; per-file SPDX tags audited by `ops/license-check.sh` (CI job `license-check`) | Pass (local audit, green in this branch) | Re-run CI license-check on every PR |

## Open follow-ups tracked from this matrix

1. PCM Cloud delivered (eclipse-xfsc/deployment#19) unblocks: IDM.PCM.E1.00020, TC-PCM-001 (probe `ops/acceptance/pcm-onboarding.sh`), TC-IAM-005 (wallet part), TC-SSO-001 (a)/(b), TC-ORC-001 (PCM Builder part), NFR-ICAM-04 (DPIA).
2. Validation cluster access unblocks: the acceptance gate (TC-DCP-001, TC-SSO-001, TC-GOV-001), NFR-ICAM-02, NFR-ICAM-03 (M part), TCK async remainder (D-5), final NF-9/NF-10 evidence captures.
3. Doable now in the repo: break-glass documentation + local test (NFR-ICAM-03 S), foreign-token rejection test (TC-ACC-001), and the final QA report once cluster runs exist. Done in this branch: license audit (NFR-ICAM-05), schema validation + issuer claims policy in CI (TC-SCH-001 / NFR-ICAM-04), secret scan (TC-SVC-001). Audit-event evidence for TC-AUD-001 is Partial (iam.verify only).
