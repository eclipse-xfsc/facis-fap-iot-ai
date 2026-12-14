# SPDX-License-Identifier: Apache-2.0
"""Dependency outages for the live cases, without touching the dependency.

An outage is a temporary NetworkPolicy on the CALLER: its pods may reach
everything except the dependency's pods. Shared services are never scaled
down or changed, and only the caller under test loses the dependency. The
policy carries the label ``negative-test=outage`` and is removed when the
case ends; ``sweep`` (run.py, before and after every run) removes any that an
interrupted run left behind, with the network cases' probe pods.

Needs a cluster whose network plugin enforces NetworkPolicies; a case checks
the outage took effect before it trusts the answer.
"""

from __future__ import annotations

import contextlib
import json
import re
import time
from collections.abc import Iterator

from .kube import Kube

LABEL = {"negative-test": "outage"}


def policy(
    name: str,
    namespace: str,
    caller: dict,
    dep_namespace: str | None,
    dep_pods: dict,
    cluster_cidrs: list[str],
    block_cidrs: list[str] | None = None,
) -> dict:
    """The NetworkPolicy: the caller's egress is allowed to every namespace but the
    dependency's, to every pod there but the dependency's, and to every address
    outside the cluster's pod ranges (public hosts, the node) but ``block_cidrs``
    (a dependency reached at a public address). Without ``dep_namespace`` only
    the addresses are cut."""
    if not caller:
        raise ValueError("an outage needs the caller's pod labels: an empty selector cuts every pod of the namespace")
    if dep_namespace is not None and not dep_pods:
        raise ValueError("an outage needs the dependency's pod labels: an empty selector cuts its whole namespace")
    not_dep = [{"key": k, "operator": "NotIn", "values": [v]} for k, v in dep_pods.items()]
    outside = {"ipBlock": {"cidr": "0.0.0.0/0", "except": cluster_cidrs + list(block_cidrs or [])}}
    if dep_namespace is None:
        return {
            "apiVersion": "networking.k8s.io/v1",
            "kind": "NetworkPolicy",
            "metadata": {"name": name, "namespace": namespace, "labels": dict(LABEL)},
            "spec": {
                "podSelector": {"matchLabels": caller},
                "policyTypes": ["Egress"],
                "egress": [{"to": [{"namespaceSelector": {}}]}, {"to": [outside]}],
            },
        }
    return {
        "apiVersion": "networking.k8s.io/v1",
        "kind": "NetworkPolicy",
        "metadata": {"name": name, "namespace": namespace, "labels": dict(LABEL)},
        "spec": {
            "podSelector": {"matchLabels": caller},
            "policyTypes": ["Egress"],
            "egress": [
                {
                    "to": [
                        {
                            "namespaceSelector": {
                                "matchExpressions": [
                                    {"key": "kubernetes.io/metadata.name", "operator": "NotIn", "values": [dep_namespace]}
                                ]
                            }
                        }
                    ]
                },
                # one rule per label: a pod is the dependency only when it has all of its labels
                *[
                    {
                        "to": [
                            {
                                "namespaceSelector": {"matchLabels": {"kubernetes.io/metadata.name": dep_namespace}},
                                "podSelector": {"matchExpressions": [expr]},
                            }
                        ]
                    }
                    for expr in not_dep
                ],
                {"to": [outside]},
            ],
        },
    }


def _name(text: str) -> str:
    return ("negative-outage-" + re.sub(r"[^a-z0-9-]+", "-", text.lower())).strip("-")[:63]


def cluster_cidrs(kube: Kube) -> list[str]:
    out = kube.run("get", "nodes", "-o", "jsonpath={.items[*].spec.podCIDR}").split()
    if not out:
        raise RuntimeError("the nodes report no pod CIDR: an outage cannot be scoped")
    return out


@contextlib.contextmanager
def cut(
    kube: Kube,
    namespace: str,
    caller: dict,
    dep_namespace: str | None,
    dep_pods: dict,
    what: str,
    block_cidrs: list[str] | None = None,
) -> Iterator[str]:
    """While inside: ``caller`` pods in ``namespace`` cannot reach ``dep_pods`` in
    ``dep_namespace`` (nor ``block_cidrs``). Yields the policy name."""
    name = _name(what)
    block = list(block_cidrs or [])
    if dep_namespace is not None:
        # the dependency's own addresses too: with an IPAM that does not hand out the nodes'
        # pod ranges (Calico pools), the address rule would otherwise still let them through
        block += dependency_ips(kube, dep_namespace, dep_pods)
    manifest = policy(name, namespace, caller, dep_namespace, dep_pods, cluster_cidrs(kube), block)
    try:
        kube.run("apply", "-f", "-", stdin=json.dumps(manifest))
        yield name
    finally:
        _delete(kube, namespace, name)


def dependency_ips(kube: Kube, namespace: str, pods: dict) -> list[str]:
    sel = ",".join(f"{k}={v}" for k, v in pods.items())
    out = kube.run("-n", namespace, "get", "pods", "-l", sel, "-o", "jsonpath={.items[*].status.podIPs[*].ip}").split()
    return [ip + "/32" for ip in out if ":" not in ip]


def _delete(kube: Kube, namespace: str, name: str) -> None:
    """Remove the policy; a policy left in place cuts a shared service for everyone,
    so a failed delete is retried and then raised, never ignored."""
    err = ""
    for attempt in range(3):
        try:
            kube.run("-n", namespace, "delete", "networkpolicy", name, "--ignore-not-found")
            return
        except Exception as e:  # noqa: BLE001 - retried
            err = str(e)
            time.sleep(2 * (attempt + 1))
    raise RuntimeError(f"the outage policy {namespace}/{name} could not be removed ({err}): delete it by hand")


# The areas whose steps create what ``sweep`` removes (outage policies, probe pods
# and namespaces). A run of other areas only reads or calls APIs, so it does not
# sweep: an exposure check needs no delete rights and leaves a parallel run's
# outage alone. tests/test_negsuite.py fails if a step outside these areas
# starts an outage or a probe.
SWEEP_AREAS = frozenset({"dsp", "guard", "network"})


def sweep(kube: Kube) -> list[str]:
    """Delete every outage policy and probe pod or namespace of this suite on the
    target (labels ``negative-test=outage`` and ``negative-test=probe``). Returns
    what was removed. One run at a time per target: a sweep also ends another
    run's outage."""
    removed = []
    for args in (
        ("delete", "networkpolicy", "-A", "-l", "negative-test=outage"),
        ("delete", "pod", "-A", "-l", "negative-test=probe", "--wait=false"),
        ("delete", "namespace", "-l", "negative-test=probe", "--wait=false"),
    ):
        out = kube.run(*args, "--ignore-not-found", timeout=120)
        removed += [ln.split(" deleted")[0] for ln in out.splitlines() if " deleted" in ln]
    return removed
