# SPDX-License-Identifier: Apache-2.0
"""TB3, inside the cluster: the W-Stack network policies.

The cases need the policies applied on the target (infrastructure/networkpolicy);
without them they are skipped. Probes run from short-lived pods labelled
``negative-test=probe``: one in a new namespace (a stranger), and, for NATS,
one in the W-Stack namespace (an allowed client). A connection counts as
blocked only when it is never made (a timeout); a refused connection or a
failed probe is an error, never a pass (as infrastructure/networkpolicy/verify-deny.sh).
"""

from __future__ import annotations

import contextlib
import json
import secrets
import shlex
import subprocess
from collections.abc import Iterator

from ..kube import SSH_OPTIONS
from ..steps import REPO, Ctx, step
from ..verdict import Outcome, Skip

# natsio/nats-box 0.18.0: sh, curl and the nats CLI (as verify-deny.sh)
PROBE_IMAGE = "natsio/nats-box:0.18.0@sha256:abdc9f9f0120bb8adfbf674eb037d1551db55356eb198b7bd4ffed377f6950a6"


def _wstack_ns(ctx: Ctx) -> str:
    return ctx.target.get("WSTACK_NAMESPACE", "ocm-wstack")


def _require_policies(ctx: Ctx) -> None:
    n = ctx.kube.run("-n", _wstack_ns(ctx), "get", "networkpolicy", "--no-headers", "-o", "name").split()
    if not n:
        raise Skip("the W-Stack network policies are not applied on the target")


@contextlib.contextmanager
def probe_pod(ctx: Ctx, namespace: str | None = None) -> Iterator[tuple[str, str]]:
    """A probe pod; in a new namespace (a stranger) unless ``namespace`` is given.
    Yields (namespace, pod) and deletes what it created."""
    k = ctx.kube
    suffix = secrets.token_hex(3)
    own_ns = namespace is None
    ns = namespace or f"negative-probe-{suffix}"
    pod = f"negative-probe-{suffix}"
    try:
        if own_ns:
            # created with its label in one call: a run killed in between leaves nothing the sweep misses
            manifest = {"apiVersion": "v1", "kind": "Namespace", "metadata": {"name": ns, "labels": {"negative-test": "probe"}}}
            k.run("create", "-f", "-", stdin=json.dumps(manifest))
        k.run(
            "-n", ns, "run", pod, "--image", PROBE_IMAGE, "--restart=Never", "--labels", "negative-test=probe",
            "--command", "--", "sleep", "900",
        )
        k.run("-n", ns, "wait", "--for=condition=Ready", f"pod/{pod}", "--timeout=120s", timeout=150)
        yield ns, pod
    finally:
        k.run("-n", ns, "delete", "pod", pod, "--ignore-not-found", "--wait=false", check=False)
        if own_ns:
            k.run("delete", "namespace", ns, "--ignore-not-found", "--wait=false", check=False)


def _connect(ctx: Ctx, ns: str, pod: str, host: str, port: int, timeout: int = 5) -> str:
    """blocked | connected | refused | error <rc>, as verify-deny.sh decides it."""
    if not str(port).isdigit():
        raise RuntimeError(f"not a port number: {port!r}")
    url = shlex.quote(f"telnet://{host}:{port}")
    script = (
        f"out=$(curl -s -o /dev/null -w '%{{http_code}} %{{num_connects}}' --connect-timeout {timeout} "
        f"--max-time {timeout + 2} {url} </dev/null); rc=$?; echo \"$rc $out\""
    )
    out = ctx.kube.run("-n", ns, "exec", pod, "--", "sh", "-c", script, check=False, timeout=timeout + 30).split()
    if not out:
        return "error no-output"
    rc = out[0]
    connects = out[2] if len(out) > 2 else "0"
    if connects != "0":
        return "connected"
    return {"28": "blocked", "7": "refused"}.get(rc, f"error {rc}")


@step("network.wstack_deny")
def wstack_deny(ctx: Ctx) -> Outcome:
    """infrastructure/networkpolicy/verify-deny.sh: a stranger reaches none of the
    W-Stack's services nor NATS, the W-Stack's own pods reach all of them."""
    _require_policies(ctx)
    t = ctx.target
    context = t.need("NETWORK_CONTEXT")[0]
    args = ["--context", context, "--wstack-namespace", _wstack_ns(ctx)]
    if t.get("NATS_URL"):
        args += ["--nats-url", t["NATS_URL"]]
    if t.get("WSTACK_PUBLIC_BASE"):
        args += ["--public-url", t["WSTACK_PUBLIC_BASE"].rstrip("/") + "/.well-known/did.json"]
    script = (REPO / "infrastructure/networkpolicy/verify-deny.sh").read_text()
    if ctx.kube.ssh_host:
        cmd = ["ssh", *SSH_OPTIONS, ctx.kube.ssh_host, "bash -s -- " + shlex.join(args)]
    else:
        cmd = ["bash", "-s", "--", *args]
    p = subprocess.run(cmd, input=script, capture_output=True, text=True, timeout=600)
    fails = [ln[6:] for ln in p.stdout.splitlines() if ln.startswith("FAIL: ")]
    # only a connection or publish from outside is an accepted request; a failed control
    # or an inconclusive probe gives no verdict
    reached = [f for f in fails if "reached the service" in f or "published a message" in f]
    if p.returncode == 0:
        return Outcome.refused("network", None, "stranger blocked from every W-Stack service and NATS; the W-Stack's own pods connect")
    if p.returncode == 1 and reached:
        return Outcome.accepted(None, "; ".join(reached)[:300])
    if p.returncode == 1:
        raise RuntimeError("verify-deny.sh gave no verdict: " + "; ".join(fails)[:300])
    raise RuntimeError(f"verify-deny.sh: exit {p.returncode}: {(p.stderr or p.stdout).strip()[-300:]}")


@step("network.guard_to_signer")
def guard_to_signer(ctx: Ctx) -> Outcome:
    """Least privilege per caller: the guard may reach the verifier, not the signer."""
    _require_policies(ctx)
    t = ctx.target
    ns, wl = t.need("GUARD_NAMESPACE")[0], t.get("GUARD_LOGIN_WORKLOAD", "deploy/guard-login")
    w = _wstack_ns(ctx)

    def reach(host: str) -> str:
        js = (
            f"fetch('http://{host}:8080/',{{signal:AbortSignal.timeout(5000)}})"
            ".then(r=>console.log('connected '+r.status))"
            ".catch(e=>console.log(e.name==='TimeoutError'?'blocked':'error '+(e.cause&&e.cause.code||e.name)))"
        )
        return ctx.kube.run("-n", ns, "exec", wl, "--", "node", "-e", js, check=False, timeout=40).strip()

    verifier = reach(f"credential-verification-service.{w}.svc")
    if not verifier.startswith("connected"):
        raise RuntimeError(f"the guard does not reach the verifier it is allowed ({verifier}): no verdict")
    signer = reach(f"signer.{w}.svc")
    if signer == "blocked":
        return Outcome.refused("network", None, "guard -> signer blocked; guard -> verifier connects")
    if signer.startswith("connected"):
        return Outcome.accepted(None, f"guard -> signer {signer}")
    raise RuntimeError(f"guard -> signer: {signer} (neither blocked nor connected)")


@step("network.datastores")
def datastores(ctx: Ctx) -> Outcome:
    """The databases and the secret store, from a stranger pod."""
    _require_policies(ctx)
    targets = [x for x in ctx.target.get("DATASTORES", "").split(",") if x]
    if not targets:
        raise Skip("no DATASTORES (host:port list) in the target file")
    with probe_pod(ctx) as (ns, pod):
        results = {hp: _connect(ctx, ns, pod, *hp.rsplit(":", 1)) for hp in targets}
    open_ = [hp.split(".")[0] for hp, r in results.items() if r == "connected"]
    errors = [f"{hp} {r}" for hp, r in results.items() if r not in ("connected", "blocked")]
    if errors:
        raise RuntimeError("no verdict: " + ", ".join(errors))
    if open_:
        return Outcome.accepted(None, "a stranger pod connects to " + ", ".join(open_))
    return Outcome.refused("network", None, "every datastore blocked from a stranger pod")


@step("network.nats_subjects")
def nats_subjects(ctx: Ctx) -> Outcome:
    """An allowed NATS client is limited to its subjects: a pod of the W-Stack
    namespace may neither subscribe to every subject ('>') nor publish to another
    client's subject, while publishing to its own probe subject works (the control:
    without it a denial could only mean the client cannot reach NATS at all). The
    CLI's exit code and log lines say whether an operation ran or the server denied
    it (as verify-deny.sh's nats_probe)."""
    _require_policies(ctx)
    url = ctx.target.need("NATS_URL")[0]
    with probe_pod(ctx, _wstack_ns(ctx)) as (ns, pod):
        # what is received (stdout) is discarded unread; the CLI's exit code and
        # log lines (stderr) say whether the operation ran or the server denied it
        probe = (
            "probe() { timeout 3 nats --server "
            + shlex.quote(url)
            + " \"$@\" >/tmp/np 2>&1; rc=$?; "
            "if grep -q 'Permissions Violation' /tmp/np; then echo denied; "
            "elif [ $rc -eq 0 ]; then echo allowed; "
            "elif grep -q 'Subscribing on' /tmp/np; then echo allowed; "
            "else echo \"other($rc): $(head -c 160 /tmp/np)\"; fi; rm -f /tmp/np; }; "
            "echo \"sub $(probe sub '>')\"; "
            "echo \"pub_foreign $(probe pub facis.foreign.probe x)\"; "
            "echo \"pub_own $(probe pub np.verify.probe x)\""
        )
        out = ctx.kube.run("-n", ns, "exec", pod, "--", "sh", "-c", probe, check=False, timeout=90).strip()
    verdicts = dict(ln.split(" ", 1) for ln in out.splitlines() if " " in ln)
    if set(verdicts) != {"sub", "pub_foreign", "pub_own"}:
        raise RuntimeError(f"the NATS probe gave no verdict: {out}")
    if verdicts["pub_own"] != "allowed":
        raise RuntimeError(f"the control publish from the W-Stack namespace did not succeed ({verdicts['pub_own']}): no verdict")
    open_ = [
        "subscribe to every subject ('>')" if op == "sub" else "publish to another client's subject"
        for op in ("sub", "pub_foreign")
        if verdicts[op] == "allowed"
    ]
    if open_:
        return Outcome.accepted(None, "a client of the W-Stack namespace may " + " and ".join(open_))
    if verdicts["sub"] == "denied" and verdicts["pub_foreign"] == "denied":
        return Outcome.refused(
            "network:nats permissions",
            None,
            "subscribing to every subject ('>') and publishing to another client's subject are denied; the own-subject publish works",
        )
    raise RuntimeError(f"the NATS probes were inconclusive: {out}")
