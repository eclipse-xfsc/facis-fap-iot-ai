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
    redirectUris: [https://keycloak.example.org/realms/facis/broker/facis-guard/endpoint]
```

**At Keycloak** (`keycloak/setup-broker.sh`, idempotent):

```bash
KC_URL=https://keycloak.example.org KC_REALM=facis \
KC_ADMIN_CLIENT_ID=<admin client> KC_ADMIN_CLIENT_SECRET_FILE=/private/kc-admin-secret \
GUARD_ISSUER=https://login.fap-iotai.example.org/ \
GUARD_CLIENT_SECRET_FILE=/private/guard-broker-secret \
APP_CLIENT_ID=facis-ai-insight-ui \
APP_REDIRECT_URIS='https://fap-iotai.example.org/orce/aiInsight/*' \
  services/guard/keycloak/setup-broker.sh
```

It sets up, in the realm:

- **The identity provider `facis-guard`.**
  - OpenID Connect, with PKCE.
  - The ID token signature is checked against the guard's JWKS.
  - Sync mode FORCE: every login rewrites what was imported.
  - E-mail not trusted, `prompt=login`.
- **Its mappers.**
  - `org_did`, `purpose` and the holder DID (`sub`) go into user attributes.
  - Each of the five FAP roles has a mapper: "claim `roles` contains the role" gives the realm
    role of the same name. In FORCE mode Keycloak also removes that role when a later
    credential no longer has it, so the realm roles always match the credential of the last
    login. Hard-coded role mappers would never take a role away.
- **A first login flow that only creates a user** (`idp-create-user-if-unique`).
  - No account is linked on an e-mail address or a username.
  - If a Keycloak user with the same username or e-mail already exists, the wallet login fails
    for that person until an administrator links the accounts by hand.
- **The application's client.**
  - Public, with PKCE.
  - Its tokens carry `roles`, `org_did`, `purpose` and `holder_did` at the top level, plus the
    API audience (`facis-ai-insight`).
  - Access token and client session: 5 minutes. No refresh token, and the `offline_access`
    scope is removed.
- **A browser flow for that client, "facis-guard wallet only".** It contains only the identity
  provider redirector, so every login goes to the wallet login: no password form, and no
  reuse of an existing Keycloak session (`APP_WALLET_ONLY=0` keeps Keycloak's own login page,
  where the wallet login is one choice).
- **The five realm roles, and the user profile attributes** `org_did`, `purpose` and
  `holder_did`, visible and editable by administrators only.

**Revocation within 5 minutes (TC-IAM-005).**
- Every Keycloak login goes through the guard, and the guard reads the status list at every
  login.
- Tokens live 5 minutes and can't be refreshed.
- So a revoked credential stops working within 5 minutes, as in guard mode.
- The trade-off: users of that client log in with their wallet every 5 minutes of activity,
  exactly as in guard mode. A longer `TOKEN_LIFESPAN_SECONDS` lengthens that delay, and the
  revocation delay with it.

**In the applications**

| Setting | Guard mode | Keycloak mode |
|---|---|---|
| UI `auth-config.json` (or `VITE_OIDC_ISSUER`) `issuer` | `https://login.fap-iotai.example.org/` | `https://keycloak.example.org/realms/facis` |
| UI `clientId` | `facis-ai-insight-ui` | `facis-ai-insight-ui` (the Keycloak client) |
| `AI_INSIGHT_AUTH__ISSUER` | `https://login.fap-iotai.example.org/` | `https://keycloak.example.org/realms/facis` |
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
   Expected: `13 passed, 0 failed`.

### A. Log in to the UI through Keycloak

4. Start the UI against Keycloak:
   ```bash
   cd services/ai-insight-ui/ui/app && npm ci
   printf 'VITE_OIDC_ISSUER=http://localhost:8181/realms/facis\nVITE_OIDC_CLIENT_ID=facis-ai-insight-ui\nVITE_OIDC_AUDIENCE=facis-ai-insight\n' > .env.local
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
   - `iss` is `http://localhost:8181/realms/facis`, and `aud` includes `facis-ai-insight`;
   - `exp_minus_iat` is at most 300;
   - `roles` contains `data_analyst`, `org_did` is `did:web:org-a.local.test`, `purpose` holds
     `analytics` and `ai_insight`, and `holder_did` is `did:key:z6MkLocalTestHolder`.
8. In the Keycloak console (http://localhost:8181/admin, user `admin`, password from
   `kubectl -n guard-local get secret guard-keycloak-admin -o jsonpath='{.data.password}' | base64 -d`),
   realm `facis` → Users.
   Expected: one user, `facis-guard` under Identity provider links, attributes `org_did`,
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
| Keycloak asks for a first or last name | The credential's `name` has a single word, so Keycloak can't fill both. Enter one, or make the last name optional in the realm's user profile |
| Keycloak shows "User with email ... already exists" | A Keycloak user has the credential's e-mail address. That's by design: link the accounts in the console, or remove the other user |
| `keycloak-e2e.sh` says the guard uses a real verifier | It runs at level 1 only; at level 2 follow parts A–D by hand |

## Limits

- **The guard can't check roles per application** behind Keycloak, because it sees only
  Keycloak as its client. Each application keeps its own role check.
- **Logout.** Logging out of Keycloak doesn't call the guard. The guard keeps no session (every
  login presents again), so there's nothing to end there.
- **Users stay in the realm** after their last login, with the roles of their last credential.
  They can't log in again without a valid credential, but an administrator may want to clean
  them up from time to time.
- **Keycloak's own OID4VP verifier** (26.8, experimental) isn't used: the presentation is checked
  by the W-Stack verifier through the guard.
