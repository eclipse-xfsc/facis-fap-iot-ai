# Validation Register - FACIS IoT & AI

Single place for the deviation requests and decisions that await validation by the client (Principal), raised against CR-FAP-IOTAI-ICAM-001. A deviation request accepted by the client is moved to [deviation-register.md](deviation-register.md) as a D-N entry; a validated decision is marked `Validated` here with the date.

## Contents

- [Deviation requests to validate](#deviation-requests-to-validate)
  - [VR-1: Guard replaces Keycloak on the GUI login path (FR-IAM-006 / FR-DL-010 mod. / TC-SSO-001)](#vr-1-guard-replaces-keycloak-on-the-gui-login-path-fr-iam-006--fr-dl-010-mod--tc-sso-001)
  - [VR-2: PCM Cloud not deployed; a conformant alternative wallet is used (FR-IAM-007 / TC-PCM-001)](#vr-2-pcm-cloud-not-deployed-a-conformant-alternative-wallet-is-used-fr-iam-007--tc-pcm-001)
  - [VR-3: FR-IAM-003 Builder chaining not implemented (TC-ORC-001)](#vr-3-fr-iam-003-builder-chaining-not-implemented-tc-orc-001)
  - [VR-4: FR-IAM-005 admin issuance/revocation of role credentials not implemented (TC-IAM-005)](#vr-4-fr-iam-005-admin-issuancerevocation-of-role-credentials-not-implemented-tc-iam-005)
  - [VR-5: FR-IAM-008 machine identity partial; F8 option open](#vr-5-fr-iam-008-machine-identity-partial-f8-option-open)
  - [VR-6: FR-IAM-004 JSON-LD (ldp_vc) not published in issuer metadata](#vr-6-fr-iam-004-json-ld-ldp_vc-not-published-in-issuer-metadata)
  - [VR-7: NFR-ICAM-02/03 evidence gaps; acceptance environment pending](#vr-7-nfr-icam-0203-evidence-gaps-acceptance-environment-pending)
- [Decisions to validate](#decisions-to-validate)
- [Open items without a decision yet](#open-items-without-a-decision-yet)

## Deviation requests to validate

### VR-1: Guard replaces Keycloak on the GUI login path (FR-IAM-006 / FR-DL-010 mod. / TC-SSO-001)

**Requirement**: FR-IAM-006 and FR-DL-010 (mod.) require Keycloak to remain the single token broker for all FAP GUIs and to provide an OID4VP identity-provider flow verified by the OCM W-Stack, mapping verified claims (`org_did`, `roles`, `purpose`) to realm roles and token claims.

**Proposed realization**: the guard (Ory Hydra authorization server plus login and consent provider, `services/guard`) issues the web applications' tokens after an OID4VP presentation verified by the W-Stack verifier (`services/guard/orce/flows/facis-guard-login.json`); the verified claims go into the access and ID tokens; the AI Insight UI is wired to the guard (`VITE_OIDC_*`). Keycloak remains only for the legacy demo (`infrastructure/keycloak` holds demo scripts only). Login is tested at level 1 (stub verifier) and level 2 (real W-Stack, two clusters).

**Justification**: blue-box guard pattern of the Zero Trust Demonstrator; one token issuer for every GUI; the W-Stack verifies presentations, it does not issue application tokens.

**Residual risk**: the CR names Keycloak as the broker and NFR-ICAM-03 asks for a break-glass admin login at Keycloak; neither a Keycloak OID4VP IdP flow nor a break-glass login exists today. TC-SSO-001 must run on the Principal-provided cluster against whichever broker is chosen.

**Status**: pending client validation.

### VR-2: PCM Cloud not deployed; a conformant alternative wallet is used (FR-IAM-007 / TC-PCM-001)

**Requirement**: FR-IAM-007: users MUST be onboarded to PCM Cloud via the Keycloak realm provisioned by the PCM Builder, with synchronisation to the paired smartphone wallet (IDM.PCM.E1.00020); TC-PCM-001 requires a role VC visible in PCM Cloud and the smartphone wallet.

**Proposed realization**: PCM Cloud is not deployed (it is not part of the `ocm-wstack` ApplicationSet; see `infrastructure/wstack/local/README.md`, "Not covered"). Local and level-2 tests deliver role credentials over OID4VCI to the walt.id web wallet and to a scripted test wallet (`services/guard/local/test-wallet.js`, `services/guard/local/wstack/issue.sh`). See decision DEC-4.

**Justification**: `docs/architecture/icam-target-architecture.md` §7: PCM Cloud is supported as soon as a release that speaks DCQL is available; until then a conformant wallet is used and the same flows and tests apply.

**Residual risk**: TC-PCM-001 cannot pass without PCM Cloud, and the smartphone-wallet sync is untested.

**Status**: pending client validation.

### VR-3: FR-IAM-003 Builder chaining not implemented (TC-ORC-001)

**Requirement**: FR-IAM-003: the ORCE deployment flow MUST invoke the OCM W-Stack and PCM Cloud Builder nodes and consume their output contracts (`ocmUrl`, `pcmUrl`, `issuerId`, `keycloakUrl`, `clientSecret`, `externalIp`, `status`) without manual copying, storing them in ORCE context and Kubernetes Secrets; TC-ORC-001: two consecutive runs, no manual input, no duplicates.

**Current state**: no ORCE flow invokes the Builder nodes. The W-Stack is deployed from the pinned XFSC charts by scripts (`infrastructure/wstack/local/up.sh` locally, ApplicationSets in a real deployment) and the output contract is wired by hand into the chart-rendered Secret (`services/dsp-connector/helm/facis-dsp-connector/templates/orce-secret.yaml`) and the `OCM_*`/`DSP_*` environment of the ORCE pod.

**Justification**: the Builder nodes themselves are out of CR scope (Principal-provided ESB ICAM), but the chaining flow is in scope and not yet built; its Builder HTTP API contract (ESB ICAM SRS §3.1/§3.2) must be confirmed first, as well as the §9 deployment boundaries (open item below).

**Residual risk**: deployment is not zero-touch and the secret values can drift.

**Status**: pending client validation; blocked on the Builder API contract and the Principal environment.

### VR-4: FR-IAM-005 admin issuance/revocation of role credentials not implemented (TC-IAM-005)

**Requirement**: FR-IAM-005: administrators MUST be able to issue, re-issue and revoke `FapIotAiRoleCredential` to users' PCM Cloud wallets; revocation MUST take effect at the next login or token refresh, within 5 minutes.

**Current state**: the schemas and OID4VCI metadata exist (`schemas/credentials`), the local W-Stack test issuer can mint role VCs (`infrastructure/wstack/local/issuer/issuer.js`) and the guard level-2 test issues them to a test wallet (`services/guard/local/wstack/issue.sh`). The verification side is complete: the status list is checked on every DSP request (`facis-dsp-iam-verify.json`) and every login (`services/guard/orce/src/guard-status-list.js`), and tokens live 5 minutes. Missing: an admin ORCE flow that creates an OID4VCI offer for a role credential from an onboarding record (F2 in `icam-flows.md` is design-only) and an admin endpoint that revokes a status entry (the former hub revoke routes return 410, `facis-dsp-iam-retired.json`). See decisions DEC-1 and DEC-6.

**Justification**: the admin surface needs the authorization model validated before it is built.

**Residual risk**: today role credentials can be minted by whoever reaches the test issuer (local only, port-forwarded, no authentication) and revocation is manual at the status list.

**Status**: pending client validation; implementation follows the validation.

### VR-5: FR-IAM-008 machine identity partial; F8 option open

**Requirement**: FR-IAM-008 / TC-SVC-001: connectors, NiFi, Spark and AI Processing MUST authenticate with tokens obtained from a `FapServiceCredential`; static long-lived secrets MUST NOT be used on the data path.

**Current state**: the `FapServiceCredential` schema is published and a JWT-bearer service-credential grant is implemented as an option for AI Insight/Trino (`AI_INSIGHT_TRINO__OIDC_GRANT=service_credential` in `services/ai-insight-service/orce/flows/ai-insight-anomaly.json`). The general machine flow (F8 in `icam-flows.md`) is still a design option, and Kafka transfers deliver no in-band credentials (deviation D-4). See decision DEC-5.

**Justification**: which of the two F8 options is mandated was an open point of the target architecture (§10).

**Residual risk**: static secrets remain in places (Kafka mTLS arranged out-of-band, D-4 / Q-15).

**Status**: pending client validation.

### VR-6: FR-IAM-004 JSON-LD (ldp_vc) not published in issuer metadata

**Requirement**: FR-IAM-004: the three credential schemas MUST be registered with OID4VCI issuer metadata in "JSON Schema, SD-JWT and JSON-LD VC formats".

**Current state**: `schemas/credentials/generated/issuer-credential-configurations.json` publishes `jwt_vc_json` and `dc+sd-jwt` configurations; the JSON-LD context (`facis.context.jsonld`) exists but no `ldp_vc` configuration is generated. See decision DEC-3.

**Justification**: the W-Stack crypto provider verifies SD-JWT VCs in its current release (D-8); JSON-LD was not needed on the verification path.

**Residual risk**: an `ldp_vc`-only consumer cannot be served.

**Status**: pending client validation.

### VR-7: NFR-ICAM-02/03 evidence gaps; acceptance environment pending

**Requirement**: NFR-ICAM-02: VP verification SHOULD complete within 500 ms at p95 under 50 concurrent requests. NFR-ICAM-03: wallet login MUST NOT reduce control-plane availability below 99.9%, and Keycloak SHOULD keep a break-glass admin login. The CR is accepted only when TC-DCP-001, TC-SSO-001 and TC-GOV-001 pass on the Principal-provided Kubernetes environment; local kind tests alone are not sufficient.

**Current state**: `perf/` covers catalogue, negotiation, rest access, http fetch and Trino latency, but no load test measures the VP verification path (and the nonce replay cache means each request needs a fresh presentation). No break-glass admin login exists. All current ICAM evidence comes from local kind clusters.

**Justification**: the 500 ms / 5 min targets are proposals the Contractor may revise (CR "Assumption handling").

**Residual risk**: NFR-ICAM-02 is unmeasured and the acceptance tests still need the Principal-provided cluster.

**Status**: pending Principal environment + perf run + NFR values confirmation.

## Decisions to validate

Decisions taken on the project side on 2026-12-01, pending client validation.

| ID | Clarification | Decision (2026-12-01) | Affects |
|---|---|---|---|
| DEC-1 | Who are the "Administrators" of FR-IAM-005; can an organisation issue role VCs for its own users? | Two administrator levels: federation admins for participant VCs; each organisation's admins for the role VCs of their own users, via delegation through the organisation's participant credential | VR-4 |
| DEC-2 | Where is the participant VC stored ("OCM W-Stack stores it")? | In the participant's own W-Stack tenant (as realized; confirms D-8) | D-8 |
| DEC-3 | Is JSON-LD (ldp_vc) required in the issuer metadata (FR-IAM-004)? | No: stay with `jwt_vc_json` + `dc+sd-jwt`; `ldp_vc` is poorly supported by wallets | VR-6, D-8 |
| DEC-4 | Which wallet is authoritative while PCM Cloud has no DCQL release? | walt.id, already integrated; PCM Cloud plus smartphone-wallet sync when its release ships (TC-PCM-001) | VR-2 |
| DEC-5 | F8 machine-identity option; Kafka ACL provisioning? | Presentation exchanged for a short-lived token (the guard-compatible option); the Kafka credential model stays pending (D-4 / Q-15) | VR-5 |
| DEC-6 | Revocation: interface and rights | The 5-minute requirement is about authentication-token revocation: 5-minute tokens, no offline refresh, status-list check at the next login and DSP request | VR-4, VR-7 |
| DEC-7 | did:web vs did:key | did:web for organisations, services and the federation issuer; did:key stays allowed only for wallet holders (the valid role example and walt.id use did:key holders) | D-8 |

## Open items without a decision yet

- §9 deployment boundaries and the federation TSA operator: what the Principal provides vs what the Contractor deploys (affects VR-3).
- Keycloak vs guard on the GUI login path (affects VR-1).
- NFR-ICAM-02/03 values: the CR allows the Contractor to propose others (affects VR-7).
