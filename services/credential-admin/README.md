<!-- SPDX-License-Identifier: Apache-2.0 -->
# Organisation credential administration

A web app where an organisation's credential administrators give their people
roles in the FAP IoT & AI, and where those people add their role credential
(`FapIotAiRoleCredential`, SD-JWT VC) to their wallet. They then sign in to the
FAP's web apps with that wallet through the guard.

- **Sign-in:** with the person's account in the FACIS Keycloak realm
  (authorization code with PKCE, confidential client `facis-credential-admin`).
- **Organisation:** a Keycloak group whose attribute `org_did` is the
  organisation's `did:web`. The token carries it (client mapper `org_did`). An
  account in no such group, or in two, can do nothing here.
- **Credential administrator:** the client role `credential_admin`. They see the
  members of their own organisation's group only, and grant each person roles,
  optional purposes and a validity date (at most 366 days). They can't change
  their own roles: another administrator must.
- **Employee:** any other member. They see what was granted to them and click
  **Add to my wallet**. The app asks the issuer for an offer in their own
  session and shows a QR code and links to the configured web wallets. Offers
  are never sent by e-mail or forwarded, because whoever holds an offer can
  redeem it. To tell people their roles are ready, send them the app's address.
- **Revocation:** the app follows each offer until the wallet redeems it, and
  keeps the status list entry of the issued credential. It revokes that entry
  through the W-Stack status list service when:
  - an administrator revokes one credential;
  - an administrator changes or withdraws the grant;
  - the grant expires;
  - an offer of a former grant is redeemed after the change.

  The guard checks the status list at every login, so a revoked credential stops
  working within 5 minutes.
- **History:** every grant, offer, issuance and revocation is recorded with who
  did it, both in the app's history and as a JSON log line
  (`credential-admin.<action>`). Offers, credentials and tokens are never
  recorded.

The claims of the credential are `name`, `email` (verified in Keycloak),
`org_did`, `roles` and, when granted, `purposes`, as the schema allows
(`schemas/credentials/FapIotAiRoleCredential.schema.json`). The holder's key
comes from the wallet.

## How it fits

```
browser ── OIDC ──> Keycloak (realm facis)       sign-in, organisation, administrator role
   │                    ^
   │                    └── admin API (service account): members of the organisation's group
   v
credential-admin ── Bearer ──> W-Stack issuing plugin   POST /offers, GET /offers/<id>
   │                              (infrastructure/wstack/local/issuer, with API_TOKEN)
   └──────────────────────────> status list service    POST /status/<tenant>/<list>/revoke/<index>
wallet <── OID4VCI ── W-Stack (issuance service, signer, status list)
```

The issuing plugin is the local W-Stack's test issuer. With `API_TOKEN` set, it
makes offers only for callers holding that token, and reports the status list
entry of each issued credential (#40). An issuing
plugin for a shared W-Stack would offer the same two calls.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `PUBLIC_URL` | required | The app's address as browsers see it; `<PUBLIC_URL>/callback` is the redirect URI |
| `OIDC_ISSUER` | required | The realm, e.g. `https://identity.example/realms/facis` |
| `OIDC_CLIENT_ID` | `facis-credential-admin` | The client |
| `OIDC_CLIENT_SECRET_FILE` | required | File holding the client secret (also used by the service account) |
| `KEYCLOAK_URL`, `KEYCLOAK_REALM` | required, `facis` | Keycloak's base URL for the admin API, and the realm |
| `ORG_CLAIM`, `ORG_ATTRIBUTE` | `org_did` | Token claim and group attribute carrying the organisation's DID |
| `ADMIN_ROLE`, `ADMIN_ROLES_CLAIM` | `credential_admin`, `resource_access.<client>.roles` | The administrator role and where the token carries it |
| `ISSUER_URL`, `ISSUER_TOKEN_FILE` | required | The issuing plugin's offer API and the file holding its token |
| `ISSUER_ORIGIN` | required | `https://<tenant host>`: status list entries must be on this host, at `/api/status/<list>` |
| `STATUS_URL`, `STATUS_TENANT` | required | The status list service, and the W-Stack tenant |
| `DATA_FILE` | `/data/credential-admin.json` | Grants and history (one JSON file, written atomically) |
| `WEB_WALLETS` | `[]` | JSON list of `{name, url}`; `url` contains `{offer}`, e.g. `http://localhost:7106/?link={offer}` |
| `PORT` | `8080` | Listening port |

Sessions are held in memory (30 minutes idle, 8 hours at most), so a restart
signs everyone out. One replica only: the records are a file.

## Run it locally

See [docs/qa-manual-test.md](docs/qa-manual-test.md): Keycloak setup
(`keycloak/setup.sh`), the test issuer with its API token, `local/run.sh`, and
the test cases.

## Deploy it

With the Helm chart in [helm/facis-credential-admin](helm/facis-credential-admin/README.md).
It runs the stock `node` image with the app's code mounted from a ConfigMap,
so there is no image of its own to build.

## Tests

```bash
cd services/credential-admin && npm test
```

They cover:
- the rules (organisation and administrator from the token, grant validation, claims kept to the schema, status entries only on the issuer's own host);
- the service with stand-ins for Keycloak, the issuer and the status list (grant, pick up, revoke on change, withdrawal, expiry, failed revocation and its retry, late redemption, people who left the organisation, history per organisation, offer limit);
- the ID token checks with real signatures;
- the HTTP layer (sessions, CSRF and origin check, sign-out).

## Not yet done

- **Each person belongs to one organisation.** A person in two organisation
  groups gets both DIDs in the token (the `org_did` mapper is multivalued and
  aggregates the groups' attributes) and is refused. Organisation groups are
  top-level groups; members are listed from the group itself, not its
  subgroups, up to 1000.
- **`org_did` is an unmanaged user attribute.** With Keycloak's default user
  profile a user cannot set it, and a user attribute does not override the
  group's. A realm that enables unmanaged attributes for users must not let
  them edit `org_did`.
- **People who leave an organisation.** Their pick-up is refused at once (the
  membership is checked again, not taken from the session). Their grant stays
  listed for the administrators, marked as having left, until it is withdrawn,
  which revokes their credentials. Leaving Keycloak's group revokes nothing by
  itself: until an administrator withdraws the grant, their credentials stay
  valid and an offer made before they left can still be redeemed (it is then
  revoked at the withdrawal).
- **The issuing plugin keeps offers in memory.** If it restarts before the app
  has seen a redemption, the app reads 404 and shows the offer as expired, even
  for an offer redeemed seconds before; that credential can then only be
  revoked at the issuer by hand. An offer the issuer cannot be asked about is
  followed for two hours.
- **Credential expiry.** The credential carries no expiry of its own. Expiry
  happens through revocation when the grant expires (sweep every 5 minutes),
  and the verifiers' status list caching adds to that delay. A revocation that
  fails is tried again at each sweep.
- **One client for both uses.** The app's client signs people in and, as a
  service account with realm-wide `view-users`, lists the members: one client
  secret serves both.
