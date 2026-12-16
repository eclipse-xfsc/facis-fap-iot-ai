# SPDX-License-Identifier: Apache-2.0
"""kubectl for the live cases: read logs, and port-forward to cluster-internal
services (a port-forward reaches the pod through the API server, so it is
not subject to the cluster's network policies: the suite's own helpers are
never mistaken for an allowed caller).

With ``ssh_host`` (the target's KUBE_SSH), kubectl runs on that host over ssh,
and a port-forward is tunnelled: ``ssh -L`` to a ``kubectl port-forward`` there,
which ends when the tunnel closes.
"""

from __future__ import annotations

import contextlib
import json
import re
import shlex
import socket
import subprocess
import tempfile
import time
from collections.abc import Iterator
from datetime import datetime, timezone


LOG_WIDER_BY = 300
LOG_CLOCK_MARGIN = 3


_STAMP_RE = re.compile(r"^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)$")


def _rfc3339(stamp: str) -> float | None:
    """kubectl's ``--timestamps`` prefix (RFC 3339 with up to nanoseconds, ``Z`` or an
    offset: the node's time zone) as epoch seconds; None when it is not one."""
    m = _STAMP_RE.match(stamp)
    if not m:
        return None
    whole, frac, zone = m.groups()
    t = datetime.fromisoformat(whole + ("+00:00" if zone == "Z" else zone))
    if t.tzinfo is None:
        t = t.replace(tzinfo=timezone.utc)
    return t.timestamp() + (float("0." + frac) if frac else 0.0)


def _listening(port: int) -> bool:
    with socket.socket() as c:
        c.settimeout(0.5)
        return c.connect_ex(("127.0.0.1", port)) == 0


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _tied_to_stdin(argv: list[str]) -> str:
    """A shell command that runs ``argv`` until it ends or the shell's stdin closes,
    whichever comes first, and exits with its status. Over ssh the remote command's
    stdin closes when the session ends, so a ``kubectl port-forward`` started this way
    ends with its tunnel. Without it, the forward outlives the ssh that started it: with
    no terminal, ssh sends the remote command no hangup."""
    return (
        "exec 3<&0; "
        f"{shlex.join(argv)} </dev/null & a=$!; "
        "cat <&3 >/dev/null & w=$!; "
        'while kill -0 "$a" 2>/dev/null && kill -0 "$w" 2>/dev/null; do sleep 1; done; '
        'kill "$a" "$w" 2>/dev/null; wait "$a"'
    )


class Kube:
    def __init__(self, context: str | None, ssh_host: str | None = None):
        self.context = context
        self.ssh_host = ssh_host
        self._held: dict[tuple[str, str, int], tuple[contextlib.ExitStack, int]] = {}
        # per workload, the newest log time already read: a later read never returns those
        # lines again, so an earlier case's event can't pass for a later case's
        self._read_to: dict[tuple[str, str], float] = {}

    def forward(self, namespace: str, resource: str, remote_port: int) -> int:
        """A port-forward kept open until ``close``: the local port. Opening one
        over ssh takes seconds, so steps that call a service after every case
        share it."""
        key = (namespace, resource, remote_port)
        if key in self._held and not _listening(self._held[key][1]):
            self.drop(namespace, resource, remote_port)  # the tunnel or the remote forward ended: open it again
        if key not in self._held:
            stack = contextlib.ExitStack()
            port = stack.enter_context(self.port_forward(namespace, resource, remote_port))
            self._held[key] = (stack, port)
        return self._held[key][1]

    def drop(self, namespace: str, resource: str, remote_port: int) -> None:
        held = self._held.pop((namespace, resource, remote_port), None)
        if held:
            held[0].close()

    def close(self) -> None:
        for stack, _ in self._held.values():
            stack.close()
        self._held.clear()

    def _cmd(self, args: list[str]) -> list[str]:
        k = ["kubectl"] + (["--context", self.context] if self.context else []) + args
        if self.ssh_host:
            return ["ssh", "-o", "BatchMode=yes", self.ssh_host, shlex.join(k)]
        return k

    def run(self, *args: str, timeout: float = 60, check: bool = True, stdin: str | None = None) -> str:
        p = subprocess.run(self._cmd(list(args)), capture_output=True, text=True, timeout=timeout, input=stdin)
        if check and p.returncode != 0:
            raise RuntimeError(f"kubectl {' '.join(args[:3])}: {p.stderr.strip()[:300]}")
        return p.stdout

    def logs_since(self, namespace: str, workload: str, since_s: int) -> str:
        """The log lines of the last ``since_s`` seconds. kubectl's own ``--since`` with a
        window of seconds leaves out a recent line now and then (seen on kind, kubectl
        1.3x), so a wider window is read with timestamps and cut here, with a margin of
        LOG_CLOCK_MARGIN seconds for the clocks of this machine and the cluster."""
        key = (namespace, workload)
        cutoff = max(time.time() - max(1, since_s) - LOG_CLOCK_MARGIN, self._read_to.get(key, 0.0))
        text = self.run(
            "-n",
            namespace,
            "logs",
            workload,
            f"--since={max(1, since_s) + LOG_WIDER_BY}s",
            "--all-containers",
            "--tail=-1",
            "--timestamps",
        )
        out, newest = [], self._read_to.get(key, 0.0)
        for line in text.splitlines():
            stamp, _, rest = line.partition(" ")
            at = _rfc3339(stamp)
            if at is None:
                continue  # with --timestamps every line has one
            newest = max(newest, at)
            if at > cutoff:
                out.append(rest)
        self._read_to[key] = newest
        return "\n".join(out)

    def json_events(self, namespace: str, workload: str, since_s: int, prefix: str) -> list[dict]:
        """JSON log lines whose ``event`` starts with ``prefix`` (the services'
        audit events), oldest first."""
        out = []
        for line in self.logs_since(namespace, workload, since_s).splitlines():
            i = line.find("{")
            if i < 0:
                continue
            try:
                ev = json.loads(line[i:])
            except ValueError:
                continue
            if isinstance(ev, dict) and str(ev.get("event", "")).startswith(prefix):
                out.append(ev)
        return out

    @contextlib.contextmanager
    def port_forward(self, namespace: str, resource: str, remote_port: int) -> Iterator[int]:
        port = _free_port()
        pf = ["-n", namespace, "port-forward", resource, f"{port}:{remote_port}"]
        if self.ssh_host:
            k = ["kubectl"] + (["--context", self.context] if self.context else []) + pf
            cmd = [
                "ssh",
                "-o",
                "BatchMode=yes",
                "-o",
                "ExitOnForwardFailure=yes",
                "-L",
                f"{port}:127.0.0.1:{port}",
                self.ssh_host,
                _tied_to_stdin(k),
            ]
        else:
            cmd = self._cmd(pf)
        # stderr to a file: a pipe nobody reads fills up over a long run and stalls the forward
        err = tempfile.TemporaryFile(mode="w+")
        # over ssh, stdin is the remote forward's lifeline: closing it (or this process ending) ends the forward
        stdin = subprocess.PIPE if self.ssh_host else subprocess.DEVNULL
        p = subprocess.Popen(cmd, stdin=stdin, stdout=subprocess.DEVNULL, stderr=err, text=True)
        try:
            deadline = time.monotonic() + 30
            while time.monotonic() < deadline:
                if p.poll() is not None:
                    err.seek(0)
                    raise RuntimeError(f"port-forward to {resource}: {err.read().strip()[:300]}")
                # the tunnel accepts before the remote forward listens: probe with a request-free connect,
                # then give the remote side a moment
                with socket.socket() as c:
                    c.settimeout(0.5)
                    if c.connect_ex(("127.0.0.1", port)) == 0:
                        break
                time.sleep(0.3)
            else:
                raise RuntimeError(f"port-forward to {resource} did not open")
            if self.ssh_host:
                time.sleep(1.5)
            yield port
        finally:
            err.close()
            if p.stdin:
                p.stdin.close()  # the remote forward ends, then ssh: see _tied_to_stdin
                try:
                    p.wait(5)
                except subprocess.TimeoutExpired:
                    pass
            if p.poll() is None:
                p.terminate()
                try:
                    p.wait(5)
                except subprocess.TimeoutExpired:
                    p.kill()
