#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Level 2 of the guard's local test: has the W-Stack issue a role credential to
# the test wallet, then lets test-wallet.js receive it (OID4VCI). The offer comes
# from the local W-Stack's test issuer (infrastructure/wstack/local/issuer), whose
# credentials are named after their role ("Data analyst role credential").
# With ISSUE_CONFIGURATION, it comes from another issuing plugin instead (NATS,
# issue.request), through a short-lived pod in the W-Stack's namespace.
#
# Usage: issue.sh <roles-json>        e.g. issue.sh '["data_analyst"]'
# Env:   WSTACK_CONTEXT (required: the W-Stack cluster), NS (default ocm-wstack),
#        TENANT, GROUP (default), ORG_DID (the credential's organisation),
#        ISSUE_CONFIGURATION (another plugin: its configuration that yields an
#        SD-JWT VC), ISSUE_SUBJECT (its NATS subject), NATS_URL,
#        WALLET_FILE and NODE_EXTRA_CA_CERTS (as test-wallet.js)
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
roles="${1:?usage: issue.sh <roles-json>}"
ctx="${WSTACK_CONTEXT:?set WSTACK_CONTEXT (kubectl context of the W-Stack cluster)}"
ns="${NS:-ocm-wstack}"
claims="$(jq -cn --argjson r "${roles}" --arg o "${ORG_DID:?set ORG_DID}" \
    '{org_did: $o, roles: $r, purposes: ["analytics", "ai_insight"], name: "Local Test", email: "local.test@example.org", given_name: "Local", family_name: "Test"}')"
# POST to the test issuer's offers, with its API token when ISSUER_API_TOKEN_FILE
# names one: the header is read from a file descriptor, never on the command line
issuer_post() { # url, body on stdin
    if [ -n "${ISSUER_API_TOKEN_FILE:-}" ] && [ "${ISSUER_API_TOKEN_FILE}" != off ]; then
        curl -s --max-time 45 -X POST --data @- \
            -H @<(printf 'Authorization: Bearer %s\n' "$(tr -d '[:space:]' < "${ISSUER_API_TOKEN_FILE}")") "$1"
    else
        curl -s --max-time 45 -X POST --data @- "$1"
    fi
}
if [ -z "${ISSUE_CONFIGURATION:-}" ]; then
    kubectl --context "${ctx}" -n "${ns}" get svc local-issuer >/dev/null 2>&1 || {
        echo "no test issuer in ${ns}: deploy it with infrastructure/wstack/local/issuer/deploy.sh (or set ISSUE_CONFIGURATION)" >&2; exit 1; }
    port=28085
    kubectl --context "${ctx}" -n "${ns}" port-forward svc/local-issuer "${port}:8080" >/dev/null 2>&1 & pf=$!
    trap 'kill ${pf} 2>/dev/null || true' EXIT
    for _ in $(seq 1 20); do curl -s -o /dev/null "http://127.0.0.1:${port}/healthz" && break; sleep 0.5; done
    reply="$(jq -n --argjson r "${roles}" --argjson c "${claims}" '{roles: $r, claims: $c}' \
        | issuer_post "http://127.0.0.1:${port}/offers")"
    offer="$(jq -r '.offer // empty' <<<"${reply}" 2>/dev/null || true)"
    [ -n "${offer}" ] || { echo "the issuer returned no offer: ${reply}" >&2; exit 1; }
    node "${here}/test-wallet.js" receive "${offer}"
    exit 0
fi
script='const nats = require("nats");
const ce = (type, data) => JSON.stringify({ specversion: "1.0", id: "i-" + Date.now(), source: "guard-local-test", type, datacontenttype: "application/json", time: new Date().toISOString(), data });
(async () => {
  const nc = await nats.connect({ servers: process.env.NATS_URL });
  const ev = ce("org.eclipse.xfsc.ocm.issuer.issue.request.v1", { tenant_id: process.env.TENANT, request_id: "g-" + Date.now(), group_id: process.env.GROUP,
    identifier: process.env.CONF, payload: JSON.parse(process.env.CLAIMS) });
  const r = await nc.request(process.env.SUBJECT, ev, { timeout: 45000 });
  const d = JSON.parse(Buffer.from(r.data).toString("utf8")).data || {};
  if (!d.offer) { console.error("no offer: " + JSON.stringify(d).slice(0, 300)); process.exit(1); }
  console.log("OFFER " + d.offer.credential_offer);
  await nc.close();
})().catch((e) => { console.error(e.message); process.exit(1); });'
offer="$(kubectl --context "${ctx}" -n "${ns}" run "guard-issue-$(date +%s)" --rm -i --quiet --restart=Never \
    --image=node:22.22.0-alpine3.23@sha256:e4bf2a82ad0a4037d28035ae71529873c069b13eb0455466ae0bc13363826e34 \
    --env="NATS_URL=${NATS_URL:-nats://nats.infrastructure.svc.cluster.local:4222}" --env="TENANT=${TENANT:-connector}" \
    --env="GROUP=${GROUP:-default}" --env="CONF=${ISSUE_CONFIGURATION}" \
    --env="SUBJECT=${ISSUE_SUBJECT:-issuer.dummycontentsigner.request}" --env="CLAIMS=${claims}" --env="SCRIPT=${script}" \
    --command -- sh -c 'cd /tmp && npm install --silent --no-audit --no-fund nats@2.29.3 >/dev/null 2>&1 && node -e "$SCRIPT"' \
    | sed -n 's/^OFFER //p')"
[ -n "${offer}" ] || { echo "the issuer returned no offer" >&2; exit 1; }
node "${here}/test-wallet.js" receive "${offer}"
