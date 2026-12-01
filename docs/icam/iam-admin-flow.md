# Admin issuance and revocation of role credentials (iam.admin)

The FAP admin flow that FR-IAM-005 asks for: issue, re-issue and revoke
`FapIotAiRoleCredential` for the organisation's users. Implemented as the ORCE
flow tab `facis-dsp-iam-admin.json` of the DSP connector (admin bearer
`DSP_ADMIN_TOKEN`). Related validation-register entries: VR-4 (the gap this
closes), DEC-1 (two administrator levels, delegation through the
organisation's participant credential), DEC-6 (revocation = authentication
token, effective within 5 minutes).

## Endpoints

| Method | Path | Body | Answer |
|---|---|---|---|
| `POST` | `/iam/admin/role-offers` | onboarding claims `{name, email, org_did, roles, purposes?}` + optional `configuration` | `201 {status: "offered", offer, qr, configuration, title, correlationId}` — the offer link/QR to hand to the user's wallet; `422` invalid claims, `403` org mismatch, `401` no admin token, `500`/`502` config or downstream failure (fail closed) |
| `DELETE` | `/iam/admin/credentials` | `{statusListUri, index}` — the status entry the credential points to | `200 {status: "revoked", id, index, correlationId}`; `502` when the status list service does not confirm |

## Behaviour

- Claims are validated against `schemas/credentials/FapIotAiRoleCredential.schema.json`
  (`additionalProperties: false`): unknown or malformed claims are refused before
  anything is sent.
- `org_did` must equal the `sub` of this tenant's participant credential, read from
  the tenant storage with the same DCQL query `iam.issue` uses: a caller can only
  issue role credentials for its own organisation (the delegation of DEC-1). The
  full delegation proof (a presentation of the participant credential by the
  calling admin) is pending the client validation of DEC-1.
- Issuance and revocation emit structured events (`iam.admin.issue`,
  `iam.admin.revoke`) with a correlation id, without personal data (name/email are
  never logged, NFR-ICAM-04; FR-IAM-010).
- Revocation takes effect within 5 minutes: the status list is checked at the next
  login and at every DSP request, and tokens live 5 minutes with no offline
  refresh (DEC-6).

## Configuration (env of the ORCE pod)

| Variable | Meaning |
|---|---|
| `DSP_ADMIN_TOKEN` | admin bearer token; empty refuses every call |
| `IAM_ISSUER_URL` | base of the issuing API; locally the test issuer's `POST /offers` (`infrastructure/wstack/local/issuer/issuer.js`) |
| `IAM_STATUS_URL` | base of the issuer's status list service |
| `OCM_STORAGE_URL`, `OCM_TENANT`, `OCM_REGION`, `OCM_COUNTRY`, `OCM_ACCOUNT`, `DSP_PARTICIPANT_VCT` | tenant storage and participant credential type, as in `iam.issue`/`iam.receive` |

## ESB-side contracts still to confirm (deployment set aside for now)

- The production offer-creation API (PCM Cloud issuer `issuerId` / W-Stack
  issuance service); locally the test issuer's HTTP API is the reference.
- The status list **write** contract: the read path
  `/v1/tenants/{t}/status/{id}` is the one the guard's public routes expose
  (`services/guard/local/wstack/public-routes.sh`); the flow forwards the
  revocation as `PUT {IAM_STATUS_URL}/v1/tenants/{OCM_TENANT}/status/{id}` with
  `{index, revoked: true}` and fails closed when `IAM_STATUS_URL` is unset.

## Tests

`services/dsp-connector/orce/tests/flows/iam-admin-wstack.spec.js`
(`cd services/dsp-connector/orce/tests && npm test`) runs the committed
function nodes through `harness/run-node.js`: auth, claims validation, the
storage DCQL query, the org_did check, the issuer offer request, the status PUT,
the answers and the logged events.
