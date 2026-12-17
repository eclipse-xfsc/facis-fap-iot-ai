#!/usr/bin/env bash
# verify-deny.sh — evidence that the W-Stack network policies hold. Re-runnable.
#
# Policy: only the W-Stack namespace, the gateway and the platform's named
# callers reach the W-Stack's services and NATS (README.md). This scan checks
# it from inside the cluster:
#
#   from a pod in a NEW namespace (a stranger):
#     - the Kubernetes API answers (so the stranger can reach the cluster at all)
#     - HTTP to the W-Stack's services is blocked: verifier, signer, storage,
#       retrieval, issuance, status list, well-known, pre-authorization bridge
#     - a NATS publish is refused
#   from a pod in the W-Stack namespace (so that "blocked" is not a dead service):
#     - the same HTTP calls connect
#     - the same NATS publish succeeds
#   optionally, public URLs still answer from the stranger pod (--public-url).
#
# A call counts as blocked only when the connection is never made and times
# out. "Connection refused" means the service has no ready pod, a slow answer
# after a connection is still a connection, and a failed kubectl exec means
# nothing was tried: none of them proves a block, so the scan fails.
#
# Usage:
#   infrastructure/networkpolicy/verify-deny.sh --context <kube context> [options]
#
#   --context NAME            required: the cluster to scan. There is no default,
#                             so the scan never runs against the current context
#                             by accident.
#   --wstack-namespace NS     default ocm-wstack
#   --nats-url URL            default nats://nats.infrastructure.svc:4222
#   --target NAME=HOST:PORT   a service to scan; repeatable. Given once or
#                             more, it replaces the defaults: the eight services
#                             above, in the W-Stack namespace, on 8080.
#   --public-url URL          a public URL that must still answer from the
#                             stranger pod with a status below 500 (a 5xx is
#                             what a proxy returns when its backend is blocked);
#                             repeatable. Name one route that goes through the
#                             gateway (Envoy), such as /api/status/<list>.
#   --image IMAGE             probe image: needs sh, curl and the nats CLI.
#   --timeout SECONDS         per call, default 5
#
# What it changes in the cluster: it creates one namespace and one pod in it,
# and one pod in the W-Stack namespace, and deletes all three on exit.
#
# Exit status: 0 if every check holds, 1 if one does not, 2 on a usage or setup
# error.
set -u
# SPDX-License-Identifier: Apache-2.0

CONTEXT=""
WSTACK_NS="ocm-wstack"
NATS_URL="nats://nats.infrastructure.svc:4222"
PUBLIC_URLS=()
# natsio/nats-box 0.18.0: sh, curl and the nats CLI. Pinned by digest.
IMAGE="natsio/nats-box:0.18.0@sha256:abdc9f9f0120bb8adfbf674eb037d1551db55356eb198b7bd4ffed377f6950a6"
TIMEOUT=5
TARGETS=()

usage() { sed -n '2,/^set -u$/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --context|--wstack-namespace|--nats-url|--target|--public-url|--image|--timeout)
      if [ $# -lt 2 ] || [ -z "$2" ] || [ "${2#-}" != "$2" ]; then
        echo "$1 needs a value" >&2; exit 2
      fi
      case "$1" in
        --context) CONTEXT="$2" ;;
        --wstack-namespace) WSTACK_NS="$2" ;;
        --nats-url) NATS_URL="$2" ;;
        --target) TARGETS+=("$2") ;;
        --public-url) PUBLIC_URLS+=("$2") ;;
        --image) IMAGE="$2" ;;
        --timeout) TIMEOUT="$2" ;;
      esac
      shift 2 ;;
    *) echo "unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

[ -n "$CONTEXT" ] || { echo "--context is required" >&2; exit 2; }
[ -n "$WSTACK_NS" ] || { echo "--wstack-namespace must not be empty" >&2; exit 2; }
case "$TIMEOUT" in ''|*[!0-9]*) echo "--timeout must be a number of seconds" >&2; exit 2 ;; esac
TIMEOUT=$((10#$TIMEOUT))
[ "$TIMEOUT" -ge 1 ] && [ "$TIMEOUT" -le 120 ] || { echo "--timeout must be between 1 and 120 seconds" >&2; exit 2; }

if [ ${#TARGETS[@]} -eq 0 ]; then
  TARGETS=(
    "verifier=credential-verification-service.${WSTACK_NS}.svc:8080"
    "signer=signer.${WSTACK_NS}.svc:8080"
    "storage=storage-service.${WSTACK_NS}.svc:8080"
    "retrieval=credential-retrieval-service.${WSTACK_NS}.svc:8080"
    "issuance=issuance-service.${WSTACK_NS}.svc:8080"
    "status-list=status-list-service.${WSTACK_NS}.svc:8080"
    "well-known=well-known-service.${WSTACK_NS}.svc:8080"
    "pre-auth=pre-authorization-bridge-service.${WSTACK_NS}.svc:8080"
  )
fi
for t in "${TARGETS[@]}"; do
  case "$t" in
    ?*=?*:?*) ;;
    *) echo "--target must be NAME=HOST:PORT, got: $t" >&2; exit 2 ;;
  esac
done

command -v kubectl >/dev/null || { echo "kubectl is required" >&2; exit 2; }
K=(kubectl --context "$CONTEXT")
"${K[@]}" get namespace "$WSTACK_NS" >/dev/null 2>&1 \
  || { echo "namespace $WSTACK_NS not found in context $CONTEXT" >&2; exit 2; }

RUN="np-verify-$(date +%s)-$$"
# The probe pods end on their own even if this script is killed before cleanup:
# long enough for every call of the scan, at the longest timeout.
LIFETIME=$(( 120 + TIMEOUT * 4 * (${#TARGETS[@]} + ${#PUBLIC_URLS[@]} + 2) ))
STRANGER_NS="$RUN"
POD="$RUN"

cleanup() {
  "${K[@]}" delete pod "$POD" -n "$WSTACK_NS" --ignore-not-found --wait=false >/dev/null 2>&1
  "${K[@]}" delete namespace "$STRANGER_NS" --ignore-not-found --wait=false >/dev/null 2>&1
}
trap cleanup EXIT
trap 'exit 2' INT TERM

start_probe() { # start_probe NAMESPACE
  "${K[@]}" run "$POD" -n "$1" --image="$IMAGE" --restart=Never \
    --labels="app.kubernetes.io/name=np-verify" --command -- sleep "$LIFETIME" >/dev/null
}

echo "# W-Stack network policy scan — context ${CONTEXT}, namespace ${WSTACK_NS}"
echo "# $(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "# policies in ${WSTACK_NS}: $("${K[@]}" get networkpolicy -n "$WSTACK_NS" --no-headers 2>/dev/null | wc -l | tr -d ' ')"
echo

"${K[@]}" create namespace "$STRANGER_NS" >/dev/null || { echo "cannot create namespace $STRANGER_NS" >&2; exit 2; }
start_probe "$STRANGER_NS" || { echo "cannot start the probe pod in $STRANGER_NS" >&2; exit 2; }
start_probe "$WSTACK_NS" || { echo "cannot start the probe pod in $WSTACK_NS" >&2; exit 2; }
for ns in "$STRANGER_NS" "$WSTACK_NS"; do
  "${K[@]}" wait pod "$POD" -n "$ns" --for=condition=Ready --timeout=120s >/dev/null \
    || { echo "the probe pod in $ns did not become ready" >&2; exit 2; }
done

# http_probe NAMESPACE URL -> prints "connected <http status>", "blocked" (no
# connection was made and it timed out), "refused" (nothing listens) or
# "error <exit code>" (anything else, a failed kubectl exec included).
http_probe() {
  local out code connects rc
  out=$("${K[@]}" exec "$POD" -n "$1" -- \
    curl -sk -o /dev/null -w '%{http_code} %{num_connects}' \
    --connect-timeout "$TIMEOUT" --max-time "$((TIMEOUT * 2))" "$2" 2>/dev/null)
  rc=$?
  code="${out%% *}"; connects="${out##* }"
  case "$out" in [0-9][0-9][0-9]" "[0-9]*) ;; *) echo "error $rc"; return ;; esac
  if [ "$code" != "000" ]; then echo "connected $code"
  elif [ "$connects" != "0" ]; then echo "connected (no answer)"
  elif [ "$rc" = "28" ]; then echo "blocked"
  elif [ "$rc" = "7" ]; then echo "refused"
  else echo "error $rc"
  fi
}

# nats_probe NAMESPACE -> "published", "blocked" (the connection timed out),
# "refused" (nothing listens) or "error" (anything else, a failed exec included)
nats_probe() {
  local out
  if out=$("${K[@]}" exec "$POD" -n "$1" -- \
      nats --server "$NATS_URL" --timeout "${TIMEOUT}s" pub np.verify.probe scan 2>&1); then
    echo "published"
  else
    case "$out" in
      *"i/o timeout"*) echo "blocked" ;;
      *"connection refused"*) echo "refused" ;;
      *) echo "error" ;;
    esac
  fi
}

PASS=1
fail() { echo "FAIL: $1"; PASS=0; }

printf '%-11s %-58s %-18s %s\n' "service" "address" "from a stranger" "from the W-Stack namespace"

# Control: the stranger must reach the cluster, or every "blocked" below would
# only mean that the stranger itself is cut off (its own egress, or DNS).
control=$(http_probe "$STRANGER_NS" "https://kubernetes.default.svc/version")
printf '%-11s %-58s %-18s %s\n' "control" "kubernetes.default.svc:443" "$control" "-"
case "$control" in
  connected*) ;;
  *) fail "control: the stranger pod cannot reach the Kubernetes API ($control); no block below can be trusted" ;;
esac

for t in "${TARGETS[@]}"; do
  name="${t%%=*}"; addr="${t#*=}"
  outside=$(http_probe "$STRANGER_NS" "http://${addr}/")
  inside=$(http_probe "$WSTACK_NS" "http://${addr}/")
  printf '%-11s %-58s %-18s %s\n' "$name" "$addr" "$outside" "$inside"
  case "$inside" in
    connected*) ;;
    *) fail "$name: no connection from inside the W-Stack namespace ($inside), so a block from outside proves nothing" ;;
  esac
  case "$outside" in
    blocked) ;;
    connected*) fail "$name: a pod of another namespace reached the service" ;;
    *) fail "$name: inconclusive from outside ($outside)" ;;
  esac
done

nats_outside=$(nats_probe "$STRANGER_NS")
nats_inside=$(nats_probe "$WSTACK_NS")
printf '%-11s %-58s %-18s %s\n' "nats" "$NATS_URL" "$nats_outside" "$nats_inside"
[ "$nats_inside" = "published" ] || fail "nats: the publish from inside the W-Stack namespace failed, so a failure from outside proves nothing"
case "$nats_outside" in
  blocked) ;;
  published) fail "nats: a pod of another namespace published a message" ;;
  *) fail "nats: inconclusive from outside ($nats_outside)" ;;
esac

for url in ${PUBLIC_URLS[@]+"${PUBLIC_URLS[@]}"}; do
  public=$(http_probe "$STRANGER_NS" "$url")
  printf '%-11s %-58s %-18s %s\n' "public" "$url" "$public" "-"
  case "$public" in
    "connected "[1-4]*) ;;
    *) fail "public: $url does not answer as before ($public)" ;;
  esac
done

echo
if [ "$PASS" = "1" ]; then
  echo "PASS: the W-Stack's services and NATS are closed to other namespaces and open to the W-Stack's own."
  exit 0
fi
exit 1
