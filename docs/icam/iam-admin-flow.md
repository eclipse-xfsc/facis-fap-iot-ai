# Admin issuance and revocation of role credentials (iam.admin)

The FAP admin flow that FR-IAM-005 asks for: issue, re-issue and revoke
`FapIotAiRoleCredential` for the organisation's users. Implemented as the ORCE
flow tab `facis-dsp-iam-admin.json` of the DSP connector (admin bearer
`DSP_ADMIN_TOKEN`).

## Identifiers used in this document and the flow tab

- **VR-n**: a deviation request pending client validation. VR-4 (the gap this
  flow closes) is listed, with the other VR-n, in `docs/validation-register.md`,
  delivered separately from this pull request (branch `feature/validation-register`,
  merged into the integration branch `feature/icam-flow-d`); the entries cited
  here are summarised in words below.
- **DEC-n**: a project decision of 2026-12-01 pending client validation, same
  register. DEC-1: two administrator levels, with delegation of role-VC issuance
  to organisations through their participant credential. DEC-6: revocation
  means authentication-token revocation within 5 minutes.

## Dependency on other pull requests

The flow reads `DSP_ADMIN_TOKEN` and the `OCM_*` tenant settings from the
connector chart, which come from the W-Stack identity work (PR #31), and the
local reference issuer is the test issuer of PR #29. Until those merge, the
endpoints fail closed (401/500) by design.

## Endpoints

| Method | Path | Body | Answer |
|---|---|---|---|
| `POST` | `/iam/admin/role-offers` | onboarding claims `{name, email, org_did, roles, purposes?}` + optional `configuration` | `201 {status: "offered", id, offer, qr, configuration, title, correlationId}` — the offer link/QR to hand to the user's wallet; `422` invalid claims or untrusted host, `403` org mismatch, `401` no admin token, `500`/`502` config or downstream failure (fail closed) |
| `DELETE` | `/iam/admin/credentials` | `{statusListUri, index}` — the status entry the credential points to | `200 {status: "revoked", id, index, correlationId}`; `502` when the status list service does not confirm |

The `/iam/admin/*` paths are blocked on the public ingress
(`infrastructure/ingress/facis-ingress-iam-admin-block.yaml`: longer-prefix
rule than `/iam` in `facis-ingress.yaml`, plus
`denylist-source-range: "0.0.0.0/0, ::/0"`, so ingress-nginx answers 403 for
every source on that path — no snippet annotation, which current ingress-nginx
does not enable by default); in-cluster callers reach the connector Service
directly and are unaffected.

## Behaviour

- Claims are validated against `schemas/credentials/FapIotAiRoleCredential.schema.json`
  (`additionalProperties: false`): unknown or malformed claims are refused before
  anything is sent. The validation constants in the flow are compared with the
  schema files by `iam-admin-wstack.spec.js`, so they cannot drift.
- `org_did` must equal the `sub` of this tenant's participant credential, read from
  the tenant storage with the same DCQL query `iam.issue` uses: a caller can only
  issue role credentials for its own organisation (the delegation of DEC-1). The
  full delegation proof (a presentation of the participant credential by the
  calling admin) is pending the client validation of DEC-1.
- Each issuance is recorded in the ORCE context (`iamAdminIssuances`: offer id,
  org, roles, correlation id, and the status list entry when the issuer's offer
  answer already carries it) and the issuer's offer id is returned. The status
  list entry itself only exists once the credential is signed at redemption.
- Revocation is sent to the issuer's status list service with its real route,
  `POST {IAM_STATUS_URL}/status/{tenantId}/{listId}/revoke/{index}`
  (`eclipse-xfsc/statuslist-service`, `design/design.go`; the list id is an
  integer), and only after checking that the `statusListUri` host is a trusted
  issuer (`DSP_TRUSTED_ISSUERS`). When issuance records carry status entries
  for that list, the requested index must be one of them (`422
  index_mismatch` otherwise); a status list holds many credentials, so several
  records can share one list and each recorded index stays revocable on its
  own. The matching record is marked revoked on success and the tie is logged
  in the `iam.admin.revoke` event (`issuance`, `statusEntryKnown`).

## Known limits

- `iamAdminIssuances` is in-memory, capped at 100 entries, and lost at an ORCE
  restart; there is no persistent audit store yet.
- The status list entry is usually unknown at offer time (the offer is not the
  signed credential), so the revocation-to-issuance tie is only enforced when
  the issuer's answer carries the status entry; otherwise any entry of a
  trusted host is accepted, still gated by the `DSP_TRUSTED_ISSUERS` host
  check.
- The admin endpoints authenticate with one shared `DSP_ADMIN_TOKEN` (the
  `iam.admin.*` events therefore cannot say which administrator acted); the
  target architecture accepts the guard's token with the `administrator` role
  instead (validation register VR-4).
- Issuance and revocation emit structured events (`iam.admin.issue`,
  `iam.admin.revoke`) with a correlation id, without personal data (name/email are
  never logged, NFR-ICAM-04; FR-IAM-010).
- Revocation takes effect within 5 minutes: the status list is checked at the next
  login and at every DSP request, and tokens live 5 minutes with no offline
  refresh (DEC-6).

## Configuration (env of the ORCE pod)

| Variable | Meaning |
|---|---|
| `DSP_ADMIN_TOKEN` | admin bearer token; empty refuses every call (from PR #31) |
| `IAM_ISSUER_URL` | base of the issuing API; locally the test issuer's `POST /offers` (`infrastructure/wstack/local/issuer/issuer.js`, PR #29) |
| `IAM_STATUS_URL` | base of the issuer's status list service |
| `OCM_STORAGE_URL`, `OCM_TENANT`, `OCM_REGION`, `OCM_COUNTRY`, `OCM_ACCOUNT`, `DSP_PARTICIPANT_VCT`, `DSP_TRUSTED_ISSUERS` | tenant storage, participant credential type and trusted issuers, as in `iam.issue`/`iam.receive` (PR #31) |

## ESB-side contracts still to confirm (deployment set aside for now)

- The production offer-creation API (PCM Cloud issuer `issuerId` / W-Stack
  issuance service); locally the test issuer's HTTP API is the reference.
- `IAM_STATUS_URL` in production (in-cluster service name or the issuer's
  internal endpoint); the revoke route itself is confirmed against the
  statuslist-service design.

## Tests

`services/dsp-connector/orce/tests/flows/iam-admin-wstack.spec.js`
(`cd services/dsp-connector/orce/tests && npm test`) runs the committed
function nodes through `harness/run-node.js`: auth, claims validation, the
schema-drift comparison, the storage DCQL query, the org_did check, the issuer
offer request, the issuance record (including the status entry when the issuer
returns it), the revoke POST against the statuslist-service route (including
untrusted host, non-integer list id and `index_mismatch` refusals), the
revocation-to-issuance tie, the answers and the logged events. One test runs
the flow's real `http request` node against a live `http.createServer` stub on
`127.0.0.1` (same pattern as `dsp-data-trino-harness.spec.js`) and asserts the
stub receives `POST /status/participant/123/revoke/7` with an empty body, that
a 200 comes out as `200 {status:"revoked"}` and a 404 as `502
revocation_failed`.
