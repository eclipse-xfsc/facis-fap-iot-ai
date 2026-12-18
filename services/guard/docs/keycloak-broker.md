<!-- SPDX-License-Identifier: Apache-2.0 -->
# Keycloak as token issuer, with the guard as its wallet login

The web applications can get their tokens from either of two issuers, chosen at deployment:

- **Guard mode** (the default): application → guard (Hydra) → W-Stack verifier. The guard
  issues the tokens.
- **Keycloak mode**: application → Keycloak → guard, as an OpenID Connect identity provider of
  the realm → W-Stack verifier. Keycloak issues the tokens. It copies `org_did`, `roles` and
  `purpose` from the guard's ID token.

In both modes the guard is the only component that asks for the presentation (OID4VP), checks it
with the W-Stack verifier, reads the status list, applies the login policy and the lockout.
Keycloak adds no check of its own on the credential. It turns the guard's answer into a Keycloak
user session and Keycloak tokens, for sites that want Keycloak as their one token issuer.

**The realm is for wallet logins only** (default `facis-wallet`). Every login of every client in
it goes to the guard, and nobody in it can have a password. A realm that also has password
logins (people who sign in to the credential administration before they hold a credential, the
quickstart's test user, service accounts) stays as it is, next to it: a password, or an existing
Keycloak session, would otherwise give tokens without the wallet, and a revoked credential would
not stop them. `setup-broker.sh` refuses a realm where a user has a password.

## What changes in Keycloak mode

| | Guard mode | Keycloak mode |
|---|---|---|
| Token issuer (`iss`) | the guard's `publicUrl/` | the realm, `https://<keycloak>/realms/<realm>` |
| Keys (JWKS) | `<publicUrl>/.well-known/jwks.json` | `<realm>/protocol/openid-connect/certs` |
| `sub` | the holder DID | Keycloak's user id; the holder DID is in `holder_did` |
| `roles`, `org_did`, `purpose` | top level, from the credential | top level, from the credential (realm roles and user attributes, rewritten at every login) |
| Lifetime | 5 minutes, no refresh token | 5 minutes, no refresh or offline token (set per client) |
| Who the guard sees as client | each application | Keycloak (`facis-keycloak-broker`) |
| Per-application role check at login | the guard's policy data, per client | the guard's policy data allows the roles of all applications behind Keycloak; each application (the AI Insight service: `AI_INSIGHT_POLICY__REQUIRED_ROLES`) checks its own |

The applications need no code change: the AI Insight UI and service read the issuer, the JWKS,
the audience and the roles claim from their settings (below).

## How it is set up

**At the guard** (chart `helm/facis-guard`):

- Keycloak is a confidential client, with `confidential: true`. Its secret is the key named after
  the client id in `existingSecrets.clients`, read from a file by the registration job.
- Its redirect URI is `https://<keycloak>/realms/<realm>/broker/facis-guard/endpoint`.
- The login policy data (`data.facis.login_config.clients`) lists `facis-keycloak-broker`, with
  the roles allowed through Keycloak.

```yaml
existingSecrets:
  clients: facis-guard-clients            # key facis-keycloak-broker = the client secret
clients:
  - clientId: facis-ai-insight-ui         # guard mode, unchanged
    ...
  - clientId: facis-keycloak-broker
    name: Keycloak
    confidential: true
    tokenEndpointAuthMethod: client_secret_basic
    redirectUris: [https://keycloak.example.org/realms/facis-wallet/broker/facis-guard/endpoint]
```

If Keycloak reaches the guard in-cluster (`GUARD_BACKCHANNEL_URL` below), the guard's network
policy must admit it to the authorization server's public port:

```yaml
networkPolicy:
  publicFrom:
    - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: keycloak } }
      podSelector: { matchLabels: { app.kubernetes.io/name: keycloak } }
```

**At Keycloak** (`keycloak/setup-broker.sh`, idempotent):

```bash
KC_URL=https://keycloak.example.org KC_REALM=facis-wallet CREATE_REALM=1 \
KC_ADMIN_CLIENT_ID=<admin client> KC_ADMIN_CLIENT_SECRET_FILE=/private/kc-admin-secret \
GUARD_ISSUER=https://login.fap-iotai.example.org/ \
GUARD_CLIENT_SECRET_FILE=/private/guard-broker-secret \
APP_CLIENT_ID=facis-ai-insight-ui \
APP_REDIRECT_URIS='https://fap-iotai.example.org/orce/aiInsight/*' \
  services/guard/keycloak/setup-broker.sh
```

It sets up, in the realm:

- **Wallet logins only.**
  - The realm's browser flow, "facis-guard wallet only", holds only the identity provider
    redirector: every login of every client (Keycloak's account console included) goes to the
    wallet login, with no password form and no reuse of an existing Keycloak session.
  - The password grant is denied (flow "facis-guard no password grant"). Registration, password
    reset and "remember me" are off.
  - The "update password", "update profile", "verify profile" and "update e-mail" actions are
    disabled, and the default roles no longer give account management (`manage-account`) or
    offline tokens: nobody can add a password or change what the credential said.
  - E-mail, first and last name are optional, so a credential without them never brings up a
    profile form; e-mails need not be unique.

- **The identity provider `facis-guard`.**
  - OpenID Connect, with PKCE.
  - The ID token signature is checked against the guard's JWKS.
  - Sync mode FORCE: every login rewrites what was imported.
  - E-mail not trusted.
  - No `prompt` parameter: the guard decides whether the wallet is asked again (below, single
    sign-on).
- **Its mappers.**
  - The username is the holder DID (`sub`, in lower case): one Keycloak user per wallet key.
  - `org_did`, `purpose` and the holder DID (`sub`) go into user attributes.
  - Each of the five FAP roles has a mapper: "claim `roles` contains the role" gives the realm
    role of the same name. In FORCE mode Keycloak also removes that role when a later
    credential no longer has it, so the realm roles always match the credential of the last
    login. Hard-coded role mappers would never take a role away.
- **A first login flow that only creates a user** (`idp-create-user-if-unique`).
  - No account is linked on an e-mail address or a username.
  - A person who reinstalls their wallet has a new key, so a new holder DID: they get a new
    Keycloak user, with the roles of the credential they present. The former user stays, unused.
- **The application's client.**
  - Public, with PKCE. The script marks the clients it manages, and refuses an existing client it
    didn't set up (`ADOPT_CLIENT=1` takes it over). A re-run keeps the settings it doesn't set.
  - Its tokens carry `roles` (the five FAP roles only: the client's role scope leaves out
    Keycloak's defaults), `org_did`, `purpose` and `holder_did` at the top level, plus the API
    audience (`facis-ai-insight`).
  - Access token and client session: 5 minutes. No refresh token, and the `offline_access`
    scope is removed.
- **The five realm roles, and the user profile attributes** `org_did`, `purpose` and
  `holder_did`, visible and editable by administrators only.

A re-run repairs what differs: the flows get back their single execution, the realm settings,
actions and default roles are set again.

**Single sign-on (TC-SSO-001).** Keycloak reuses no session of its own: every login of every
application goes to the guard. By default the guard asks the wallet each time. With the guard's
remembered login (`loginProvider.rememberForSeconds`, see the guard README), a login within that
window, in the same browser, needs no new presentation. The guard still checks it again against
the status list and the login policy, so the revocation below holds the same way.

**Revocation within 5 minutes (TC-IAM-005).**
- Every Keycloak login in the realm goes through the guard, whatever the client, and the guard
  reads the status list at every login. No password can stand in for the wallet.
- Tokens live 5 minutes and can't be refreshed.
- So a revoked credential stops working within 5 minutes, as in guard mode.
- The trade-off: users of that client log in with their wallet every 5 minutes of activity,
  exactly as in guard mode. A longer `TOKEN_LIFESPAN_SECONDS` lengthens that delay, and the
  revocation delay with it.

**In the applications**

| Setting | Guard mode | Keycloak mode |
|---|---|---|
| UI `auth-config.json` (or `VITE_OIDC_ISSUER`) `issuer` | `https://login.fap-iotai.example.org/` | `https://keycloak.example.org/realms/facis-wallet` |
| UI `clientId` | `facis-ai-insight-ui` | `facis-ai-insight-ui` (the Keycloak client) |
| `AI_INSIGHT_AUTH__ISSUER` | `https://login.fap-iotai.example.org/` | `https://keycloak.example.org/realms/facis-wallet` |
| `AI_INSIGHT_AUTH__JWKS_URL` | `<guard>/.well-known/jwks.json` | `<realm>/protocol/openid-connect/certs` |
| `AI_INSIGHT_AUTH__AUDIENCE` | `facis-ai-insight` | `facis-ai-insight` (audience mapper) |
| `AI_INSIGHT_AUTH__ROLES_CLAIM` | `roles` | `roles` (top-level mapper; `realm_access.roles` also works) |

Switching back to guard mode means changing these settings back. The guard keeps serving its own
clients all along: both modes can run side by side, one application each.

## Manual test (local, for a human tester)

Everything runs on your machine: the guard and a Keycloak on a local kind cluster, the AI Insight
UI's dev server, and either the stub wallet (level 1) or a real W-Stack with the walt.id wallet
(level 2). Commands are from the repository root. Allow 30 minutes for level 1.

### Setup

Prerequisites are those of [the local setup](../local/README.md), Part A §0. Keycloak needs
about 1 GiB of memory more.

1. Install the guard with Keycloak's client:
   ```bash
   export KUBE_CONTEXT=kind-facis
   EXTRA_VALUES=services/guard/local/values-keycloak.yaml services/guard/local/up.sh
   ```
   Expected: `guard up: http://localhost:8444`.
2. Start Keycloak and set up its realm:
   ```bash
   services/guard/local/keycloak-up.sh
   ```
   Expected: the steps of `setup-broker.sh`, then `Keycloak up: http://localhost:8181`. Running
   it again changes nothing and ends the same way.
3. Optional, the scripted check (level 1):
   ```bash
   services/guard/local/keycloak-e2e.sh
   ```
   Expected: `19 passed, 0 failed`. Besides the logins and refusals, it checks that Keycloak's
   own account console also goes to the guard, that the password grant gives no token, that a
   request to set a password shows no password form, and that a credential without name or
   e-mail, or a new wallet key with a known e-mail, logs in without a profile form.

### A. Log in to the UI through Keycloak

4. Start the UI against Keycloak:
   ```bash
   cd services/ai-insight-ui/ui/app && npm ci
   printf 'VITE_OIDC_ISSUER=http://localhost:8181/realms/facis-wallet\nVITE_OIDC_CLIENT_ID=facis-ai-insight-ui\nVITE_OIDC_AUDIENCE=facis-ai-insight\n' > .env.local
   npm run dev
   ```
5. In a private browser window, open **http://localhost:3000/orce/aiInsight/**.
   Expected: the address goes through `localhost:8181` and lands on the guard's login page
   (`localhost:8444/guard/login`), with the QR code. No Keycloak login form appears.
6. In a terminal: `services/guard/local/present.sh data_analyst`.
   Expected: within a few seconds, back in the UI, logged in, with the AI Insight features
   available.
7. Check the token: in the browser's developer tools, Application → Session Storage →
   `facis_oidc_session`, copy `accessToken` and decode it:
   ```bash
   jq -R 'split(".")[1] | @base64d | fromjson | {iss, aud, exp_minus_iat: (.exp - .iat), roles, org_did, purpose, holder_did}' <<<'<paste the token>'
   ```
   Expected:
   - `iss` is `http://localhost:8181/realms/facis-wallet`, and `aud` includes `facis-ai-insight`;
   - `exp_minus_iat` is at most 300;
   - `roles` contains `data_analyst`, `org_did` is `did:web:org-a.local.test`, `purpose` holds
     `analytics` and `ai_insight`, and `holder_did` is `did:key:z6MkLocalTestHolder`.
8. In the Keycloak console (http://localhost:8181/admin, user `admin`, password from
   `kubectl -n guard-local get secret guard-keycloak-admin -o jsonpath='{.data.password}' | base64 -d`),
   realm `facis-wallet` → Users.
   Expected: the user `did:key:z6mklocaltestholder` (the holder DID, lower case; after
   `keycloak-e2e.sh` there are two more), `facis-guard` under Identity provider links, attributes `org_did`,
   `purpose`, `holder_did`, and the realm role `data_analyst` under Role mapping.

### B. The roles follow the credential

9. Log out in the UI, log in again (step 5), and play `present.sh data_scientist`.
   Expected: logged in; the new token's `roles` has `data_scientist` and no longer
   `data_analyst`. In the console, the user's role mapping shows the same change.

### C. Refusals (no Keycloak token)

10. Log out, start a login (step 5), and play `services/guard/local/present.sh operator`.
    Expected: the guard's page says the login is refused, and the UI is not logged in. The
    policy doesn't allow `operator` through Keycloak locally.
11. Revoked credential. Start a login, then:
    ```bash
    jq -cn --arg s "$(curl -s http://localhost:8444/stub/pending | jq -r .state)" \
      '{state: $s, roles: ["data_analyst"], org_did: "did:web:org-a.local.test", issuer: "did:web:guard-stub-verifier%3A8080", holder: "did:key:z6MkLocalTestHolder", revoked: true}' \
      | curl -s -X POST -H 'content-type: application/json' --data @- http://localhost:8444/stub/present
    ```
    Expected: refused.
12. Untrusted issuer: the same command with `"issuer": "did:web:untrusted.local.test"` and
    without `revoked`. Expected: refused.
13. Lockout: after five refusals in 15 minutes, the next login page answers "too many attempts"
    (HTTP 429), through Keycloak as directly. Lift it by restarting the login provider
    (`kubectl -n guard-local rollout restart deploy/guard-login`), or wait 15 minutes.

### D. Revocation within 5 minutes (level 2, a real credential)

At level 2 (the W-Stack and walt.id, [the local setup](../local/README.md), Part B) the
credential is real and its revocation can be timed:

14. Set up level 2 as described there, then install the guard with both the level 2 and the
    Keycloak values, and start Keycloak. The level 2 settings must come from this branch's
    `level2-config.sh`, which also allows Keycloak's client (it reads `WSTACK_HOST`, `VERIFIER_URL`
    and `CA_FILE`, as in the local setup):
    ```bash
    export KUBE_CONTEXT=kind-facis
    services/guard/local/wstack/level2-config.sh ~/guard-level2
    EXTRA_VALUES="$HOME/guard-level2/values.yaml services/guard/local/values-keycloak.yaml" \
      POLICY_DATA=~/guard-level2/policy-data services/guard/local/up.sh
    services/guard/local/keycloak-up.sh
    ```
15. Issue a data analyst role credential to walt.id and log in to the UI through Keycloak
    (steps 4–6, answering with walt.id instead of `present.sh`). Note the time.
16. Revoke the credential's status entry (the W-Stack guide, "Show it"), then keep using the UI.
    Expected: within 5 minutes of the login, the UI asks for a new login, and the new
    presentation is refused ("credential revoked").

### E. Back to guard mode

17. Stop the UI, set `VITE_OIDC_ISSUER=http://localhost:8444/` in `.env.local`, start it again
    and log in (steps 5–6).
    Expected: the login works as before, and the token's `iss` is `http://localhost:8444/`.
18. Remove Keycloak: `services/guard/local/keycloak-up.sh down`, then `services/guard/local/up.sh`
    without `EXTRA_VALUES`. Delete `.env.local`.

### Troubleshooting

| Symptom | Cause, fix |
|---|---|
| Keycloak shows "Invalid parameter: redirect_uri" | The UI isn't at `http://localhost:3000/orce/aiInsight/` (use `localhost`) |
| The UI says "Authentication Failed, NetworkError when attempting to fetch resource" | Nothing answers at `localhost:8181`: Keycloak isn't set up (Setup, steps 1 and 2) or its port-forward stopped (run `keycloak-up.sh` again, it restarts it) |
| The guard's page says "Application not allowed" | The guard was installed without `values-keycloak.yaml`: run step 1 again. If it was, the login pod still runs with the old client list (charts before this branch didn't restart it): `kubectl -n guard-local rollout restart deploy/guard-login` |
| Keycloak shows "Unexpected error when authenticating with identity provider" | It can't reach the guard's token endpoint or keys: `kubectl -n guard-local logs deploy/guard-keycloak` names the call. Check `guard-edge` is running |
| "Invalid token issuer" in Keycloak's log | `GUARD_ISSUER` must be the guard's issuer exactly, with the trailing slash |
| `setup-broker.sh`: "user ... has a password" | The realm has password logins: wallet logins need a realm of their own (`KC_REALM`, default `facis-wallet`) |
| `setup-broker.sh`: "client ... was not set up by this script" | A client of that id exists in the realm: `ADOPT_CLIENT=1` takes it over, or choose another `APP_CLIENT_ID` |
| Keycloak's log shows a call to the guard timing out | With an in-cluster `GUARD_BACKCHANNEL_URL`, the guard's network policy must admit Keycloak: `networkPolicy.publicFrom` |
| `keycloak-e2e.sh` says the guard uses a real verifier | It runs at level 1 only; at level 2 follow parts A–D by hand |

## Limits

- **The guard can't check roles per application** behind Keycloak, because it sees only
  Keycloak as its client. Each application keeps its own role check.
- **Logout.** Logging out of Keycloak doesn't call the guard: the identity provider has no logout
  URL. With the guard's remembered login off, there is nothing to end there. With it on, the
  remembered login lasts until its window ends, so a login right after a Keycloak logout, in the
  same browser, needs no new presentation (it is still checked against the status list and the
  login policy).
- **Users stay in the realm** after their last login, with the roles of their last credential.
  They can't log in again without a valid credential, but an administrator may want to clean
  them up from time to time (a reinstalled wallet leaves one behind).
- **Roles per credential, not per application.** Keycloak keeps every FAP role the credential
  holds, whatever the application: which roles an application accepts stays that application's
  check. The guard's policy data for Keycloak's client only decides whether the login is allowed
  (one allowed role is enough); it doesn't filter the roles that come through.
- **The username is the holder's DID**, and Keycloak's usernames hold at most 255 characters. A
  longer DID (a P-521 `did:jwk` is about 300) can't log in: Keycloak refuses the user, and the
  login fails with an error rather than creating anything.
- **Revocation within 5 minutes** holds for the clients the script sets up (5-minute tokens and
  client sessions, no refresh token). Another client added to the realm by hand gets the realm's
  defaults, unless it is set up the same way.
- **Earlier versions of this branch** set the identity provider, the client and the flows
  `facis-guard wallet only` and `facis-guard first login` up in the realm `facis`. A test
  environment that ran them should delete those there (Identity providers, Clients,
  Authentication), and reset the client's browser flow override if the client is kept.
- **Keycloak's own OID4VP verifier** (26.8, experimental) isn't used: the presentation is checked
  by the W-Stack verifier through the guard.
