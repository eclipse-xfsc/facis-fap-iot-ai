<!-- SPDX-License-Identifier: Apache-2.0 -->
# Manual test: organisation credential administration

A person runs these steps on their machine and checks each expected result.
They use the local stack: the quickstart Keycloak (realm `facis` on port 8180),
the local W-Stack on kind (`infrastructure/wstack/local`), walt.id's web wallet,
and, for the login steps, the guard at level 2 (`services/guard/local`).

Record for each case: pass or fail, the date, and anything unexpected. Case ids
are `CA-nn`.

## 0. Before you start

You need:
- Node.js 20+, `curl`, `jq` and `openssl`;
- the local W-Stack running and healthy (`infrastructure/wstack/local/up.sh`). After any restart of
  the machine or of Docker, OpenBao comes back sealed and the W-Stack can't issue: run
  `infrastructure/wstack/local/resume.sh` first (`--check` shows what it would do). It ends with the
  same verification as `up.sh`, and must pass;
- the quickstart Keycloak, with its realm `facis` (console `http://localhost:8180`, admin / admin).

Start Keycloak and wait until the realm answers. It takes 20 to 60 seconds:

```bash
docker start facis-keycloak
until curl -sf -o /dev/null http://localhost:8180/realms/facis/.well-known/openid-configuration; do sleep 3; done; echo "Keycloak ready"
```

If the loop never ends: `docker logs --tail 20 facis-keycloak`. If there's no `facis-keycloak`
container, or the realm is missing, create them with the quickstart's Keycloak step first.

Keep the secrets in files outside the repository:

```bash
mkdir -p ~/.config/facis-credential-admin && chmod 700 ~/.config/facis-credential-admin
cd ~/.config/facis-credential-admin
printf '%s' 'admin' > kc-admin-password            # the Keycloak console password (quickstart: admin)
openssl rand -hex 32 > issuer-api-token            # shared by the test issuer and the app
openssl rand -base64 18 > qa-password              # password of the two test accounts
chmod 600 *
```

Set the shell variables used below. The organisation is the local W-Stack's own
tenant, so the guard accepts it:

```bash
export WSTACK_CLUSTER=wstack                                   # your W-Stack's kind cluster name (settings.env)
. ~/.local/state/facis-wstack-local/${WSTACK_CLUSTER}/zone.env  # WSTACK_ZONE, when up.sh picked it
export ORG_DID="did:web:connector.${WSTACK_ZONE}"
export CA=~/.config/facis-credential-admin
echo "$ORG_DID"                                                # did:web:connector.<node address>.sslip.io
```

If you keep the W-Stack settings in an env file (`WSTACK_ZONE`, `WSTACK_CONTEXT`, ...), source it
instead of `zone.env`, then set `ORG_DID` as above. The scripts below read `WSTACK_CLUSTER` (or
`WSTACK_CONTEXT`) to find the cluster; the `kubectl` commands use `--context kind-${WSTACK_CLUSTER}`.

**Which checkout.** The steps need two branches: `feature/issuer-offer-api` (the test issuer with
its API token) and `feature/credential-admin` (this app). Point two variables at the checkouts that
hold them (the paths below are placeholders). When both branches are merged into one checkout, both variables name it:

```bash
# replace both paths with your own checkouts
export ISSUER_REPO=/path/to/checkout/of/feature/issuer-offer-api
export APP_REPO=/path/to/checkout/of/feature/credential-admin
git -C "$ISSUER_REPO" branch --show-current     # expect feature/issuer-offer-api (or your merged branch)
git -C "$APP_REPO" branch --show-current        # expect feature/credential-admin (or your merged branch)
```

Running a step from another checkout deploys or runs that checkout's code: an issuer deployed from a
branch without `feature/issuer-offer-api` stays the open test issuer (see 1.1, "Check").

Keep the same shell for all the steps: they use `WSTACK_CLUSTER`, `ORG_DID`, `CA`, `ISSUER_REPO`
and `APP_REPO`.

## 1. Set up

**1.1 The test issuer, with its API token.**

```bash
cd "$ISSUER_REPO"
ISSUER_API_TOKEN_FILE=$CA/issuer-api-token infrastructure/wstack/local/issuer/deploy.sh
kubectl --context "kind-${WSTACK_CLUSTER}" -n ocm-wstack logs deploy/local-issuer | tail -1
```

Expected:
- `deploy.sh` prints nothing for about 40 seconds. It replaces the pod (the old one stops first) and
  waits until the new one is ready. Then it prints `test issuer deployed (ocm-wstack/local-issuer)`.
- The log line ends with `offers by API token only`.

Check, if the log line ends with `types for https://connector.<zone>` only: the issuer was deployed
from a checkout without `feature/issuer-offer-api`, or without `ISSUER_API_TOKEN_FILE`. It is then
the open test issuer. Run the three commands again from `$ISSUER_REPO`. Also:

```bash
kubectl --context "kind-${WSTACK_CLUSTER}" -n ocm-wstack get secret local-issuer-api   # must exist
```

**1.2 Keycloak.**

```bash
cd "$APP_REPO"
KC_ADMIN_PASSWORD_FILE=$CA/kc-admin-password CLIENT_SECRET_FILE=$CA/client-secret \
ORG_DID="$ORG_DID" QA_PASSWORD_FILE=$CA/qa-password \
  services/credential-admin/keycloak/setup.sh
```

Expected:
- on the first run only, `created a client secret in .../client-secret`;
- then one `ok` line per item, ending with `done: issuer http://localhost:8180/realms/facis ...`.

`curl: (7) Failed to connect to localhost:8180` means Keycloak isn't running: see section 0.

Run it a second time. Expected: the same output, with no error (it's idempotent).

**1.3 Check the token carries the organisation.** In the Keycloak console:
1. Open realm `facis`, then Clients → `facis-credential-admin` → Client scopes → Evaluate.
2. Choose user `qa-employee` and look at "Generated ID token".

Expected: `"org_did": "did:web:connector.<zone>"`. For `qa-credential-admin`,
also `resource_access.facis-credential-admin.roles` = `["credential_admin"]`.

If `org_did` is missing, see Troubleshooting.

**1.4 Start the app and walt.id.**

```bash
cd "$APP_REPO"
infrastructure/wstack/local/walt-id/up.sh                      # http://localhost:7106
CLIENT_SECRET_FILE=$CA/client-secret ISSUER_TOKEN_FILE=$CA/issuer-api-token \
  services/credential-admin/local/run.sh                       # http://localhost:8099
```

Expected: `app: http://localhost:8099`. Leave it running. Its JSON log lines
show what happens in the cases below.

Use two browser profiles (or one normal and one private window): one for the
administrator, one for the employee. Keycloak keeps a session per browser.

**Logins used below.**
- App, as the administrator: `qa-credential-admin`. As the employee: `qa-employee`. Both have the
  password in `$CA/qa-password` (`cat $CA/qa-password; echo`). Their e-mails,
  `qa-...@connector.<zone>`, work too. `setup.sh` creates them when `QA_PASSWORD_FILE` is set: check
  for its two `ok  test account ...` lines.
- Keycloak console: the master realm admin (quickstart: `admin`, the password in `$CA/kc-admin-password`).
- walt.id: register any account on first use. Wallets are local and in memory.

## 2. Cases

**CA-01 Sign-in as administrator**
1. In browser A, open `http://localhost:8099`, click **Sign in with FACIS**, and sign in as `qa-credential-admin` with the password in `$CA/qa-password`.
2. Expected: the header shows "QA Administrator · did:web:connector.<zone> · credential administrator".
   Being a credential administrator manages the organisation's credentials. It gives no FAP role:
   "My credential" stays empty for this account until another administrator grants it roles (CA-06). The **People** tab is open and lists `QA Administrator` (button "You", disabled) and `QA Employee` ("Grant roles"). The tabs People, History and My credential are shown.

**CA-02 Sign-in as employee**
1. In browser B, sign in as `qa-employee`.
2. Expected: no People or History tab. "My credential" says no role has been granted yet.

**CA-03 An account with no organisation is refused**
1. In the Keycloak console, create a user `qa-outsider` (email verified, a password) in no group.
2. Sign in with it in a private window.
3. Expected: "Your account belongs to no organisation known here." The app logs `credential-admin.login_refused`.

**CA-04 Grant roles**
1. In browser A, click **Grant roles** for QA Employee.
2. Tick Data analyst and Operator, and the purpose analytics. Keep the date (in 90 days) and click **Save**.
3. Expected: the row shows "Data analyst, Operator" and the date.
4. In the History tab: "QA Administrator granted roles to QA Employee (Data analyst, Operator)".

**CA-05 Grant input is checked**
1. Open the editor again, untick every role, and click Save.
2. Expected: the error "at least one role is required". Nothing changes.

**CA-06 The administrator can't change their own roles**
1. Expected: the "You" button is disabled.
2. Also check the API directly, from browser A's developer console:
   `fetch('/api/members/<your sub>/grant', {method:'PUT'})`
   Expected: 403. Without the page's CSRF header it is refused anyway.

**CA-07 Pick up the credential (web wallet)**
1. In browser B, reload "My credential". Expected: roles "Data analyst, Operator", purposes "analytics", the date, and "Granted by QA Administrator".
2. Click **Add to my wallet**. Expected: a QR code, an **Open in walt.id** button and the offer link.
3. In walt.id (`http://localhost:7106`), register or sign in. Back in the app, click **Open in walt.id** and accept the offer in walt.id.
4. Expected:
   - walt.id lists an "IoT & AI role credential" whose data shows `org_did`, `roles` [data_analyst, operator], name "QA Employee", email `qa-employee@connector.<zone>`, purposes [analytics];
   - within 5 seconds, "My credentials" in the app shows "In a wallet";
   - the app logs `credential-admin.credential.issued` with `"revocable":true`.

**CA-08 Pick up with a phone wallet (optional)**
1. Click **Add to my wallet** again and scan the QR code with a phone wallet that can reach the W-Stack's host.
2. Expected: as in CA-07. Skip this case when no phone wallet can reach the local W-Stack.

**CA-09 The offer is for the employee only**
1. Expected: the offer appears only in the employee's own session.
2. The administrator's view shows the credential's state, never the offer link: check People → Change → Credentials.
3. The History tab shows "asked for a credential", without the link.

**CA-10 At most three offers waiting**
1. In browser B, click **Add to my wallet** three more times without redeeming them.
2. Expected: the fourth click (counting CA-08 if done) gives "you already have 3 offers waiting".
3. They expire after an hour.

**CA-11 Sign in to the FAP with the credential (guard)**

This needs the guard at level 2 with this W-Stack: `services/guard/local/README.md` Part B, and `infrastructure/wstack/local/README.md`, "Use it from the guard's level-2 test".
1. Open the AI Insight UI and click **Open walt.id** on the login page. Present the credential from CA-07.
2. Expected: the UI logs in. The guard's token holds `org_did` = the organisation and `roles` [data_analyst, operator].

**CA-12 Revoke one credential**
1. In browser A, open People → Change for QA Employee. Under Credentials, click **Revoke** on the issued one and confirm.
2. Expected: the state becomes "Revoked", and History shows "revoked a credential of QA Employee — revoked by administrator".
3. Within 5 minutes, sign in to the AI Insight UI again with that credential (CA-11). Expected: refused.

This is TC-IAM-005: note the times of the revocation and of the refused login.

**CA-13 Changing roles revokes the former credential**
1. In browser B, pick up a new credential (CA-07).
2. In browser A, change QA Employee's roles to Data scientist only, and confirm the warning.
3. Expected: the former credential becomes "Revoked", and History shows the change and the revocation.
4. In browser B, "My credential" shows Data scientist only. A new **Add to my wallet** gives a credential with `roles` [data_scientist].

**CA-14 An offer of a former grant can't be used**
1. In browser B, click **Add to my wallet** and keep the offer. Don't redeem it.
2. In browser A, change the roles again.
3. In browser B, redeem the kept offer in walt.id.
4. Expected: within 5 seconds the app shows it "Revoked", and logs `redeemed after the grant changed`. The wallet holds a credential that the guard refuses.

**CA-15 Withdraw all roles**
1. In browser A, click **Withdraw all roles** for QA Employee and confirm.
2. Expected: every issued credential becomes "Revoked", and the row shows "—".
3. In browser B, "My credential" says no role has been granted.

**CA-16 A failed revocation is visible**
1. Stop `run.sh` (Ctrl-C) and start it again with a status list address that doesn't answer: `STATUS_URL_OVERRIDE=http://127.0.0.1:1` in front of the `run.sh` command of 1.4.
2. Revoke an issued credential.
3. Expected: an error banner, the credential stays "In a wallet" with the problem "status list service: ...", and History shows "FAILED to revoke".
4. Restart `run.sh` without `STATUS_URL_OVERRIDE`, sign in again, then click **Revoke** again. Expected: "Revoked".

**CA-17 Grant expiry**

Optional, it takes a day.
1. Grant a role valid until tomorrow, and pick it up.
2. The next day, wait up to 5 minutes. Expected: History shows "expiry of the grant of QA Employee", and the credential is "Revoked".

**CA-18 Sessions and sign-out**
1. Click **Sign out**. Expected: you're back on the sign-in card, after the Keycloak logout.
2. The API now answers 401: open `http://localhost:8099/api/my`.
3. Expected: a restart of `run.sh` signs everyone out, while grants and history stay (`DATA_FILE`).

**CA-19 The test issuer refuses callers without the token**

```bash
kubectl --context "kind-${WSTACK_CLUSTER}" -n ocm-wstack port-forward svc/local-issuer 18090:8080 &
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:18090/offers -H 'content-type: application/json' -d '{"roles":["administrator"],"claims":{}}'
kill %1
```

Expected: `401`. The issuing page (`issuer/ui.sh`) can no longer create offers
while the token is set. Deploy without `ISSUER_API_TOKEN_FILE` to get the open
test page back.

**CA-20 Onboard a new organisation and its administrator (by hand, in Keycloak)**

Shows how an organisation joins: a FACIS-side Keycloak administrator creates its group and its first
credential administrator. That administrator then manages their own people in the app. The app has
no onboarding screen yet, so steps 1 to 4 happen in the Keycloak console.

The values used below:

```bash
export NEW_ORG=acme
export NEW_ORG_DID="did:web:acme.${WSTACK_ZONE}"     # e.g. did:web:acme.172.30.0.2.sslip.io
echo "$NEW_ORG_DID"
```

The DID only needs to be a valid `did:web`. Nothing in this case resolves it. A real organisation
would have its own did:web and participant credential (FR-IAM-001); the local W-Stack has one tenant
only (`connector`), which issues for every organisation here.

1. **Sign in to the Keycloak console.**
   - Open `http://localhost:8180/admin/`.
   - Sign in to the master realm as `admin`, with the password in `$CA/kc-admin-password` (quickstart: `admin`).
   - Pick the realm `facis` in the realm list (top left).
2. **Create the organisation.**
   - Groups → **Create group** → name `acme` → Create.
   - Open `acme`, tab **Attributes**, add the key `org_did` with the value of `$NEW_ORG_DID`, then Save.
   - The group must be top-level, not a subgroup, and no other group may carry the same DID.
3. **Create its credential administrator.**
   - Users → **Add user**:
     - username `acme-admin`, e-mail `acme-admin@acme.example`, **Email verified** on;
     - first name `Acme`, last name `Administrator`;
     - **Join groups** → `acme`.
   - Then Create.
   - Tab **Credentials** → **Set password**: choose one, with **Temporary** off.
   - Tab **Role mapping** → **Assign role** → filter **Filter by clients** → tick `facis-credential-admin` `credential_admin` → Assign.
4. **Create an employee.** The same as step 3, with username `acme-employee`, e-mail
   `acme-employee@acme.example`, first name `Acme`, last name `Employee`, group `acme`, and **no**
   role mapping.
5. **Check the token** (as 1.3).
   - Clients → `facis-credential-admin` → Client scopes → Evaluate.
   - For user `acme-admin`, the generated ID token must show `"org_did": "did:web:acme.<zone>"` and `resource_access.facis-credential-admin.roles` `["credential_admin"]`.
6. **The new administrator signs in.**
   - In a new private window, open `http://localhost:8099` and sign in as `acme-admin`.
   - Expected: the header shows "Acme Administrator · did:web:acme.<zone> · credential administrator".
   - People lists only Acme Administrator ("You") and Acme Employee. **No QA account appears**: each administrator sees their own organisation only.
7. **Isolation the other way.** Signed in as `qa-credential-admin`, People still lists only the two
   QA accounts. History shows nothing of Acme.
8. **Grant and pick up.** As `acme-admin`, grant Acme Employee a role (as CA-04). As `acme-employee`,
   in another private window, **Add to my wallet** (as CA-07). Expected: the credential in walt.id
   has `org_did` `did:web:acme.<zone>`.

Expected overall: steps 6 to 8 pass with no change to the app. An organisation is fully defined by
its Keycloak group and that group's `org_did`.

**CA-21 Let the new organisation's people sign in to the FAP (guard, optional)**

The guard accepts a credential only for the organisations its trusted issuer may vouch for. By
default, that list holds the `connector` tenant only. Signing in to the AI Insight UI with Acme
Employee's credential (CA-11) is therefore refused at first: check that refusal.

Then add the organisation, from the guard's checkout, with the settings of the guard's level 2
(`services/guard/local/README.md`, Part B):

```bash
ORG_DIDS="did:web:connector.${WSTACK_ZONE} ${NEW_ORG_DID}" services/guard/local/wstack/level2-config.sh <out-dir>
EXTRA_VALUES=<out-dir>/values.yaml POLICY_DATA=<out-dir>/policy-data services/guard/local/up.sh
```

Then sign in again with the same credential. Expected: the UI logs in, and the guard's token holds
`org_did` `did:web:acme.<zone>`. Keep `connector` in `ORG_DIDS`, or the QA organisation's people are
refused from then on.

## 3. After the test

- Stop `run.sh` (Ctrl-C) and walt.id (`infrastructure/wstack/local/walt-id/up.sh down`).
- Remove the test data, if wanted: the records file (path printed by `run.sh`), and the `qa-*` and `acme-*` users and their groups in Keycloak.
- To get the open test issuer back: `cd "$ISSUER_REPO" && infrastructure/wstack/local/issuer/deploy.sh` (without `ISSUER_API_TOKEN_FILE`).

## Troubleshooting

- **`curl: (7) Failed to connect to localhost:8180` from `setup.sh`.** Keycloak is stopped: start it
  and wait for the realm (section 0). The client secret file created by the failed run is kept and
  reused.
- **`qa-credential-admin` sees "My credential" only, no People tab, and the header lacks
  "credential administrator".** The ID token doesn't carry the client role `credential_admin`
  (step 1.3). Run `setup.sh` again: it adds the mapper "client roles in ID token". Then sign out of
  the app and sign in again.
- **`FAIL: no admin token` from `setup.sh`.** The password in `$CA/kc-admin-password` isn't the
  Keycloak console's (master realm, user `KC_ADMIN_USER`, default `admin`).
- **`FAIL: realm facis not found`.** This Keycloak has no realm `facis`: create it (quickstart), or
  set `KC_REALM` to the realm you use, for `setup.sh` and `run.sh` alike.

- **No `org_did` in the token (1.3).** The mapper reads the user attribute
  `org_did`, which Keycloak resolves from the user's groups. If your Keycloak
  version doesn't, declare `org_did` in Realm settings → User profile (admin
  can edit, not shown to users), and set it on each test user (Users → user →
  Attributes). Then evaluate again.
- **"A service behind this app failed: Keycloak admin API /groups: HTTP 403".**
  The service account lacks `view-users` / `query-groups`: run `keycloak/setup.sh` again.
- **"no group carries did:web:...".** The group's attribute doesn't match
  `ORG_DID` exactly. Check Groups → the group → Attributes.
- **"Sign-in failed. Start again from the home page."** Look at the app's
  `credential-admin.login_failed` log line. Common causes: the redirect URI
  isn't `http://localhost:8099/callback` (run setup.sh again with `APP_URL`), or the
  sign-in took longer than 10 minutes.
- **"Add to my wallet" waits about 30 seconds, then "A service behind this app failed: issuer: HTTP
  502 ... no answer on credential.offer.url".** The W-Stack's issuance chain isn't answering. Usually
  OpenBao is sealed after a restart (`pre-authorization-bridge` and `storage-service` crash-loop):
  run `infrastructure/wstack/local/resume.sh`, then click again.
- **"A service behind this app failed: fetch failed".** The app can't reach the issuer or the status
  list service through `run.sh`'s port-forwards. A port-forward ends when its pod is replaced (the
  issuer redeployed): `run.sh` starts it again within seconds ("port-forward to ... ended: starting it
  again"). Click again after a few seconds. If it persists, check `kubectl --context
  "kind-${WSTACK_CLUSTER}" -n ocm-wstack get pods` and restart `run.sh`.
- **"issuer: HTTP 401".** The app's `ISSUER_TOKEN_FILE` and the issuer's
  `ISSUER_API_TOKEN_FILE` differ: use the same file, then run `deploy.sh` again from `$ISSUER_REPO`.
- **`deploy.sh` seems stuck.** It waits for the new pod to be ready, about 40 seconds and at most
  `WSTACK_TIMEOUT` (300 s). To watch it from another shell:
  `kubectl --context "kind-${WSTACK_CLUSTER}" -n ocm-wstack get pods -l app.kubernetes.io/name=local-issuer -w`.
- **The issuer still accepts offers without a token (CA-19 gives 200 or 403, not 401).** It was
  deployed from another checkout: see 1.1, "Check".
- **The credential stays "Offered" after walt.id accepted it.** Check that
  `run.sh`'s port-forward to `local-issuer` is alive. Also, the issuer keeps only
  its last 20 offers and loses them when redeployed: pick up again.
- **"your account has no verified e-mail address".** Tick "Email verified" on
  the user in Keycloak.
