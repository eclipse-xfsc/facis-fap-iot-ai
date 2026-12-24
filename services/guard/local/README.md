<!-- SPDX-License-Identifier: Apache-2.0 -->
# Local setup: the guard and a wallet login on your machine

How to run the guard (Ory Hydra, the ORCE login provider, the policy engine) on a local
Kubernetes cluster, check it end to end, and log in to the AI Insight UI through it. Local tests
only: dev mode, plain http, test credentials.

## Pick your level

| | Level 1: quick check | Level 2: the real chain |
|---|---|---|
| What is real | The guard. A stub in the guard's namespace plays the wallet, the credential verifier and the issuer's status list | Also the OCM W-Stack (issuer, verifier, status lists) in a second cluster, and a test wallet with its own key |
| What it proves | The guard's logic and wiring, its tokens, the UI login | The whole chain with a real SD-JWT VC |
| Needs | A laptop with Docker; no W-Stack | A local W-Stack (about 10 GiB of RAM), brought up first |
| Time | About 20 minutes the first time | About an hour the first time, mostly the W-Stack |
| Steps | Part A | Part A, steps 0 to 3, then Part B |

Start with level 1: level 2 builds on its guard cluster.

All paths below are from the repository root.

# Part A: the guard with a stub (level 1)

## 0. Prerequisites

| Tool | Tested with | For |
|---|---|---|
| Docker Engine | 20.10+ | kind |
| kind | 0.33 | the local cluster (k3d or minikube also work) |
| kubectl | 1.35 | |
| helm | 4.3 (3.x works too) | the guard's chart |
| opa | 1.22 | builds the policy bundle |
| openssl, curl, jq | any | secrets and checks |
| Node.js + npm | 20+ | the flow tests, the UI, the test wallet |

Free ports: 8444 (the guard) and 3000 (the UI's dev server).

## 1. Unit tests (optional, 1 minute)

```bash
(cd services/guard/orce/tests && npm test)       # the login provider's flow
opa test infrastructure/opa/bundle               # the login policy
```

## 2. A local cluster

```bash
kind create cluster --name facis                 # skip if you already have a local cluster
export KUBE_CONTEXT=kind-facis
```

`up.sh` refuses any context that isn't a local cluster (`kind-*`, `k3d-*`, `minikube`, ...).

## 3. Install the guard

```bash
services/guard/local/up.sh
```

It does the following:

- installs the chart in namespace `guard-local` (`NAMESPACE` to change it), with
  `values-local.yaml`, the stub verifier and an edge proxy;
- creates the secrets once, and keeps them across later runs;
- rolls the login provider when its flow changed, and restarts the policy engine so it loads
  the current bundle;
- leaves a port-forward running in the background: the guard is at **http://localhost:8444**.

You can re-run it safely. The first run pulls the images and takes a few minutes.

## 4. The end-to-end check

```bash
services/guard/local/e2e.sh
```

Expect `21 passed, 1 skipped`. It runs real OAuth2 logins through Hydra and the login provider, and checks:

- the token: signature against the JWKS, issuer, audience, subject, claims, lifetime, no refresh
  token;
- the refusals: revoked credential, untrusted issuer, a role not allowed for the application,
  wrong nonce, another holder's credential;
- the lockout after five refusals, and an administrator lifting it;
- that the admin APIs aren't routed.

The remembered login (single sign-on) case is on in the local values (`rememberForSeconds: 900`
in `values-local.yaml`), so the suite plays it; expect `27 passed`:

```bash
services/guard/local/up.sh
services/guard/local/e2e.sh
```

To run without it, override with `--set loginProvider.rememberForSeconds=0` (or an
`EXTRA_VALUES` file); the case is then reported as skipped.

It checks that a second application logs in without a presentation, with the claims of the first
login; that a role the second application refuses, or a credential revoked since the first login,
asks the wallet again; and that logout ends the remembered login.

`e2e.sh --token <role>` prints one access token, for testing an API locally.

## 5. Log in from a browser

**Without an application.** Open this URL, which is a login for the UI's client, with a fixed
PKCE challenge:

```
http://localhost:8444/oauth2/auth?response_type=code&client_id=facis-ai-insight-ui&redirect_uri=http%3A%2F%2Flocalhost%3A8444%2Fcallback&scope=openid&state=abcdefgh&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cQ&code_challenge_method=S256
```

1. The guard's login page appears, with the QR code, the wallet buttons and "Waiting for your
   wallet…".
2. In a terminal, play the wallet: `services/guard/local/present.sh data_analyst`.
3. Within about two seconds, the browser goes to `localhost:8444/callback?code=…`. That page is a
   404, because nothing listens there, but the `code` in its URL is the result.

**With the AI Insight UI** (its login goes through the guard, `VITE_OIDC_*`):

```bash
cd services/ai-insight-ui/ui/app
npm ci
printf 'VITE_OIDC_ISSUER=http://localhost:8444/\nVITE_OIDC_CLIENT_ID=facis-ai-insight-ui\nVITE_OIDC_AUDIENCE=facis-ai-insight\n' > .env.local
npm run dev                                      # leave it running
```

1. Open **http://localhost:3000/orce/aiInsight/**. Use `localhost`: it's the redirect address
   `values-local.yaml` registers.
2. You land on the guard's login page.
3. Run `services/guard/local/present.sh data_analyst`. The page returns to the UI, logged in.

Notes:

- `present.sh operator` is refused: the local policy doesn't allow that role for the UI.
- The pages stay empty without the simulation and its MQTT broker (`services/simulation`).
  Trino and the AI insights aren't available locally.
- Delete `.env.local` before building the UI bundle, or the local issuer gets built in.

## 6. The three GUI logins on one local cluster (TC-SSO-001)

The acceptance test TC-SSO-001 asks for a wallet login on each of the three FAP GUIs
(AI Insight UI, the Superset dashboard, NiFi). Locally, the AI Insight UI and NiFi go
through the guard; the Superset dashboard is tested on the cluster only
(`infrastructure/stackable/superset-oidc-config.yaml`):

| GUI | URL | Wallet role (`present.sh`) |
|---|---|---|
| AI Insight UI (Vite dev server, step 5) | http://localhost:3000/orce/aiInsight/ | `data_scientist` |
| NiFi | https://localhost:8443/nifi/ | `operator` |

Each GUI does its own single login in the browser (authorization code with PKCE, client
`facis-ai-insight-ui` or `facis-nifi`); there is no server-side login tab. Prerequisite:
Part A steps 0 to 3 done, the guard at **http://localhost:8444**. `up.sh` registers the
application clients from `values-local.yaml` (`facis-ai-insight-ui`, `facis-nifi`)
and the role policy from `policy-data/`, so re-running it is enough after
a cluster reset.

1. **AI Insight UI.** Use the Vite dev server of step 5: it is already configured against
   the guard (`VITE_OIDC_*` in `.env.local`). Open **http://localhost:3000/orce/aiInsight/**, then run
   `services/guard/local/present.sh data_scientist`.


The local kind recipe below is **Linux only** (`setsid`, `kubectl port-forward --address`
with the kind gateway; on Docker Desktop/macOS the extra address is refused).

2. **NiFi.** Generate the local test PKI on your machine (into the git-ignored
   `certs/generated/`, and into the `nifi-tls` Secret), set the two per-machine
   placeholders, then apply the standalone local manifest and forward the port:

   ```bash
   GW=$(docker network inspect kind | jq -r '.[0].IPAM.Config[].Gateway' | grep -E '^[0-9]+\.' | head -1)
   services/simulation/k8s/nifi/certs/generate-local-certs.sh
   sed -e "s/KIND_GATEWAY/$GW/" -e "s/INITIAL_ADMIN_DID/did:key:z6MkLocalTestHolder/" \
     services/simulation/k8s/nifi/nifi-local-kind.yaml | kubectl apply -f -
   setsid kubectl -n guard-local port-forward --address 127.0.0.1,$GW svc/guard-edge 8444:8080 &
   # kubectl port-forward to NiFi stops after a connection error (NiFi speaks HTTPS): loop it
   setsid bash -c 'while true; do kubectl -n nifi port-forward deploy/nifi 8443:8443; sleep 1; done' &
   ```

   Open **https://localhost:8443/nifi/** (the OIDC login starts at
   `/nifi-api/oauth2/authorization/consumer`). The HTTPS certificate is signed by a local
   test CA generated on your machine (name-constrained to localhost, never committed):
   install it once with `services/simulation/k8s/nifi/certs/install-trust-ca.sh`, or click
   through the warning once. Then run `services/guard/local/present.sh operator` within
   one minute of opening the login page. `data_scientist` is refused for NiFi: the local
   policy allows only `administrator` and `operator` for the `facis-nifi` client.
   See [`services/simulation/k8s/nifi/README.md`](../../simulation/k8s/nifi/README.md) for
   the per-machine settings and the wallet DID.

   Then log out from NiFi's user menu: the logout goes through the guard and comes back
   to NiFi's logout page (`https://localhost:8443/nifi/logout-complete`). A guard page with
   `invalid_request` about `post_logout_redirect_uri` means the `facis-nifi` client's
   `postLogoutRedirectUris` does not match the address NiFi sent.

Gotchas:

- Port-forwards die with the shell that started them, and the NiFi one also stops after a
  connection error (NiFi speaks HTTPS): start them detached (`setsid ... &`, for NiFi in
  a restart loop) and re-check with `ss -tlnp`.
- The OIDC callback URL is single-use and bound to the login session, and NiFi keeps a
  login in progress for 60 seconds only: never reload `.../oidc/callback?code=...`, start
  a new login with the wallet at hand instead.
- Wait for NiFi to boot: `kubectl -n nifi exec deploy/nifi -c nifi -- grep -c 'Started Application' /opt/nifi/nifi-current/logs/nifi-app.log`.

## 7. Clean up

```bash
services/guard/local/down.sh                     # the port-forward and the namespace
kind delete cluster --name facis                 # if you created it for this
```

# Part B: the guard with a real W-Stack (level 2)

The guard runs in its cluster, the W-Stack in a second one: the trust services aren't part of
the FAP deployment. You need Part A's steps 0 to 3 done (the guard's cluster and the guard).

## B1. Bring up the W-Stack

Follow [`infrastructure/wstack/local/README.md`](../../../infrastructure/wstack/local/README.md):
its own kind cluster, the pinned `eclipse-xfsc/deployment` charts, a tenant whose host has a
certificate from a local CA. Its `up.sh --check` shows the plan before anything changes. Come back
when its `up.sh` ends without error.

## B2. Settings for both sides

The scripts in `wstack/` take their clusters, hosts and addresses as settings; each script's
header lists them. Put them in a file outside the repository and `source` it in every terminal.
The W-Stack guide's "Use it from the guard's level-2 test" section gives the W-Stack's values;
add the guard's side:

```bash
# from the W-Stack guide ("Use it from the guard's level-2 test")
export WSTACK_CONTEXT=kind-wstack WSTACK_NODE=wstack-control-plane WSTACK_NETWORK=<...> WSTACK_NODE_IP=<...>
export WSTACK_HOST=<...> TLS_SECRET=<...> CA_FILE=<...> NODE_EXTRA_CA_CERTS="$CA_FILE"
export VERIFIER_URL=<...> ORG_DID=<...> E2E_ISSUER=<...> E2E_ORG=<...>
# the guard's side
export KUBE_CONTEXT=kind-facis
export FAP_NODE=facis-control-plane FAP_NODE_IP=<the address the guard's node gets on WSTACK_NETWORK>
export VERIFIER_IMAGE=<credential-verification-service 1.3.17-alpha or later, by digest>
export SDJWT_IMAGE=<sd-jwt-service 1.2.14 or later, by digest>
export WALLET_FILE="$HOME/.guard-local-test-wallet.json"
```

`FAP_NODE_IP` is known after B3's `connect-clusters.sh`, which prints it; set it before
`expose-verifier.sh`.

## B3. Connect the two

The W-Stack needs its test issuer, which its `up.sh` deploys. On a W-Stack brought up before that
existed, run `infrastructure/wstack/local/issuer/deploy.sh` first, and leave `VCT` unset.

```bash
cd services/guard/local
wstack/connect-clusters.sh       # the guard's node joins the W-Stack's Docker network
wstack/wstack-local-fixes.sh     # verifier and SD-JWT service releases, CA trust
wstack/public-routes.sh          # nonce, credential and status list routes for the tenant
wstack/expose-verifier.sh        # the verifier's internal API, for the guard's node only
wstack/verifier-profile.sh       # the guard's permission set: one SD-JWT VC with org and roles
```

The guard README's "Against a real W-Stack (level 2)" section explains what each fix is for.

## B4. Point the guard at the W-Stack

```bash
wstack/level2-config.sh ~/guard-level2           # values, policy data and CA for that W-Stack
EXTRA_VALUES=~/guard-level2/values.yaml POLICY_DATA=~/guard-level2/policy-data ./up.sh
```

To go back to level 1, run `./up.sh` without them.

## B5. The end-to-end check with the wallet

```bash
PRESENT_CMD=wstack/wallet-present.sh E2E_HOLDER="$(node test-wallet.js holder)" ./e2e.sh
```

Without `PRESENT_CMD`, the check would play the stub verifier of Part A: on a level 2 guard it stops
and says so. `services/ai-insight-service/orce/local/guard-roles-check.sh` needs it
too, as an absolute path.

Expect `14 passed, 4 skipped`. The skipped cases are those the wallet can't play: a revoked
credential, an untrusted issuer, and therefore the lockout; and the remembered login, which the
check plays with the stub only.

## B6. Log in from a browser

**With walt.id's web wallet**, as a user would: start it and the issuing page, then follow "Show it:
issue, receive, log in" in
[`infrastructure/wstack/local/README.md`](../../../infrastructure/wstack/local/README.md). The login
page's **Open walt.id** button needs nothing more than step B4.

**With the test wallet**, from a terminal:

1. Have the W-Stack issue a credential to the wallet: `wstack/issue.sh '["data_analyst"]'`.
2. Open the UI or the URL of step 5.
3. Right-click **"Open a wallet on this device"** and copy the link.
4. Run `node test-wallet.js present '<link>' '{"roles":["data_analyst"]}'`. Without the roles, the
   wallet presents its newest credential, which after `e2e.sh` has a role the UI doesn't allow.

A phone can't scan the QR code here: the W-Stack has a private address and a local CA.

## After a reboot

The kind clusters restart with Docker, but the port-forward doesn't, and neither does anything
you kept under `/tmp`.

**Level 1:**

```bash
export KUBE_CONTEXT=kind-facis
kubectl --context "$KUBE_CONTEXT" -n guard-local get pods      # all Running after a minute or two
services/guard/local/up.sh                                     # restores the port-forward
```

Then `npm run dev` again for the UI.

**Level 2, the W-Stack first:** start the W-Stack's node before the guard's, so it keeps its
address, then run `infrastructure/wstack/local/resume.sh` (`--check` first shows what it would do).
It handles the following; with a W-Stack installed some other way, do it by hand:

- **OpenBao comes back sealed:** unseal it with your unseal keys. Until then, the services
  that read their credentials from it crash-loop.
- **The secret stores stay invalid:** External Secrets marked its secret stores invalid while
  OpenBao was sealed, and re-checks them only on its back-off. Make it re-check them now, then
  resync the external secrets:
  ```bash
  W="kubectl --context $WSTACK_CONTEXT"
  $W annotate clustersecretstores --all revalidate=$(date +%s) --overwrite
  $W annotate secretstores -A --all revalidate=$(date +%s) --overwrite
  $W get clustersecretstores,secretstores -A                     # all Ready
  for ns in $($W get externalsecrets -A --no-headers -o custom-columns=:.metadata.namespace | sort -u); do
    $W -n "$ns" annotate externalsecrets --all force-sync=$(date +%s) --overwrite
  done
  ```
- **Some deployments stay in crash-loop back-off:** restart those that crash-looped meanwhile
  (`kubectl rollout restart`).
- **The node addresses may have swapped:** check them with
  `docker network inspect $WSTACK_NETWORK`. The W-Stack's hosts are built on `WSTACK_NODE_IP`, so
  if the addresses changed, stop the guard's node, start the W-Stack's, then start the guard's
  again.

Then re-run `level2-config.sh` if its output was under `/tmp`, and re-run `up.sh` with
`EXTRA_VALUES` and `POLICY_DATA` (step B4).
