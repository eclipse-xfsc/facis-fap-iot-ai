<!-- SPDX-License-Identifier: Apache-2.0 -->
# W-Stack network policies

Ingress network policies for the OCM W-Stack's namespaces: they decide which
pods and addresses reach the W-Stack's services and its NATS
([flows, trust boundary TB3](../../docs/architecture/icam-flows.md)).

This directory holds the policies, and the scan that checks them.

```
infrastructure/networkpolicy/
├── README.md                              (this file)
├── chart/                                 the policies, every name and label a value
├── values-local.yaml                      values of the local setup
├── values-shared-cluster.example.yaml     example: callers in the same cluster
├── identity-ingress.yaml                  GENERATED from the chart and values-local.yaml
├── render.sh                              regenerates identity-ingress.yaml, or checks it
└── verify-deny.sh                         evidence scan: exits 0 when the policies hold
```

## What the policies allow

All of them are ingress policies. Nothing is allowed into the W-Stack namespace
except:

| From | To | Port |
|---|---|---|
| Pods of the W-Stack namespace itself | every W-Stack pod | any |
| The gateway's proxy pods (wallets, counterparties) | issuance, retrieval, verifier, status list, well-known, pre-authorization bridge, crypto provider, cert-manager's HTTP-01 solver (locally also the demo issuing plugin and the test issuer) | the service's port |
| **The guard** (login provider) | verifier | 8080 |
| **The DSP connector** | crypto provider, storage, retrieval | 8080 |
| Other sources named in values (locally: the ingress-nginx controller) | the services they name (locally: crypto provider, for `did.json`) | the service's port, or the entry's `ports` |

NATS, in its own namespace, accepts client connections from the W-Stack
namespace and from the pods listed in `nats.clients`, on its client port; the
policy does not filter subjects. Its monitoring port is closed unless
`nats.monitoring` names someone.

A source in the same cluster is always a namespace **and** pod labels. The
chart refuses a whole namespace, empty label maps, an address range shorter
than /8 (IPv4) or /32 (IPv6), and two rules with the same name.

A policy opens a port, not a path: which paths of a service a source sees is
decided by the tenant's routes and by the ingress rules, not here.

Not gateway backends: storage, policy, the SD-JWT service and the demo offering
bootstrap.

The databases (Cassandra, PostgreSQL, Redis) and OpenBao are selected by their
own policies (`datastores` in the chart's values): the W-Stack namespace's pods,
plus the store's `extraCallers`, may connect to them, on the store's port, so
a stranger pod cannot reach them (NEG-NET-003). `extraCallers` is a list of
`{namespace, podLabels}`; without `podLabels` the whole namespace is allowed.
OpenBao allows its own namespace by default: the operator, the provisioner and
the Postgres credential synchronisation job run there. A store installed in
another namespace than the W-Stack's needs its `namespace` set: empty means the
W-Stack namespace, and a policy created there for a store that is not selects
nothing, silently. Egress is not restricted, here or on the platform's own
pods.

NATS subject permissions are a NATS server setting, not a NetworkPolicy: the
chart opens the client port to the named namespaces, and per-subject
permissions are configured in the NATS deployment itself (upstream W-Stack,
NEG-NET-004).

## Local setup

`infrastructure/wstack/local` applies `identity-ingress.yaml` when it finds it.
By hand:

```bash
kubectl --context kind-wstack apply -f infrastructure/networkpolicy/identity-ingress.yaml
infrastructure/networkpolicy/verify-deny.sh --context kind-wstack
kubectl --context kind-wstack delete -f infrastructure/networkpolicy/identity-ingress.yaml   # roll back
```

The local file names the callers by `172.16.0.0/12`, the range Docker takes its
networks from by default: the platform runs in another kind cluster and reaches
the W-Stack from that cluster's node. The range is wide on purpose, so the file
works on most machines: it contains every container on the Docker host, the
W-Stack's own node included, but not the pods of the W-Stack cluster. On a
machine whose Docker networks come from another range (custom
`default-address-pools`, or more networks than the default pools hold), set the
range in `values-local.yaml` and render again.

The local scripts' policies admit nothing these don't.

After a change to the chart or to `values-local.yaml`:

```bash
infrastructure/networkpolicy/render.sh           # rewrites identity-ingress.yaml
infrastructure/networkpolicy/render.sh --check   # what CI runs
```

## Another cluster

Write a values file for it and render the chart; nothing in the templates
changes.

```bash
helm template wstack-policies infrastructure/networkpolicy/chart -f <values> \
  | kubectl --context <the W-Stack cluster> apply -f -
```

What to set:

- **The callers.** Each enabled caller needs a `from`; rendering fails and
  names the caller when it is empty.
  - The platform runs in **another cluster**: `from.ipBlocks`, the addresses the
    W-Stack sees its traffic arrive from (the other cluster's nodes or its
    egress address). Keep the range as narrow as the network allows.
  - The platform runs in **the same cluster**: `from.namespace` and
    `from.podLabels` (see `values-shared-cluster.example.yaml`). This is the
    tighter of the two.
  - A caller that is not deployed: `enabled: false`.
- **Names that differ.** `wstack.namespace`, `nats.namespace`, the gateway's
  namespace and labels, and `services.<name>.podLabels` / `.port`. Helm merges
  label maps with the defaults instead of replacing them: set each default key
  you do not want to `null` (example at the top of `chart/values.yaml`). One
  known case: the status list chart labels its pods with the release name only,
  `status-list-service-chart` under Argo CD (the default) and
  `status-list-service` in the local setup.
- **Everything else that lives in, or talks to, the W-Stack namespace.** The
  default-deny closes every pod of the namespace, not only the W-Stack's
  services. A workload installed there (for example a Keycloak or an
  application ORCE of an Easy Stack Builder module), an in-cluster consumer of
  the W-Stack's services or of NATS, and a metrics scraper (port 2112 of the
  crypto provider and the policy service) each need an entry: in `services` and
  `gateway.extraBackends`, in `callers` or `extraIngress` (with `ports` for
  another port), or in `nats.clients`.
- **A second W-Stack namespace** (another tenant on the same cluster): one
  release per namespace, each with its own `wstack.namespace` and `namePrefix`.
  The NATS policy admits the one W-Stack namespace of its release and takes its
  name from the prefix, so two releases with the same prefix would write the
  same policy in NATS's namespace.

Then run the scan against that cluster, and the platform's own checks. In the
W-Stack namespace, a label that selects no pod does not open anything: it
leaves its rule without effect, so the gateway or the caller it was written for
is blocked. **NATS is the exception:** its namespace has no default-deny (it
holds the databases and the gateway), so a `nats.podLabels` that matches no
pod leaves the NATS policy without effect. The scan shows both: the namespace
and NATS closed to a stranger. A login and a DSP request show the callers still
get in.

The policies carry their own namespaces, so `helm template … | kubectl apply`
works from any namespace. `kubectl apply` does not remove a policy that a later
version no longer renders: delete it by name, or install the chart with
`helm install`, which does. Helm refuses to take over policies that were first
applied with `kubectl`: delete those first.

An address range is checked for shape and width (at least /8 for IPv4, /32 for
IPv6), not for what it contains: keep it clear of the W-Stack cluster's own pod
and Service ranges, which the rule would otherwise admit as the caller.

## The scan

```bash
infrastructure/networkpolicy/verify-deny.sh --context <kube context> \
  [--public-url https://<tenant host>/api/status/<list>] \
  [--public-url https://<tenant host>/.well-known/did.json]
```

From a pod in a new namespace it first calls the Kubernetes API, which must
answer (otherwise the stranger is cut off itself and a block proves nothing),
then calls the W-Stack's services (verifier, signer, storage, retrieval,
issuance, status list, well-known, pre-authorization bridge) and publishes on
NATS: each must time out without a connection. From a pod in the W-Stack
namespace it does the same:
each must work, so that "blocked" cannot be a service that is down. A refused
connection or a failed command counts as inconclusive, not as blocked. Each
`--public-url` must still answer with a status below 500 (a proxy answers 5xx
when its backend is blocked). Name at least one route that goes through the
gateway (Envoy): locally `/api/status/…` does, while `did.json` goes through
ingress-nginx straight to the crypto provider. The scan exits 0 when everything
holds and 1 otherwise, and removes what it created.

Without the policies the scan fails, naming each service a stranger reached.

The probe pods run as root without a security profile: a namespace that
enforces the `restricted` Pod Security level refuses them. A name lookup that
times out reads as a block; the control call and the probes from inside the
namespace catch a lookup that always fails, not one that stalls once.

Result on the local setup (2026-12-04, Calico, `deployment@55e28aa`):

```
service     address                                                    from a stranger    from the W-Stack namespace
control     kubernetes.default.svc:443                                 connected 200      -
verifier    credential-verification-service.ocm-wstack.svc:8080        blocked            connected 404
signer      signer.ocm-wstack.svc:8080                                 blocked            connected 404
storage     storage-service.ocm-wstack.svc:8080                        blocked            connected 404
retrieval   credential-retrieval-service.ocm-wstack.svc:8080           blocked            connected 404
issuance    issuance-service.ocm-wstack.svc:8080                       blocked            connected 404
status-list status-list-service.ocm-wstack.svc:8080                    blocked            connected 404
well-known  well-known-service.ocm-wstack.svc:8080                     blocked            connected 404
pre-auth    pre-authorization-bridge-service.ocm-wstack.svc:8080       blocked            connected 404
nats        nats://nats.infrastructure.svc:4222                        blocked            published
public      https://<tenant host>/api/status/1                         connected 200      -
public      https://<tenant host>/.well-known/did.json                 connected 200      -

PASS: the W-Stack's services and NATS are closed to other namespaces and open to the W-Stack's own.
```

The platform's login check through the guard (its level-2 end-to-end test)
gave the same result with and without the policies.

## Requirements

- A CNI that enforces NetworkPolicy. Calico does (the local kind cluster and
  the platform's clusters run it).
- Health probes: Calico always lets a node reach its own pods, so the kubelet's
  probes pass. On another CNI, check that they still do.
- The namespaces must carry the `kubernetes.io/metadata.name` label, which
  Kubernetes sets itself since 1.22.
