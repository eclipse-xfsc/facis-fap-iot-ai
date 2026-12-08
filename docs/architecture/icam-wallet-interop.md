# ICAM integration: wallet interoperability run

This document records which wallets can receive a FAP role credential from the
OCM W-Stack and present it to log in through the guard, on which baseline, and
with what result. It informs the choice of wallet for demonstrations and
requirement FR-IAM-007 (onboarding to PCM Cloud, with wallet sync to the
smartphone wallet for role credentials).

**Status (2026-12-04):**

- A third-party **web wallet, walt.id 1.3.0**, receives the role credential and
  logs in, on a local W-Stack built from this repository's `main`. It does so
  **only because the local test issuer corrects what the W-Stack release
  sends** (see [What the result depends on](#what-the-result-depends-on)).
- **PCM Cloud was not tested**: its next release is still being built upstream
  (see [PCM Cloud](#pcm-cloud)).
- **FR-IAM-007 is not demonstrated**: it needs PCM Cloud and its smartphone
  wallet (see [Smartphone](#smartphone-fr-iam-007)).

## Question and scope

The guard's own end-to-end check uses a test wallet that the repository ships
(`services/guard/local/test-wallet.js`). It proves the flows, but it skips
checks that real wallets make. This run asks whether a wallet built by
someone else, following OpenID4VCI 1.0 and OpenID4VP 1.0 strictly, works with
the W-Stack and the guard:

| Flow | What the wallet does | Standards |
|---|---|---|
| **Receive** | Scans an offer, reads the issuer metadata, gets a token with the pre-authorized code, proves possession of its key, receives an SD-JWT VC role credential | OpenID4VCI 1.0, SD-JWT VC, RFC 8414 |
| **Present** | Opens the guard's `openid4vp://` request, fetches and checks the signed request object, matches the DCQL query, posts the presentation; the guard logs the person in | OpenID4VP 1.0 with DCQL, RFC 9101 |

The credential is the platform's role credential: type
`FapIotAiRoleCredential` in the SD-JWT VC format (`dc+sd-jwt`), claims
`org_did`, `roles`, `name`, `email`, `purposes`
([schema](../../schemas/credentials/FapIotAiRoleCredential.schema.json)). The
guard's login asks for `org_did` and `roles` only.

## Result

| Wallet | Kind | Receive | Present (login) | Baseline | Evidence |
|---|---|---|---|---|---|
| Test wallet (`services/guard/local/test-wallet.js`) | Script, this repository | **Pass** | **Pass** | `main` | Guard level-2 check: 14 passed, 0 failed, 3 skipped (2026-12-03 and 2026-12-04) |
| **walt.id 1.3.0** (Wallet API2 and its web wallet) | Third-party web wallet | **Pass** | **Pass** | `main`, with the test issuer's corrections | [Run on `main`](#run-on-main-2026-12-03) |
| walt.id (1.2.1, then 1.3.0) | Third-party web wallet | **Fail** | **Fail** | The pinned W-Stack release without corrections | [Without the corrections](#without-the-corrections) |
| PCM Cloud | XFSC web wallet | Not tested | Not tested | — | Not released; [PCM Cloud](#pcm-cloud) |
| Any smartphone wallet | Mobile | Not covered | Not covered | — | [Smartphone](#smartphone-fr-iam-007) |

The test issuer's corrections are local-test workarounds, not something a
deployment can rely on.

## Setup

| Component | Version | Source |
|---|---|---|
| OCM W-Stack | `eclipse-xfsc/deployment` at `55e28aa`; its charts deploy the images by tag, the lock records their digests | [`infrastructure/wstack/wstack-images.lock.tsv`](../../infrastructure/wstack/wstack-images.lock.tsv) |
| Credential verifier, SD-JWT service | `credential-verification-service` 1.3.17-alpha (`sha256:f964fdbd…`), `sd-jwt-service` 1.2.14 (`sha256:8db60ee5…`), by digest | Chosen by the operator for the guard's level-2 setup (`services/guard/local/wstack/wstack-local-fixes.sh` installs the images named in `VERIFIER_IMAGE` and `SDJWT_IMAGE`); the guard's README asks for 1.3.17-alpha or later. They replace the pinned 1.3.7-alpha and 1.2.13, which can't complete an SD-JWT login |
| Test issuer | `infrastructure/wstack/local/issuer` | Issues the role credential and carries the corrections |
| Guard | `services/guard/local` level 2 (Hydra v26.2.0, login on ORCE 2.0.12, OPA 1.22.0) | [`services/guard/local/README.md`](../../services/guard/local/README.md), Part B |
| walt.id | `waltid/wallet-api2:1.3.0` (`sha256:81bd46bd…`), `waltid/wallet-demo-compose-web:1.3.0` (`sha256:8be73ede…`) | [`infrastructure/wstack/local/walt-id/compose.yaml`](../../infrastructure/wstack/local/walt-id/compose.yaml) |
| Machine | Two kind clusters on one Mac (Apple silicon), tenant `did:web:connector.<node address>.sslip.io` with a local CA | [`infrastructure/wstack/local/README.md`](../../infrastructure/wstack/local/README.md) |

"`main`" in this document is `3ec626c` plus the W-Stack network policies of
PR #35, which don't change the flows. This is a dated record: `main` has moved
since (PR #31 and PR #35 were merged on 2026-12-08), and the run is to be
repeated on a later `main` (see [Recommendation](#recommendation)). Deviations
of this run: four W-Stack
images ran as amd64 under emulation (Apple silicon, as the local README
describes), and the tenant registration job was named by hand
(`TENANT_CRONJOB=connector-tenant-xfsc-tenant-gateway-registration`): the
default name in `infrastructure/wstack/local/lib.sh` doesn't match the one the
tenant chart creates, so without it `up.sh` and `resume.sh` fail their final
verification. That default is a defect of the local scripts, to be fixed
there; the workaround is then no longer needed.

To repeat the run: bring up the W-Stack and the guard's level 2, then follow
"Show it: issue, receive, log in" in
[`infrastructure/wstack/local/README.md`](../../infrastructure/wstack/local/README.md#show-it-issue-receive-log-in).

## Run on `main` (2026-12-03)

**Receive.** walt.id resolved the offer (`credential_issuer`
`https://connector.<zone>`, configuration `DataAnalystRoleCredential`, grant
pre-authorized code, no transaction code), got a token, proved possession of
a P-256 key and stored the credential:

- format `dc+sd-jwt`, header `typ dc+sd-jwt`, `alg ES256`, `kid did:web:connector.<zone>#eckey`;
- issuer `did:web:connector.<zone>`, `vct https://connector.<zone>/api/schema/FapIotAiRoleCredential`;
- `roles ["data_analyst"]`, `org_did did:web:connector.<zone>`;
- bound to the wallet's key (`cnf.jwk`, EC P-256), with a status list entry.

**Present.** The guard's login page offered the request as
`openid4vp://?client_id=decentralized_identifier:did:web:connector.<zone>&request_uri=…`.
walt.id fetched the request object (`application/oauth-authz-req+jwt`, signed
ES256 with the tenant's DID key, `aud https://self-issued.me/v2`,
`response_mode direct_post`, `client_metadata.vp_formats_supported` for
`dc+sd-jwt` with ES256, a DCQL query for one `FapIotAiRoleCredential` with
`org_did` and `roles`), matched it, and posted the presentation
(`transmission_success: true`). The guard accepted the login
(`guard.login.accepted`, client `facis-ai-insight-ui`, `org_did
did:web:connector.<zone>`) and redirected to the AI Insight UI with an
authorization code.

Both flows were driven through walt.id's API, which its web wallet calls, on
2026-12-03 and again on 2026-12-04 after the W-Stack had restarted, with the
same results. The
same steps were also done by hand in the browser (issuing page → walt.id web
wallet → AI Insight UI → guard login page → "Open walt.id" → accept) and
ended logged in to the AI Insight UI; no recording was kept.

Seen along the way:

- One of six receives failed once (the test issuer could not reach the signer,
  the issuance service timed out after 10 s, walt.id answered 502). It did not
  happen again in five retries.
- walt.id shows "Could not verify" under the credential's status (finding 2).
  The guard checks the status list itself; the login is not affected.

## Without the corrections

Run on 2026-11-29 and 2026-11-30 against the same pinned W-Stack, before the
test issuer existed, first with walt.id 1.2.1, then 1.3.0. The verifier's
request object was fetched again on 2026-12-03 from its newest image
(1.3.17-alpha), without a wallet, and is unchanged. Each line is where a
strict wallet stops:

| Step | What the W-Stack sends | Rule | Upstream fix proposed |
|---|---|---|---|
| Issuer metadata | The demo issuing plugin's `ldp_vc` type declares the binding method `did` and the signing value `ES256` | OpenID4VCI 1.0 §12.2.4 (`did:<method>`), Appendix A | [oid4-vci-issuer-dummycontentsigner#21](https://github.com/eclipse-xfsc/oid4-vci-issuer-dummycontentsigner/pull/21) |
| Issuer routes | The tenant's route list is under a key the tenant chart doesn't read, so `/api/nonce`, `/api/credential` and `/.well-known/oauth-authorization-server` are not routed | Configuration | [deployment#18](https://github.com/eclipse-xfsc/deployment/pull/18) |
| Token | `authorization_details` without `credential_identifiers` | OpenID4VCI 1.0: REQUIRED | [oid4-vci-authorization-bridge#27](https://github.com/eclipse-xfsc/oid4-vci-authorization-bridge/pull/27) |
| Request object | Served as `application/jwt`; no `aud`; no `client_metadata` | `aud` and `client_metadata`: OpenID4VP 1.0 §5.8, §5.9.3, §5.1. Media type: RFC 9101 registers `application/oauth-authz-req+jwt` and tolerates `application/jwt`; OpenID4VP requires the former only for `request_uri_method=post`, but walt.id refuses the latter | [oid4-vci-credential-verification-service#13](https://github.com/eclipse-xfsc/oid4-vci-credential-verification-service/pull/13) (closed, see below) |
| Status list token | `iss` is the list's URL, not the DID that signs it | Token Status List: interop, not a MUST | [statuslist-service#17](https://github.com/eclipse-xfsc/statuslist-service/pull/17) |

On 2026-11-30 walt.id received the credential and logged in with these five
changes applied locally (four as patched images, the routes as a tenant
upgrade with corrected values), **plus three more**:

- a local-only variant of the demo plugin that leaves out the `ldp_vc`
  signing values: walt.id can't read any `ldp_vc` signing value, even with
  #21 (finding 4);
- the RFC 8414 path `/.well-known/oauth-authorization-server` routed on the
  local 443 ingress;
- walt.id 1.3.0, which no longer requires `response_types_supported`.

So the five upstream changes are needed, but on their own they would not make
walt.id work while the W-Stack publishes the demo `ldp_vc` type. The guard's
level-2 check still passed with all of it (14/0/3).

## What the result depends on

| Local change on `main` | Covers | Upstream state (2026-12-03) |
|---|---|---|
| Test issuer: leaves out types with an invalid binding method and the `ldp_vc` type; removes `credential_definition` from SD-JWT types | dummycontentsigner#21, and walt.id's `ldp_vc` limitation | #21 open |
| Test issuer: adds `response_types_supported` and removes `authorization_details_types_supported` from the authorization server metadata | Wallets before walt.id 1.3.0 | — |
| Test issuer: removes `authorization_details` from the token answer when it has no `credential_identifiers` | authorization-bridge#27 | Open |
| Test issuer: completes the request object (`aud`, `client_metadata`), serves it as `application/oauth-authz-req+jwt` and has the signer sign it again with the tenant's key | credential-verification-service#13 | **Closed** on 2026-12-03, when the maintainer merged and deleted its target branch (`oid4vp`); the verifier's `main` still serves the request object without them |
| Guard level 2: `public-routes.sh` adds the missing tenant routes (nonce, credential, status lists, issuer and authorization server metadata) | deployment#18 | Open. The maintainer's `pcm-cloud` branch renames the keys, but its issuer list still has no `/api/nonce`, `/api/credential`, `/api/schema` or `/.well-known/oauth-authorization-server`, and `/api/status` is still exact-match |
| Guard level 2: verifier 1.3.17-alpha and SD-JWT service 1.2.14 instead of the pinned 1.3.7-alpha and 1.2.13 | SD-JWT presentation matching and key binding | Newer releases, not in the pinned `deployment` commit |

The maintainer's current work on `deployment` (the `pcm-cloud` branch, with
PCM Cloud) is expected to address these issues; no version or date is known.
That branch still pins the same verifier (1.3.17-alpha) and a demo plugin
without #21's change (2.4.4). Until a release fixes them, a deployment of the
pinned release works with a strict wallet only with equivalent corrections in
front of it.

Also seen on the W-Stack, not caused by the wallet: the well-known service
(1.5.2, the newest) can't read an issuer that has no stored credential types,
and then can't update it either, so the issuer stays broken (empty offers,
issuer metadata 500). Locally the test issuer's own registrations hide it.
Reported as
[oid4-vci-vp-well-known-service#15](https://github.com/eclipse-xfsc/oid4-vci-vp-well-known-service/issues/15).

## Findings

1. **No selective disclosure.** The role credential carries `name`, `email`,
   `org_did`, `roles` and `purposes` as plain claims (no `_sd` digests), so
   the wallet always shows and shares all of them, although the login asks for
   two. This repository's credential design says `name` and `email` are
   selectively disclosable once SD-JWT is generated
   ([`schemas/credentials/README.md`](../../schemas/credentials/README.md)).
   It concerns the local test issuer, the W-Stack's demo plugin (seen on
   2026-11-29) and anything that issues role credentials for the platform: the
   FAP issuing plugin and the administrators' issuance. At the time of the run
   two documents predated the SD-JWT login: the schemas README listed SD-JWT
   as "designed, not generated", and
   [`icam-target-architecture.md`](icam-target-architecture.md) §7 said the
   format today was `jwt_vc_json`, while the local setup issued and verified
   `dc+sd-jwt`. PR #31, merged on 2026-12-08, aligned both.
2. **"Could not verify" in walt.id.** walt.id looks up the status list
   token's key from its `iss`, which is the list's URL (statuslist-service#17).
   The guard reads the status list itself, so revocation is still enforced at
   login.
3. **Status list bit order** (from reading `statuslist-service` 1.5.0, not
   reproduced with a wallet): the service stores and serves revocation bits
   most-significant-bit first; the Token Status List format reads them
   least-significant-bit first. A standard reader such as walt.id would see a
   revoked credential as valid. The guard reads the W-Stack's own order and is
   not affected. It matters for any revocation demo shown in a third-party
   wallet. Upstream: the order comes from
   [statuslist-service#13](https://github.com/eclipse-xfsc/statuslist-service/issues/13),
   and the open discussion
   [statuslist-service#15](https://github.com/eclipse-xfsc/statuslist-service/issues/15#issuecomment-7523635877)
   on W3C or IETF conformance covers it.
4. **walt.id itself:** its JSON reader turns every signing value into a JOSE
   name while its validation requires Linked Data suite names for `ldp_vc`, so
   it can't read an issuer that lists `ldp_vc` signing values at all; on
   `main` the test issuer no longer publishes that type. An account that
   already holds credentials sometimes fails later receives with an empty 502;
   a new account works (seen on 2026-11-30, not investigated).

## PCM Cloud

PCM Cloud is the XFSC personal wallet. It was not tested, for two reasons:

- **It is not released.** The pinned `deployment` commit (`55e28aa`) has no
  PCM Cloud ApplicationSet, and its account service image is a 2024 build. The
  next release is being built on `deployment`'s `pcm-cloud` branch (head
  `2b8ac8f`, 2026-12-02): account service `1.0.8-alpha` (2026-12-01), web UI
  `1.0.21-alpha`, configuration service `1.0.4`, its own Keycloak.
- **Its wallet back end is the W-Stack itself.** On that branch, PCM Cloud's
  routes send credentials to the W-Stack's storage service, offers to its
  credential retrieval service and presentations to the credential
  verification service's holder side, which handles DCQL. The account
  service only keeps accounts, settings and history, so it does not need to
  handle DCQL itself. Whether PCM Cloud interoperates depends on the W-Stack's
  holder services, which this run did not exercise.

**Next:** run the same two flows with PCM Cloud once its release is out, as a
new row of the result table.

## Smartphone (FR-IAM-007)

**Not covered.** FR-IAM-007 asks for onboarding to PCM Cloud with wallet sync
to the smartphone wallet for role credentials, so only PCM Cloud and its
smartphone wallet can demonstrate it.

A phone wallet of another vendor would still answer a narrower question:
whether the W-Stack works with a mobile wallet at all. It needs every endpoint
on the tenant's host over the internet with a publicly trusted certificate:
the issuer metadata, token, nonce and credential endpoints, the tenant's
`did:web` document, the status lists, and the verifier's request and response
URIs. The local W-Stack has a private address and a local CA, and the
tenant's DID is built from its host name, so that test needs a public host
name first.

**Next:** with PCM Cloud's release, on an environment with a public domain.

## Recommendation

- Use **walt.id 1.3.0** as the conformant web wallet for the credential flow
  demonstrations, against a W-Stack with the corrections above, until a W-Stack
  release includes the fixes and PCM Cloud is released.
- **Re-run this test** on that release, with PCM Cloud and its smartphone
  wallet.
- FR-IAM-007 stays not demonstrated until that run.

## Change log

- **2026-12-03:** first version: walt.id on `main`; PCM Cloud and smartphone
  not covered.
- **2026-12-04:** both flows and the guard's level-2 check run again after a
  W-Stack restart, same results.
- **2026-12-08:** review: the verifier row says who chooses the images; links
  to the upstream reports of the well-known and status list findings; dated
  against the merges of PR #31 and PR #35.
