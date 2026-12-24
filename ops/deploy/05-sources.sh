#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# 05-sources.sh: checks the sources the later steps install from, and prepares what they need
# from upstream. Local only, no cluster access, idempotent.
#
#   - this checkout (REPO): clean, so that what is deployed is a commit;
#   - DEP_DIR: eclipse-xfsc/deployment at the commit in the header of
#     infrastructure/wstack/wstack-images.cluster.lock.tsv, without local changes;
#   - ${FACIS_SITE}/out/wstack/charts: copies of the two upstream charts the cluster needs
#     changed (Cassandra, Envoy), with the patches of infrastructure/wstack/cluster/patches;
#   - ${FACIS_SITE}/out/wstack/xfsc-keycloak-nats-listener.jar: the Keycloak provider of
#     22-keycloak-nats.sh, taken from the XFSC Keycloak image, checked by its digest.
#
#   05-sources.sh            check and prepare
#   ALLOW_DIRTY=1 05-sources.sh   accept local changes in REPO (a rehearsal, not an installation)

. "$(dirname "$0")/lib.sh"
load_config

LOCK="${REPO}/infrastructure/wstack/wstack-images.cluster.lock.tsv"
PATCHES="${REPO}/infrastructure/wstack/cluster/patches"
OUT="${SITE}/out/wstack"
DEP_SRC="${DEP_SRC:-https://github.com/eclipse-xfsc/deployment.git}"
# the provider jar, inside the XFSC Keycloak image (amd64 manifest), built for Keycloak 26.4
KC_IMAGE="node-654e3bca7fbeeed18f81d7c7.ps-xaas.io/dev-ops/keycloak:1.0.22@sha256:7bf1492e5ba34888a49de2ee3ae3bdf48924edc1d9ea6a93e49ea610fa222312"
JAR_PATH="opt/keycloak/providers/xfsc-keycloak-nats-listener.jar"
JAR_SHA=5a8de1af4c7979247a5171bed2834b6d7cae6f61fe914becdb42b8e387fdce2b

step "this checkout"
if [ -n "$(git -C "${REPO}" status --porcelain)" ]; then
  [ "${ALLOW_DIRTY:-0}" = 1 ] || die "${REPO} has local changes: commit them, or ALLOW_DIRTY=1 for a rehearsal"
  warn "${REPO} has local changes (ALLOW_DIRTY=1): this is not an installation of a commit"
fi
ok "${REPO} at $(git -C "${REPO}" rev-parse --short HEAD)"

step "eclipse-xfsc/deployment"
need_file "${LOCK}"
DEP_PIN="$(head -1 "${LOCK}" | grep -oE '@ [0-9a-f]{40}' | cut -c3-)"
[ -n "${DEP_PIN}" ] || die "no commit in the header of ${LOCK}"
: "${DEP_DIR:?set DEP_DIR in site.env}"
if [ ! -d "${DEP_DIR}/.git" ]; then
  git clone -q --no-checkout "${DEP_SRC}" "${DEP_DIR}"
fi
git -C "${DEP_DIR}" cat-file -e "${DEP_PIN}^{commit}" 2>/dev/null || git -C "${DEP_DIR}" fetch -q origin
git -C "${DEP_DIR}" checkout -q --detach "${DEP_PIN}"
[ -z "$(git -C "${DEP_DIR}" status --porcelain)" ] || die "${DEP_DIR} has local changes: the charts must be the pinned ones"
ok "${DEP_DIR} at ${DEP_PIN:0:7}"

step "patched charts in ${OUT}/charts"
install -d -m 700 "${OUT}"
prep() {   # prep CHART_PATH PATCH: a fresh copy of the chart, then the patch
  local src="$1" patch="$2" dst="${OUT}/charts/$(basename "$1")" tmp
  need_file "${patch}"
  tmp="$(mktemp -d "${OUT}/.chart.XXXXXX")"
  mkdir -p "${tmp}/$(dirname "${src}")"
  cp -r "${DEP_DIR}/${src}" "${tmp}/${src}"
  ( cd "${tmp}" && patch -s -p1 < "${patch}" ) || die "${patch##*/} does not apply to ${src} at ${DEP_PIN:0:7}"
  install -d "${OUT}/charts"
  if [ -d "${dst}" ]; then mv "${dst}" "${tmp}/previous"; fi
  mv "${tmp}/${src}" "${dst}"
  rm -rf "${tmp}"   # the temporary copy, and the previous one
  ok "${dst##*/}: ${patch##*/}"
}
prep INFRA/storage/cassandra "${PATCHES}/cassandra-heap-and-probe-timeouts.patch"
prep INFRA/network/envoy "${PATCHES}/envoy-external-traffic-policy.patch"
helm dependency build "${OUT}/charts/envoy" >/dev/null || die "helm dependency build failed for the Envoy chart"

step "Keycloak NATS listener"
JAR="${OUT}/xfsc-keycloak-nats-listener.jar"
if ! { [ -s "${JAR}" ] && echo "${JAR_SHA}  ${JAR}" | sha256sum -c --quiet - 2>/dev/null; }; then
  if command -v crane >/dev/null; then
    crane export --platform linux/amd64 "${KC_IMAGE}" - | tar -xOf - "${JAR_PATH}" > "${JAR}.part"
  elif command -v podman >/dev/null || command -v docker >/dev/null; then
    rt="$(command -v podman || command -v docker)"; c="facis-kc-jar-$$"
    "${rt}" create --platform linux/amd64 --name "${c}" "${KC_IMAGE}" >/dev/null
    "${rt}" cp "${c}:/${JAR_PATH}" "${JAR}.part"; "${rt}" rm "${c}" >/dev/null
  else
    die "crane, podman or docker is needed to take the jar from ${KC_IMAGE}"
  fi
  echo "${JAR_SHA}  ${JAR}.part" | sha256sum -c --quiet - || die "the jar's digest is not ${JAR_SHA}"
  mv "${JAR}.part" "${JAR}"
fi
ok "${JAR}"
