<!-- SPDX-License-Identifier: Apache-2.0 -->
# ICAM integration: wallet interoperability run

This document records which wallets can receive a FAP role credential from the
OCM W-Stack and present it to log in through the guard, on which baseline, and
with what result. It informs the choice of wallet for demonstrations and
requirement FR-IAM-007 (onboarding to PCM Cloud, with wallet sync to the
smartphone wallet for role credentials).

**Status (2026-12-11):**

- A third-party **web wallet, walt.id 1.3.0**, receives the role credential and
  logs in, on a local W-Stack built from this repository's `main`. It does so
  **only because the local test issuer corrects what the W-Stack release
  sends** (see [What the result depends on](#what-the-result-depends-on)).
- **PCM Cloud** (merged into `deployment`'s `main` on 2026-12-07, no release tag
  yet) receives the role credential and logs in through the guard, on a public
  test host, **with three workarounds on the cluster** and an issuer that sends
  selective disclosures (see [PCM Cloud](#pcm-cloud)).
- A **native phone wallet, Paradym on an iPhone**, receives the role
  credential and logs in through the guard on the same test host, with
  nothing added for Paradym: it ran with the test host's workarounds (see
  [Smartphone](#smartphone-fr-iam-007)).
- The **XFSC PCM mobile app** (`eclipse-xfsc/mobile-wallet`) can't receive the
  role credential: its wallet library doesn't support `dc+sd-jwt` (see
  [XFSC PCM mobile app](#xfsc-pcm-mobile-app-2026-12-10)).
- **FR-IAM-007 is not demonstrated**: no tested phone wallet syncs with PCM
  Cloud (see [Smartphone](#smartphone-fr-iam-007)).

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
| PCM Cloud (account service 1.0.19-alpha, web UI 1.0.31-alpha) | XFSC web wallet | **Pass** | **Pass** | `deployment` `main` at `c196d05` on a public test host, with three workarounds and an issuer that sends disclosures | [PCM Cloud](#pcm-cloud) |
| PCM Cloud, with the W-Stack's demo issuing plugin and its developer credential | XFSC web wallet | **Pass** | **Fail** from the web UI (pass through its API) | Same | [PCM Cloud](#pcm-cloud), finding 3 |
| Paradym (iOS, version not recorded) | Third-party phone wallet | **Pass** | **Pass** | Same test host and its workarounds, nothing added for Paradym | [Smartphone](#smartphone-fr-iam-007) |
| XFSC PCM mobile app (`main`, app 1.0.1; branch `oid4vc`, app 2.0.1) | XFSC phone wallet | **Fail** | Not reached | Same test host | [XFSC PCM mobile app](#xfsc-pcm-mobile-app-2026-12-10) |

The test issuer's corrections and the test host's workarounds are test
measures, not something a deployment can rely on.

## Setup (walt.id run)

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
| Issuer routes | The tenant's route list is under a key the tenant chart doesn't read, so `/api/nonce`, `/api/credential` and `/.well-known/oauth-authorization-server` are not routed | Configuration | [deployment#18](https://github.com/eclipse-xfsc/deployment/pull/18), closed on 2026-12-14, superseded on `deployment`'s `main` by `9867a07` (see [What the result depends on](#what-the-result-depends-on)) |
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
| Guard level 2: `public-routes.sh` adds the missing tenant routes (nonce, credential, status lists, issuer and authorization server metadata) | deployment#18 | Superseded on `deployment`'s `main`. `c196d05` (2026-12-07) reads the route list from `ocm_issuer`, the key #18 renames it to, but its issuer list still has no `/api/nonce`, `/api/schema` or `/.well-known/oauth-authorization-server`, and `/api/status` is still exact-match. `9867a07` (2026-12-11) adds them, rewrites the credential route to `/v1/tenants/{tenant}/credential` and makes `/api/status` a prefix match. #18 was closed on 2026-12-14 |
| Guard level 2: verifier 1.3.17-alpha and SD-JWT service 1.2.14 instead of the pinned 1.3.7-alpha and 1.2.13 | SD-JWT presentation matching and key binding | Newer releases, not in the pinned `deployment` commit |

The maintainer's work on `deployment`, with PCM Cloud, was merged into
`deployment`'s `main` on 2026-12-07 (`c196d05`, no release tag yet). At
`c196d05` the verifier is 1.4.0 and the demo plugin is chart 2.4.4, image
2.4.3, without #21's change; the issuer routes and the request object's media
type were still open. `main` added the issuer routes on 2026-12-11
(`9867a07`), which supersedes deployment#18; not run yet. The media type is
still open (see [PCM Cloud](#pcm-cloud), findings 1 and 2). Until a release
fixes them, a deployment of the pinned release works with a strict wallet
only with equivalent corrections in front of it.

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
   `dc+sd-jwt`. PR #31, merged on 2026-12-08, aligned both. The fix is on the
   issuer's side: the PCM Cloud run on 2026-12-09 shows the role credential
   with its claims selectively disclosable once the test issuer passes a
   disclosure frame to the signer (see [PCM Cloud result](#pcm-cloud-result)).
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

PCM Cloud is the XFSC personal wallet. Its wallet back end is the W-Stack
itself: PCM Cloud's routes send credentials to the W-Stack's storage service,
offers to its credential retrieval service and presentations to the credential
verification service's holder side, which handles DCQL. The account service
only keeps accounts, settings and history.

The pinned `deployment` commit (`55e28aa`) has no PCM Cloud ApplicationSet.
PCM Cloud was merged into `deployment`'s `main` on 2026-12-07 (`c196d05`, no
release tag yet) and run from there on 2026-12-08 and 2026-12-09.

### Setup (2026-12-08)

| Component | Version |
|---|---|
| OCM W-Stack and PCM Cloud | `eclipse-xfsc/deployment` `main` at `c196d05` (2026-12-07, merge of the `pcm-cloud` branch), with its own bootstrap steps; observability left out |
| W-Stack services | credential verification 1.4.0, credential retrieval 1.2.0, storage 1.4.0, issuance 1.9.2, pre-authorization bridge 2.5.7, demo issuing plugin (dummy content signer) chart 2.4.4, image 2.4.3, well-known 1.5.2, status list 1.5.0, signer 2.3.9 |
| PCM Cloud | account service 1.0.19-alpha, web UI 1.0.31-alpha |
| Test host | A single-node kind cluster with public host names and publicly trusted certificates; W-Stack tenant `facis` and PCM Cloud tenant `demo-tenant` |

The runs drove the wallet through its API and its web UI.

### PCM Cloud result

- **Receive works.** The demo plugin's own credential type (its developer
  credential, not the platform's role credential) is stored as `dc+sd-jwt`,
  ES256, bound to the holder's key, with a status list entry.
- **Present works through the wallet's API**, with the verifier reporting
  `presentation-received`, but only with three workarounds on the cluster:
  the tenant's issuer routes fixed (finding 1), the request object's media
  type relabelled at the gateway (finding 2), and a verifier profile created
  by hand (finding 4).
- **Presenting from the web UI fails** with the demo plugin's credentials
  (finding 3).
- **Ownership holds:** a second user gets 404 on another user's
  presentation request (list, open, approve), also with forged identity
  headers, which the gateway overwrites; without a token the answer is 401.
- **With an issuer that sends disclosures** (2026-12-09): a version of the
  local test issuer that passes a disclosure frame to the signer
  (`disclosureFrame`, one line, on the test host only, not in this
  repository) issues the role credential with its five claims selectively
  disclosable. The web UI then presents it, and the verifier receives only
  the claims the query asks for.
- **Login through the guard** (2026-12-09): with the guard deployed on the test
  host from this repository's chart, and the AI Insight UI's build served on its
  own (on its mock data; the login is real), a person presents that credential
  from the PCM Cloud web wallet and logs in to the AI Insight UI. Checked
  headless (access token from the guard, audience `facis-ai-insight`, roles
  `["data_analyst"]`) and in a browser. On the test host the guard's query also
  asks for `name`, so the UI can show who logged in; this repository's
  `verifier-profile.sh` asks for `org_did` and `roles` only. The role policy
  refused a Data engineer credential for the AI Insight UI, as intended.

### PCM Cloud findings

1. **Issuer routes.** At `c196d05`, the tenant values the bootstrap installs
   replace the chart's issuer route list and leave out `/api/nonce`,
   `/.well-known/oauth-authorization-server` and `/api/schema` (the credential's
   `vct` URL answers 404). In both lists the credential route is rewritten to a
   path the issuance service doesn't serve, and `/api/status` is an exact match,
   so the credential's own status URL answers 404. Same gap as deployment#18.
   `deployment`'s `main` added these routes on 2026-12-11 (`9867a07`), covering
   the workaround's routes and adding `/api/schema`, which supersedes #18; not
   run yet.
2. **Request object media type.** The verifier serves the request object as
   `application/jwt`; PCM Cloud's holder side, like strict wallets, requires
   `application/oauth-authz-req+jwt` (RFC 9101, OpenID4VP 1.0). It was fixed
   in credential-verification-service#13, which was closed unmerged on
   2026-12-03 (see [What the result depends on](#what-the-result-depends-on));
   not in 1.4.0 or 1.4.1 (the same commit), which `deployment`'s `main` pins
   since 2026-12-13.
3. **The web UI can't present the demo plugin's SD-JWTs.** The demo plugin never
   sends a disclosure frame, so its SD-JWTs carry every claim in plain (0
   disclosures). The web UI always sends the requested claims as disclosures
   (and refuses to send an empty list), and the SD-JWT service refuses a
   presentation frame for a credential that has no disclosures. A failed share
   also leaves the request no longer pending, so it can't be retried. With
   disclosures (2026-12-09) the same UI payload works, so the cause is the
   issuer. Same root as [finding 1](#findings) of the walt.id run.
4. **No verifier profile.** Nothing in the deployment creates one, and the
   verifier has no fallback. The deployment also doesn't set the profile
   admin authentication the verifier's documentation asks for.
5. **Demo plugin restart.** The demo plugin crashed once during the run and
   lost its in-memory tenant registry until the next registration job.

**Next:** re-run on `deployment`'s `main` without the route workaround
(finding 1), and without the other two workarounds once a release covers
findings 2 and 4.

## XFSC PCM mobile app (2026-12-10)

The XFSC PCM mobile app (`eclipse-xfsc/mobile-wallet`) was tried on an iPhone
against the same test host. There is no ready-made build, so both branches
were built locally; each needed small fixes to run on iOS 27. The app
versions are the ones its settings screen shows (version and build).

| Branch | App version | Result |
|---|---|---|
| `main` (last change 2025-10-12) | 1.0.1 | The scan opens the offer, but Accept always fails ("credential could not be received"): a defect in the app's accept code. No OpenID4VP |
| `oid4vc` (last change 2025-10-21) | 2.0.1 | The accept code is fixed and OpenID4VP is added. After a navigation defect was patched locally, the offer screen fails and shows the untranslated message key `CredentialOffer.CredentialNotAvailable` |

The cause on `oid4vc` is the wallet library the app uses, Credo 0.5.17: run
on a Mac against the same issuer, its offer resolution refuses the offer with
"Unsupported credential format dc+sd-jwt". It only knows the older name
`vc+sd-jwt`, and the W-Stack follows OpenID4VCI 1.0 with `dc+sd-jwt`.

Neither branch has PCM Cloud sync code.

The options are to wait for an app release that supports `dc+sd-jwt`, or to
offer `vc+sd-jwt` variants of the role credential for this wallet, which
would deviate from OpenID4VCI 1.0.

## Smartphone (FR-IAM-007)

**Not demonstrated.** FR-IAM-007 asks for onboarding to PCM Cloud with wallet
sync to the smartphone wallet for role credentials, so only PCM Cloud and a
phone wallet linked to it can demonstrate it. Neither phone wallet tested
here is linked to PCM Cloud.

A phone wallet of another vendor answers a narrower question: whether the
W-Stack works with a mobile wallet at all. It needs every endpoint on the
tenant's host over the internet with a publicly trusted certificate: the
issuer metadata, token, nonce and credential endpoints, the tenant's `did:web`
document, the status lists, and the verifier's request and response URIs. The
local W-Stack has a private address and a local CA, so this ran on the public
test host of the [PCM Cloud](#pcm-cloud) run.

### Paradym (2026-12-09)

The Paradym wallet (Animo Solutions, App Store; version not recorded) on an
iPhone, against the same test host, with nothing added for Paradym: the test
host kept the workarounds and the test issuer of the [PCM Cloud](#pcm-cloud)
run, so this doesn't show that Paradym works with a W-Stack release without
them.
Cross-device: QR codes on a laptop, scanned with the phone.

| Flow | Result |
|---|---|
| Receive | An Administrator role credential from the test issuer's offer page: offer created 16:37:57 UTC, issued 16:38:11 UTC, bound to the wallet's own key |
| Present (login) | The guard's login QR code scanned and shared: `guard.login.started` 16:39:06 UTC, `guard.login.accepted` 16:39:57 UTC for `facis-ai-insight-ui`; logged in to the AI Insight UI |

Both passed first time. The XFSC PCM mobile app could not receive the
credential (see [XFSC PCM mobile app](#xfsc-pcm-mobile-app-2026-12-10)).

**Next:** a phone wallet with PCM Cloud sync, once one is available.

## Recommendation

- For web wallet demonstrations, **PCM Cloud** (the XFSC wallet) and
  **walt.id 1.3.0** both work, each only with the corrections and workarounds
  above, until a W-Stack release includes the fixes.
- For a phone, **Paradym** works with nothing added for it, but only on the
  test host with the same workarounds, until a W-Stack release includes the
  fixes.
- **Re-run this test** on that release, and with a phone wallet that syncs
  with PCM Cloud once one exists.
- FR-IAM-007 stays not demonstrated until that run.

## Change log

- **2026-12-03:** first version: walt.id on `main`; PCM Cloud and smartphone
  not covered.
- **2026-12-04:** both flows and the guard's level-2 check run again after a
  W-Stack restart, same results.
- **2026-12-08:** review: the verifier row says who chooses the images; links
  to the upstream reports of the well-known and status list findings; dated
  against the merges of PR #31 and PR #35.
- **2026-12-11:** PCM Cloud run (2026-12-08 and 2026-12-09), Paradym on an
  iPhone (2026-12-09) and the XFSC PCM mobile app (2026-12-10) added.
- **2026-12-14:** review: Paradym's result is stated with the test host's
  workarounds; the verifier and demo plugin versions are given for
  `deployment` at `c196d05` instead of the deleted branch; `9867a07` noted as
  superseding deployment#18 (closed); the verifier's media type finding covers 1.4.1;
  finding 1 points to the disclosure fix.
