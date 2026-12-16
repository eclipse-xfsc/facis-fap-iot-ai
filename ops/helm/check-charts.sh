#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# check-charts.sh — the Helm charts under services/*/helm lint and render, with
# their defaults and with their secrets taken from an external store.
#
# For each chart:
#   1. helm lint and helm template with the default values (plus the values a
#      chart requires, set here to placeholders);
#   2. where the chart can render ExternalSecrets: helm lint and helm template
#      in that mode, then for each expected one: it is rendered, it targets the
#      Secret of the same name, the chart renders no Secret of that name next
#      to it, and (where the chart has the workload) a workload reads it;
#      every ExternalSecret of every render gives its Secret its own labels
#      (target.template.metadata.labels, not Helm's managed-by), so that Helm
#      never adopts a Secret the operator owns;
#   3. the setups the chart must refuse are refused, with the expected message;
#   4. the chart still renders when the externalSecrets block is absent, as
#      after `helm upgrade --reuse-values` from an older release.
#
# A chart found under services/*/helm that has no section below fails the run.
#
# Usage: ops/helm/check-charts.sh        (from anywhere; needs helm)
# Exit status: 0 if every check holds, 1 otherwise.
set -u

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "${tmp}"' EXIT
failed=0
checked=()

command -v helm >/dev/null || { echo "helm is required" >&2; exit 1; }
echo "# helm $(helm version --short 2>/dev/null)"
echo

ok()   { echo "ok    $1"; }
fail() { echo "FAIL  $1"; failed=1; }

# why FILE -> the error line of a helm run, or its first lines when there is none
why() {
  local line
  line="$(grep -m 1 -E '^Error|\[ERROR\]' "$1")"
  [ -n "${line}" ] || line="$(head -n 3 "$1" | tr '\n' ' ')"
  echo "${line:-no output}"
}

# objects FILE -> one line per document: KIND NAME TARGET
# (metadata.name, and spec.target.name or "-"), quotes removed, whatever the
# order of the keys in the document. Block-style YAML as helm renders these
# charts; a document whose name it cannot read fails the run in from_store.
objects() {
  awk '
    function unquote(s) { gsub(/^["\047]|["\047]$/, "", s); return s }
    function flush() { if (kind != "") print kind, (name == "" ? "-" : name), (target == "" ? "-" : target) }
    /^---/ { flush(); kind = name = target = ""; section = sub2 = ""; next }
    /^[A-Za-z]/ { section = $1; sub2 = "" }
    /^kind:/ { kind = unquote($2) }
    /^  [A-Za-z]/ { sub2 = $1 }
    section == "metadata:" && /^  name:/ { name = unquote($2) }
    section == "spec:" && sub2 == "target:" && /^    name:/ { target = unquote($2) }
    END { flush() }
  ' "$1"
}

# chart NAME PATH -> starts the section of a chart
chart() {
  name="$1"; path="$2"
  checked+=("${path}")
  [ -f "${root}/${path}/Chart.yaml" ] || fail "${name}: no chart at ${path}"
}

# render LABEL [helm args...] -> writes ${tmp}/LABEL.yaml
render() {
  local label="$1"; shift
  if helm template check "${root}/${path}" "$@" > "${tmp}/${label}.yaml" 2> "${tmp}/${label}.err"; then
    ok "${label}: renders"
    missing="$(own_labels "${tmp}/${label}.yaml" | head -n 3 | tr '\n' ' ')"
    [ -z "${missing}" ] || fail "${label}: an ExternalSecret does not give its Secret its own labels: ${missing}"
  else
    fail "${label}: does not render: $(why "${tmp}/${label}.err")"
    return 1
  fi
}

lint() {
  local label="$1"; shift
  if helm lint "${root}/${path}" "$@" > "${tmp}/${label}.lint" 2>&1; then
    ok "${label}: lints"
  else
    fail "${label}: lint: $(why "${tmp}/${label}.lint")"
  fi
}

# own_labels FILE -> one line per ExternalSecret that does not give its Secret
# its own labels (spec.target.template.metadata.labels, without Helm's
# managed-by label). Without them the operator copies the ExternalSecret's
# labels, Helm's included, and Helm adopts the Secret on a switch back to a
# chart-rendered Secret, then loses it with the ExternalSecret.
own_labels() {
  awk '
    function unquote(s) { gsub(/^["\047]|["\047]:?$/, "", s); sub(/:$/, "", s); return s }
    function flush() {
      if (kind == "ExternalSecret" && entries == 0) print name ": no target.template.metadata.labels"
      else if (kind == "ExternalSecret" && helm) print name ": Helm managed-by label in its template labels"
    }
    /^---/ { flush(); kind = name = ""; entries = helm = inlabels = 0; p1 = p2 = p3 = p4 = ""; next }
    /^[[:space:]]*#/ { next }
    /^kind:/ { kind = unquote($2) }
    /^[A-Za-z"\047]/ { p1 = $1; p2 = p3 = p4 = ""; inlabels = 0 }
    /^  [A-Za-z"\047]/ { p2 = $1; p3 = p4 = ""; inlabels = 0 }
    /^    [A-Za-z"\047]/ { p3 = $1; p4 = ""; inlabels = 0 }
    /^      [A-Za-z"\047]/ { p4 = $1; inlabels = 0 }
    /^        [A-Za-z"\047]/ { inlabels = (p1 == "spec:" && p2 == "target:" && p3 == "template:" && p4 == "metadata:" && $1 == "labels:" && NF == 1) }
    p1 == "metadata:" && /^  name:/ { name = unquote($2) }
    inlabels && /^          [^ ]/ {
      entries++
      key = unquote($1); val = unquote($2)
      if (key == "app.kubernetes.io/managed-by" && val == "Helm") helm = 1
    }
    END { flush() }
  ' "$1"
}

# from_store LABEL NAME... -> each NAME is an ExternalSecret that targets the
# Secret NAME, and no Secret NAME is rendered next to it
from_store() {
  local label="$1" name; shift
  tr -d '\r' < "${tmp}/${label}.yaml" > "${tmp}/${label}.lf"
  objects "${tmp}/${label}.lf" > "${tmp}/${label}.objects"
  if grep -qE '^(Secret|ExternalSecret) - ' "${tmp}/${label}.objects"; then
    fail "${label}: a Secret or ExternalSecret whose name this script cannot read"
  fi
  missing="$(own_labels "${tmp}/${label}.lf" | head -n 3 | tr '\n' ' ')"
  if [ -n "${missing}" ]; then
    fail "${label}: an ExternalSecret does not give its Secret its own labels: ${missing}"
  else
    ok "${label}: every ExternalSecret gives its Secret its own labels"
  fi
  for name in "$@"; do
    if ! grep -qx -- "ExternalSecret ${name} ${name}" "${tmp}/${label}.objects"; then
      fail "${label}: no ExternalSecret ${name} that targets the Secret ${name}"
    elif grep -q -- "^Secret ${name} " "${tmp}/${label}.objects"; then
      fail "${label}: Secret ${name} is rendered next to its ExternalSecret"
    else
      ok "${label}: ${name} comes from the store"
    fi
  done
}

# read_by_workload LABEL NAME... -> a workload of the render (Deployment,
# StatefulSet, DaemonSet, Job, CronJob, Pod) reads the Secret NAME: a
# secretKeyRef or secretRef (inline, or with name on the next line), or a
# secretName. Other ways of writing the reference are not recognised and fail.
read_by_workload() {
  local label="$1" name; shift
  for name in "$@"; do
    if awk -v name="${name}" '
        function unquote(s) { gsub(/["\047]/, "", s); return s }
        /^---/ { skip = 0; prev = ""; next }
        /^kind:/ { kind = unquote($2); skip = (kind !~ /^(Deployment|StatefulSet|DaemonSet|Job|CronJob|Pod)$/) }
        skip || /^ *#/ { next }
        {
          line = unquote($0)
          if (line ~ ("(secretKeyRef|secretRef): *[{] *name: *" name "[ ,}]")) found = 1
          if (line ~ ("^[ -]*secretName: *" name "$")) found = 1
          if (prev ~ /(secretKeyRef|secretRef):$/ && line ~ ("^ *name: *" name "$")) found = 1
          if (line !~ /^ *$/) prev = line
        }
        END { exit found ? 0 : 1 }
      ' "${tmp}/${label}.yaml"; then
      ok "${label}: a workload reads ${name}"
    else
      fail "${label}: no workload reads ${name}"
    fi
  done
}

# refused LABEL TEXT [helm args...] -> rendering fails and says TEXT
refused() {
  local label="$1" text="$2"; shift 2
  if helm template check "${root}/${path}" "$@" > "${tmp}/${label}.out" 2>&1; then
    fail "${label}: rendered, expected a refusal"
  elif ! grep -qF -- "${text}" "${tmp}/${label}.out"; then
    fail "${label}: refused without saying \"${text}\": $(why "${tmp}/${label}.out")"
  else
    ok "${label}: refused"
  fi
}

store=(--set externalSecrets.enabled=true --set externalSecrets.secretStoreRef.name=store)
no_block=(--set externalSecrets=null)

# --- credential-admin (no store mode: an existingSecret or its own Secret) -------
chart credential-admin services/credential-admin/helm/facis-credential-admin
ca=(--set publicUrl=https://admin.example.org
    --set oidc.issuer=https://identity.example.org/realms/facis
    --set keycloak.url=https://identity.example.org
    --set issuer.url=http://issuer.example.org
    --set issuer.origin=https://tenant.example.org
    --set statusList.url=http://status.example.org
    --set statusList.tenant=tenant)
ca_secrets=(--set secrets.clientSecret=placeholder --set secrets.issuerToken=placeholder)
lint   credential-admin "${ca[@]}" "${ca_secrets[@]}"
render credential-admin "${ca[@]}" "${ca_secrets[@]}"
render credential-admin-existing-secret "${ca[@]}" --set existingSecret=credential-admin --set ingress.enabled=true \
  && read_by_workload credential-admin-existing-secret credential-admin
refused credential-admin-http "publicUrl must be https" \
  "${ca[@]}" "${ca_secrets[@]}" --set publicUrl=http://admin.example.org
refused credential-admin-no-secret "secrets.clientSecret is required" "${ca[@]}"
refused credential-admin-no-issuer "issuer.url is required" \
  "${ca[@]}" "${ca_secrets[@]}" --set issuer.url=null

# --- guard --------------------------------------------------------------------
chart guard services/guard/helm/facis-guard
guard=(--set publicUrl=https://login.example.org
       --set loginProvider.verifier.url=http://verifier.example.org
       --set loginProvider.verifier.tenant=tenant
       --set loginProvider.verifier.permissionSet=login
       --set 'loginProvider.statusListOrigins[0]=https://status.example.org'
       --set 'clients[0].clientId=app'
       --set 'clients[0].redirectUris[0]=https://app.example.org/callback')
guard_secrets=(--set hydra.systemSecret=0123456789abcdef0123456789abcdef --set postgres.password=placeholder)
guard_store=("${store[@]}"
       --set externalSecrets.hydra.remoteKey=guard/hydra
       --set externalSecrets.postgres.remoteKey=guard/postgres
       --set externalSecrets.loginProvider.remoteKey=guard/login)
lint   guard "${guard[@]}" "${guard_secrets[@]}"
render guard "${guard[@]}" "${guard_secrets[@]}"
render guard-no-block "${guard[@]}" "${guard_secrets[@]}" "${no_block[@]}"
lint   guard-store "${guard[@]}" "${guard_store[@]}"
render guard-store "${guard[@]}" "${guard_store[@]}" \
  && from_store guard-store check-facis-guard-hydra check-facis-guard-postgres check-facis-guard-login \
  && read_by_workload guard-store check-facis-guard-hydra check-facis-guard-postgres check-facis-guard-login
render guard-store-hydra-only "${guard[@]}" "${guard_secrets[@]}" "${store[@]}" --set externalSecrets.hydra.remoteKey=guard/hydra \
  && from_store guard-store-hydra-only check-facis-guard-hydra
refused guard-store-no-name "externalSecrets.secretStoreRef.name is required" \
  "${guard[@]}" "${guard_secrets[@]}" --set externalSecrets.enabled=true --set externalSecrets.hydra.remoteKey=guard/hydra
refused guard-store-no-key "externalSecrets.enabled needs a remoteKey" \
  "${guard[@]}" "${guard_secrets[@]}" "${store[@]}"
refused guard-store-unknown-entry "externalSecrets.login is not an entry of this chart" \
  "${guard[@]}" "${guard_secrets[@]}" "${store[@]}" --set externalSecrets.login.remoteKey=guard/login
refused guard-store-same-secret "is also the Secret of" \
  "${guard[@]}" "${guard_store[@]}" --set existingSecrets.hydra=shared --set existingSecrets.postgres=shared
refused guard-dsn-without-password "postgres.password is required to build Hydra's dsn" \
  "${guard[@]}" "${store[@]}" --set hydra.systemSecret=0123456789abcdef0123456789abcdef \
  --set externalSecrets.postgres.remoteKey=guard/postgres

# --- AI Insight UI ------------------------------------------------------------
chart ai-insight-ui services/ai-insight-ui/helm/facis-ai-insight-ui
ui_store=("${store[@]}" --set llmSecret.create=false --set externalSecrets.llm.remoteKey=ai-insight/llm)
lint   ai-insight-ui
render ai-insight-ui
render ai-insight-ui-no-block "${no_block[@]}"
lint   ai-insight-ui-store "${ui_store[@]}"
render ai-insight-ui-store "${ui_store[@]}" \
  && from_store ai-insight-ui-store orce-llm-secrets
refused ai-insight-ui-store-and-secret "needs llmSecret.create=false" \
  "${store[@]}" --set externalSecrets.llm.remoteKey=ai-insight/llm
refused ai-insight-ui-store-no-name "externalSecrets.secretStoreRef.name is required" \
  --set llmSecret.create=false --set externalSecrets.enabled=true --set externalSecrets.llm.remoteKey=ai-insight/llm
refused ai-insight-ui-store-no-key "externalSecrets.llm.remoteKey is required" \
  "${store[@]}" --set llmSecret.create=false

# --- DSP connector --------------------------------------------------------------
chart dsp-connector services/dsp-connector/helm/facis-dsp-connector
dsp_secrets=(--set dsp.hmacSecret=placeholder --set dsp.pg.password=placeholder --set dedicatedOrce.adminToken=placeholder)
dsp_store=("${store[@]}"
       --set dsp.renderSecret=false --set dedicatedOrce.renderAdminSecret=false
       --set externalSecrets.dspSecrets.remoteKey=dsp/secrets
       --set externalSecrets.orceAdmin.remoteKey=dsp/orce-admin)
lint   dsp-connector "${dsp_secrets[@]}"
render dsp-connector "${dsp_secrets[@]}"
render dsp-connector-no-block "${dsp_secrets[@]}" "${no_block[@]}"
lint   dsp-connector-store "${dsp_store[@]}"
render dsp-connector-store "${dsp_store[@]}" \
  && from_store dsp-connector-store check-facis-dsp-connector-dsp-secrets check-facis-dsp-connector-orce-admin \
  && read_by_workload dsp-connector-store check-facis-dsp-connector-dsp-secrets check-facis-dsp-connector-orce-admin
refused dsp-connector-store-and-secret "needs dsp.renderSecret=false" \
  "${dsp_secrets[@]}" "${store[@]}" --set externalSecrets.dspSecrets.remoteKey=dsp/secrets
refused dsp-connector-store-no-key "externalSecrets.dspSecrets.remoteKey is required" \
  "${store[@]}" --set dsp.renderSecret=false --set dedicatedOrce.adminToken=placeholder

# --- SFTP ingestion -------------------------------------------------------------
chart sftp-ingestion services/sftp-ingestion-service/helm/facis-sftp-ingestion
sftp_store=("${store[@]}"
       --set sftp.renderSecret=false --set orcePodEnv.renderSecret=false
       --set externalSecrets.credentials.remoteKey=sftp/credentials
       --set externalSecrets.orcePodEnv.remoteKey=sftp/orce-env)
lint   sftp-ingestion
render sftp-ingestion
render sftp-ingestion-no-block "${no_block[@]}"
lint   sftp-ingestion-store "${sftp_store[@]}"
render sftp-ingestion-store "${sftp_store[@]}" \
  && from_store sftp-ingestion-store check-facis-sftp-ingestion-credentials facis-sftp-orce-env \
  && read_by_workload sftp-ingestion-store check-facis-sftp-ingestion-credentials
refused sftp-ingestion-store-no-key "externalSecrets.credentials.remoteKey is required" \
  "${store[@]}" --set sftp.renderSecret=false

# --- industrial ingestion -------------------------------------------------------
chart industrial-ingestion services/industrial-ingestion-service/helm/facis-industrial-ingestion
industrial_store=("${store[@]}" --set orcePodEnv.renderSecret=false --set externalSecrets.orcePodEnv.remoteKey=industrial/orce-env)
lint   industrial-ingestion
render industrial-ingestion
render industrial-ingestion-no-block "${no_block[@]}"
lint   industrial-ingestion-store "${industrial_store[@]}"
render industrial-ingestion-store "${industrial_store[@]}" \
  && from_store industrial-ingestion-store facis-industrial-orce-env
refused industrial-ingestion-store-no-key "externalSecrets.orcePodEnv.remoteKey is required" \
  "${store[@]}" --set orcePodEnv.renderSecret=false

# --- simulation (renders no Secret and has no store mode) ------------------------
chart simulation services/simulation/helm/facis-simulation
lint   simulation
render simulation

# --- every chart of the repository has a section above ---------------------------
for found in "${root}"/services/*/helm/*/Chart.yaml; do
  [ -f "${found}" ] || continue
  found="${found#"${root}"/}"; found="${found%/Chart.yaml}"
  known=0
  for path in "${checked[@]}"; do [ "${path}" = "${found}" ] && known=1; done
  [ "${known}" = "1" ] || fail "${found}: a chart with no section in this script"
done

echo
if [ "${failed}" = "0" ]; then
  echo "PASS: ${#checked[@]} charts lint and render with their defaults; the 5 that can take secrets from a store also do in that mode."
  exit 0
fi
echo "FAILED: see the FAIL lines above."
exit 1
